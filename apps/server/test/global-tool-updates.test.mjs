// @ts-check
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  chmod,
  mkdtemp,
  mkdir,
  realpath,
  rm,
  readFile,
  writeFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import semver from "semver";
import { gone } from "./processes.mjs";
import { noAutoInstall, toolDirectories, toolExecutable } from "../dist/adapters/tool-paths.js";
import {
  discoverGlobalToolSources,
  npmGlobalCommand,
  readGlobalInstallation,
} from "../dist/adapters/inventory.js";
import {
  resolveGlobalToolUpdate,
  verifyGlobalToolUpdate,
  executeGlobalToolUpdate,
} from "../dist/adapters/global-tool-updates.js";
import { decodeGlobalToolUpdateRequest } from "@versionstead/contracts/global-tool-updates";

/** @param {"npm" | "bun"} [manager] */
async function fixture(t, manager = "npm", alias = "@scope/tool", name = alias) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "versionstead-updates-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(
    base,
    manager,
    ...(process.platform !== "win32" && manager === "npm" ? ["lib"] : []),
    "node_modules",
  );
  await mkdir(join(root, alias), { recursive: true });
  const manifest = join(root, alias, "package.json");
  await writeFile(manifest, JSON.stringify({ name, version: "1.0.0" }));
  if (manager === "bun")
    await writeFile(
      join(dirname(root), "package.json"),
      JSON.stringify({
        dependencies: {
          [alias]: alias === name ? "1.0.0" : `npm:${name}@1.0.0`,
        },
      }),
    );
  /** @type {import("@versionstead/contracts/monitoring").GlobalToolSource} */
  const source = {
    manager,
    status: "detected",
    version: manager === "npm" ? "11.7.0" : "1.4.0",
    root,
    registry: "public",
    blockedScopes: [],
    checkedAt: new Date().toISOString(),
    error: null,
  };
  /** @type {import("@versionstead/contracts/monitoring").Installation} */
  const item = {
    ...(await readGlobalInstallation(
      source,
      alias,
      manager === "bun" ? (alias === name ? "1.0.0" : `npm:${name}@1.0.0`) : null,
    )),
    availableVersion: "2.0.0",
    updateStatus: "available",
  };
  const options = {
    discover: async () => [source],
    npm: async () => ({
      executable: process.execPath,
      cli: join(base, "npm-cli.js"),
      version: "11.7.0",
    }),
    executable: async () => process.execPath,
  };
  return { base, root, manifest, source, item, options };
}

test("Windows fallback paths preserve PATH priority and include known directories", () => {
  const paths = toolDirectories(
    {
      Path: 'C:\\first;"C:\\space dir";c:\\FIRST;.;\\\\server\\share;\\drive-relative;C:relative',
      APPDATA: "C:\\Roaming",
      LOCALAPPDATA: "C:\\Local",
      USERPROFILE: "C:\\Owner",
      BUN_INSTALL: "D:\\Bun",
      VOLTA_HOME: "D:\\Volta",
      PNPM_HOME: "D:\\pnpm",
      ProgramFiles: "C:\\Program Files",
    },
    "win32",
  );
  assert.deepEqual(paths.slice(0, 2), ["C:\\first", "C:\\space dir"]);
  for (const suffix of [
    "Roaming\\npm",
    "Local\\Programs\\nodejs",
    "Local\\Volta\\bin",
    "Local\\pnpm",
    "Owner\\.local\\bin",
    "Owner\\.bun\\bin",
    "Owner\\scoop\\shims",
    "Bun\\bin",
    "Volta\\bin",
    "pnpm",
    "Program Files\\nodejs",
  ])
    assert(
      paths.some((p) => p.endsWith(suffix)),
      suffix,
    );
  assert(paths.every((p) => /^[a-z]:[\\/]/i.test(p)));
});

test("executable discovery finds a missing-PATH Bun in its configured install", async (t) => {
  const f = await fixture(t);
  const name = process.platform === "win32" ? "versionstead-fixture.exe" : "versionstead-fixture";
  const file = join(f.base, "bin", name);
  await mkdir(join(f.base, "bin"));
  await writeFile(file, "fixture");
  await chmod(file, 0o755);
  const original = process.env.BUN_INSTALL;
  process.env.BUN_INSTALL = f.base;
  try {
    // POSIX keeps the name a shim was found by; Windows keeps its canonical file.
    assert.equal(
      await toolExecutable(name),
      process.platform === "win32" ? await realpath(file) : file,
    );
  } finally {
    if (original === undefined) delete process.env.BUN_INSTALL;
    else process.env.BUN_INSTALL = original;
  }
});

test("npm update targets the observed global prefix and exact canonical/alias version", async (t) => {
  const f = await fixture(t, "npm", "alias-tool", "@scope/tool");
  const plan = await resolveGlobalToolUpdate(f.item, undefined, f.options);
  assert.equal(plan.executable, process.execPath);
  assert.equal(
    plan.args[plan.args.indexOf("--prefix") + 1],
    process.platform === "win32" ? dirname(f.root) : dirname(dirname(f.root)),
  );
  assert.equal(plan.args.at(-1), "alias-tool@npm:@scope/tool@2.0.0");
  assert(plan.args.includes("--registry=https://registry.npmjs.org/"));
  assert.equal(plan.env.NODE_OPTIONS, undefined);
  const approved = await resolveGlobalToolUpdate(f.item, undefined, {
    ...f.options,
    discover: async () => [{ ...f.source, version: "12.0.0" }],
    npm: async () => ({
      executable: process.execPath,
      cli: "cli.js",
      version: "12.0.0",
    }),
  });
  assert(approved.args.includes("--allow-scripts=@scope/tool"));
  for (const [key, value] of Object.entries(noAutoInstall)) assert.equal(plan.env[key], value, key);
  assert.equal(plan.env.BUN_OPTIONS, "", "Discovery's environment: no injected Bun options");
});

test("Bun update pins the global directory and preserves aliases in executable and copied command", async (t) => {
  const f = await fixture(t, "bun", "alias-tool", "@scope/tool");
  const plan = await resolveGlobalToolUpdate(f.item, undefined, f.options);
  assert.equal(plan.env.BUN_INSTALL_GLOBAL_DIR, dirname(f.root));
  assert.equal(plan.cwd, dirname(f.root));
  assert.deepEqual(plan.args, [
    "add",
    "--global",
    "--exact",
    "--no-progress",
    "alias-tool@npm:@scope/tool@2.0.0",
  ]);
  assert(plan.command.includes("BUN_INSTALL_GLOBAL_DIR="));
  assert(plan.command.includes(dirname(f.root)));
  await writeFile(f.manifest, JSON.stringify({ name: "@scope/tool", version: "2.0.0" }));
  await verifyGlobalToolUpdate(plan, f.item);
  for (const [key, value] of Object.entries(noAutoInstall)) assert.equal(plan.env[key], value, key);
  assert.equal(plan.env.BUN_OPTIONS, "", "Discovery's environment: no injected Bun options");
});

test("Bun refuses a missing exact global manifest or declaration before resolving an installer", async (t) => {
  const f = await fixture(t, "bun");
  const parent = join(f.base, "package.json");
  const contents = JSON.stringify({ dependencies: { [f.item.name]: "1.0.0" } });
  await writeFile(parent, contents);
  let resolved = 0;
  const options = {
    ...f.options,
    executable: async () => {
      resolved++;
      return process.execPath;
    },
  };
  const globalManifest = join(dirname(f.root), "package.json");
  await rm(globalManifest);
  await assert.rejects(
    resolveGlobalToolUpdate(f.item, undefined, options),
    /global dependency manifest is missing/,
  );
  await writeFile(globalManifest, JSON.stringify({ dependencies: {} }));
  await assert.rejects(resolveGlobalToolUpdate(f.item, undefined, options), /no longer declared/);
  assert.equal(resolved, 0);
  assert.equal(await readFile(parent, "utf8"), contents);
});

test("update refuses stale versions, roots, private sources, prereleases and malformed target requests", async (t) => {
  const f = await fixture(t);
  for (const changes of /** @type {Partial<import("@versionstead/contracts/monitoring").Installation>[]} */ ([
    { version: "0.9.0" },
    { rootId: "0".repeat(32) },
    { name: "../escape" },
    { availableVersion: "2.0.0-next.1" },
    { availableVersion: "0.5.0" },
    { availableVersion: "2.0.0; touch secret" },
    { origin: "local" },
    { updateStatus: "unknown" },
  ]))
    await assert.rejects(resolveGlobalToolUpdate({ ...f.item, ...changes }, undefined, f.options));
  for (const changes of /** @type {Partial<import("@versionstead/contracts/monitoring").GlobalToolSource>[]} */ ([
    { registry: "unsupported" },
    { blockedScopes: ["@scope"] },
    { status: "unavailable" },
  ]))
    await assert.rejects(
      resolveGlobalToolUpdate(f.item, undefined, {
        ...f.options,
        discover: async () => [{ ...f.source, ...changes }],
      }),
    );
  await writeFile(f.manifest, JSON.stringify({ name: f.item.name, version: "1.1.0" }));
  await assert.rejects(resolveGlobalToolUpdate(f.item, undefined, f.options), /changed/);
  for (const targetVersion of ["latest", "2.0.0;echo", "2.0.0-beta.1"])
    assert.throws(() =>
      decodeGlobalToolUpdateRequest({
        installationId: f.item.id,
        expectedVersion: "1.0.0",
        targetVersion,
      }),
    );
});

test("update verification requires the requested identity/version, not just a successful exit", async (t) => {
  const f = await fixture(t);
  const plan = await resolveGlobalToolUpdate(f.item, undefined, f.options);
  await assert.rejects(verifyGlobalToolUpdate(plan, f.item), /could not be verified/);
  await writeFile(f.manifest, JSON.stringify({ name: f.item.name, version: "2.0.0" }));
  await verifyGlobalToolUpdate(plan, f.item);
  await writeFile(f.manifest, JSON.stringify({ name: "different", version: "2.0.0" }));
  await assert.rejects(verifyGlobalToolUpdate(plan, f.item), /could not be verified/);
});

test("installed package symlinks outside the observed root cannot become update targets", async (t) => {
  const f = await fixture(t, "npm", "tool");
  const external = join(f.base, "external");
  await mkdir(external);
  await writeFile(
    join(external, "package.json"),
    JSON.stringify({ name: "tool", version: "1.0.0" }),
  );
  await rm(join(f.root, "tool"), { recursive: true });
  await symlink(external, join(f.root, "tool"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(resolveGlobalToolUpdate(f.item, undefined, f.options), /symlink escapes/);
});

test("manual update subprocesses have sanitized failures, cancellation, output and runtime bounds", async (t) => {
  const f = await fixture(t);
  const plan = {
    executable: process.execPath,
    args: ["-e", "process.stdout.write('ok')"],
    cwd: f.base,
    env: { ...process.env, NODE_OPTIONS: "" },
    command: "fixture",
    source: f.source,
  };
  await executeGlobalToolUpdate(plan, new AbortController().signal);
  await assert.rejects(
    executeGlobalToolUpdate(
      {
        ...plan,
        args: ["-e", "process.stderr.write('EPERM secret credential'); process.exit(1)"],
      },
      new AbortController().signal,
    ),
    (/** @type {Error} */ error) =>
      /not writable/.test(error.message) && !error.message.includes("secret"),
  );
  await assert.rejects(
    executeGlobalToolUpdate(
      { ...plan, args: ["-e", "setInterval(()=>{}, 1000)"] },
      new AbortController().signal,
      100,
    ),
    /five minutes/,
  );
  await assert.rejects(
    executeGlobalToolUpdate(
      {
        ...plan,
        args: ["-e", "process.stdout.write('x'.repeat(2*1024*1024)); setInterval(()=>{}, 1000)"],
      },
      new AbortController().signal,
    ),
    /output limit/,
  );
  const controller = new AbortController();
  const running = executeGlobalToolUpdate(
    { ...plan, args: ["-e", "setInterval(()=>{},1000)"] },
    controller.signal,
  );
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(running, /stopped/);
});

test(
  "a stopped update settles only after a grandchild that ignores SIGTERM is gone",
  { skip: process.platform === "win32", timeout: 15_000 },
  async (t) => {
    const f = await fixture(t);
    const pidFile = join(f.base, "grandchild.pid");
    // Like npm: the manager exits on SIGTERM, a lifecycle script it started ignores it and holds no pipe.
    // It writes its pid only once its handler is installed, so SIGTERM alone cannot end it.
    const grandchild = `process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`;
    const manager = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });
      setInterval(()=>{}, 1000);`;
    const controller = new AbortController();
    const running = executeGlobalToolUpdate(
      {
        executable: process.execPath,
        args: ["-e", manager],
        cwd: f.base,
        env: { ...process.env, NODE_OPTIONS: "" },
        command: "fixture",
        source: f.source,
      },
      controller.signal,
    );
    let pid;
    while (!pid) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      pid = Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined;
    }
    controller.abort();
    await assert.rejects(running, /stopped/);
    assert(gone(pid), "the grandchild is gone");
  },
);

test(
  "live: a disposable npm prefix updates semver@7.0.0 to the current release, and a read-only one reports it is not writable",
  {
    skip: process.platform === "win32" || process.env.VERSIONSTEAD_LIVE_GLOBAL_UPDATE !== "1",
    timeout: 300_000,
  },
  async (t) => {
    assert.notEqual(
      process.getuid(),
      0,
      "Run as a non-root user: root can write a read-only prefix",
    );
    const npm = await npmGlobalCommand();
    assert.ok(npm, "npm must be installed for the live check");
    const base = await realpath(await mkdtemp(join(tmpdir(), "versionstead-live-update-")));
    const previous = process.env.npm_config_prefix;
    t.after(async () => {
      if (previous === undefined) delete process.env.npm_config_prefix;
      else process.env.npm_config_prefix = previous;
      for (const directory of ["lib/node_modules/semver", "lib/node_modules"])
        await chmod(join(base, "locked", directory), 0o755).catch(() => {});
      await rm(base, { recursive: true, force: true });
    });
    const install = (prefix) =>
      execFileSync(
        npm.executable,
        [
          npm.cli,
          "install",
          "--global",
          "--prefix",
          prefix,
          "--no-audit",
          "--no-fund",
          "semver@7.0.0",
        ],
        { stdio: "ignore", timeout: 120_000 },
      );
    const latest = JSON.parse(
      await (await fetch("https://registry.npmjs.org/semver/latest")).text(),
    ).version;
    assert(semver.gt(latest, "7.0.0"));
    const update = async (prefix) => {
      process.env.npm_config_prefix = prefix;
      const source = (await discoverGlobalToolSources()).find((s) => s.manager === "npm");
      assert.equal(source.root, await realpath(join(prefix, "lib", "node_modules")));
      /** @type {import("@versionstead/contracts/monitoring").Installation} */
      const item = {
        ...(await readGlobalInstallation(source, "semver", null)),
        availableVersion: latest,
        updateStatus: "available",
      };
      assert.equal(item.version, "7.0.0");
      const plan = await resolveGlobalToolUpdate(item);
      await executeGlobalToolUpdate(plan, new AbortController().signal);
      await verifyGlobalToolUpdate(plan, item);
    };
    install(join(base, "writable"));
    await update(join(base, "writable"));
    const installed = JSON.parse(
      await readFile(
        join(base, "writable", "lib", "node_modules", "semver", "package.json"),
        "utf8",
      ),
    );
    assert.equal(installed.version, latest);
    install(join(base, "locked"));
    await chmod(join(base, "locked", "lib", "node_modules", "semver"), 0o555);
    await chmod(join(base, "locked", "lib", "node_modules"), 0o555);
    await assert.rejects(update(join(base, "locked")), /The global location is not writable/);
  },
);
