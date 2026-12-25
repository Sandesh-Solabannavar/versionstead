import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import test, { type TestContext } from "node:test";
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
import { gone } from "./processes.ts";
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
import {
  readVendorInstallation,
  vendorHost,
  vendorLocation,
} from "../dist/adapters/vendor-tools.js";
import { decodeGlobalToolUpdateRequest } from "@versionstead/contracts/global-tool-updates";
import type { GlobalToolSource, Installation } from "@versionstead/contracts/monitoring";

async function fixture(
  t: TestContext,
  manager: "npm" | "bun" = "npm",
  alias = "@scope/tool",
  name = alias,
) {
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
  const source: GlobalToolSource = {
    manager,
    status: "detected",
    version: manager === "npm" ? "11.7.0" : "1.4.0",
    root,
    registry: "public",
    blockedScopes: [],
    checkedAt: new Date().toISOString(),
    error: null,
  };
  const item: Installation = {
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
    // fnm's default alias holds node.exe itself on Windows.
    "Roaming\\fnm\\aliases\\default",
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
  for (const changes of [
    { version: "0.9.0" },
    { rootId: "0".repeat(32) },
    { name: "../escape" },
    { availableVersion: "2.0.0-next.1" },
    { availableVersion: "0.5.0" },
    { availableVersion: "2.0.0; touch secret" },
    { origin: "local" },
    { updateStatus: "unknown" },
  ] as Partial<import("@versionstead/contracts/monitoring").Installation>[])
    await assert.rejects(resolveGlobalToolUpdate({ ...f.item, ...changes }, undefined, f.options));
  for (const changes of [
    { registry: "unsupported" },
    { blockedScopes: ["@scope"] },
    { status: "unavailable" },
  ] as Partial<import("@versionstead/contracts/monitoring").GlobalToolSource>[])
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
    (error: Error) => /not writable/.test(error.message) && !error.message.includes("secret"),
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

test("a failed update keeps the end of the installer's output with the failure, never in its message", async (t) => {
  const f = await fixture(t);
  const plan = {
    executable: process.execPath,
    args: [
      "-e",
      "process.stdout.write('first line\\n' + 'x'.repeat(20000) + '\\n'); process.stderr.write('\\x1b[31mnpm error\\x1b[0m code E404\\u0007\\n'); process.exit(1)",
    ],
    cwd: f.base,
    env: { ...process.env, NODE_OPTIONS: "" },
    command: "fixture",
    source: f.source,
  };
  const error = await executeGlobalToolUpdate(plan, new AbortController().signal).then(
    () => null,
    (failure: Error & { output?: string }) => failure,
  );
  assert.match(error!.message, /exited with code 1/);
  assert.equal(error!.message.includes("E404"), false);
  // The newest 8 KiB, as text: no colour codes or other control characters.
  assert.ok(
    error!.output!.endsWith("npm error code E404\n"),
    JSON.stringify(error!.output!.slice(-40)),
  );
  assert.equal(error!.output!.length, 8192);
  assert.equal(error!.output!.includes("first line"), false);
});

test("one network failure is tried once more, and nothing else is", async (t) => {
  const f = await fixture(t);
  const count = join(f.base, "attempts");
  const attempts = async () => (await readFile(count, "utf8")).length;
  const script = (output: string, failures: number) =>
    `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(count)}, "x"); ` +
    `if (fs.readFileSync(${JSON.stringify(count)}, "utf8").length <= ${failures}) { process.stderr.write(${JSON.stringify(output)}); process.exit(1); }`;
  const run = (output: string, failures: number) =>
    executeGlobalToolUpdate(
      {
        executable: process.execPath,
        args: ["-e", script(output, failures)],
        cwd: f.base,
        env: { ...process.env, NODE_OPTIONS: "" },
        command: "fixture",
        source: f.source,
      },
      new AbortController().signal,
      5 * 60_000,
      10,
    );
  await run("npm error code ETIMEDOUT\n", 1);
  assert.equal(await attempts(), 2, "The second attempt succeeded");
  await rm(count);
  await assert.rejects(run("error: ConnectionRefused downloading tarball\n", 5), /twice.*network/i);
  assert.equal(await attempts(), 2, "A second network failure is the result");
  await rm(count);
  await assert.rejects(run("npm error code E404\n", 5), /exited with code 1/);
  assert.equal(await attempts(), 1, "Another failure is not retried");
  await rm(count);
  await assert.rejects(run("EACCES and ETIMEDOUT\n", 5), /not writable/);
  assert.equal(await attempts(), 1, "A location that is not writable is not retried");
});

test("a previous version is installed back only as a lower stable version of the same registry package", async (t) => {
  const f = await fixture(t);
  const back = { ...f.item, availableVersion: "0.9.0" };
  const plan = await resolveGlobalToolUpdate(back, undefined, { ...f.options, back: true });
  assert.equal(plan.args.at(-1), "@scope/tool@0.9.0");
  await assert.rejects(resolveGlobalToolUpdate(back, undefined, f.options), /no supported/);
  for (const availableVersion of ["2.0.0", "1.0.0", "0.9.0-rc.1", "0.9.0; touch x", null])
    await assert.rejects(
      resolveGlobalToolUpdate({ ...f.item, availableVersion }, undefined, {
        ...f.options,
        back: true,
      }),
      /no supported/,
    );
  await assert.rejects(
    resolveGlobalToolUpdate({ ...back, origin: "local" }, undefined, { ...f.options, back: true }),
  );
  // The installed version must still be the one the owner saw.
  await writeFile(f.manifest, JSON.stringify({ name: f.item.name, version: "1.1.0" }));
  await assert.rejects(
    resolveGlobalToolUpdate(back, undefined, { ...f.options, back: true }),
    /changed/,
  );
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

/**
 * A vendor install in a temporary home that is one release behind. Nothing here is ever run:
 * `state.version` answers `--version`, and null makes it fail.
 * @param {import("@versionstead/contracts/monitoring").VendorTool} tool
 */
async function vendorFixture(
  t: TestContext,
  tool: import("@versionstead/contracts/monitoring").VendorTool = "claude",
  env: Record<string, string> = {},
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "versionstead-vendor-update-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state: { version: string | null } = { version: "2.1.340" };
  const host = vendorHost({
    home: base,
    env: { LOCALAPPDATA: join(base, "Local"), ...env },
    directories: [],
    run: async () => {
      if (state.version === null) throw new Error("unreadable");
      return state.version;
    },
    fetcher: async () => assert.fail("An update contacts no feed"),
  });
  const { executable } = vendorLocation(tool, host);
  const file =
    tool === "claude" && process.platform !== "win32"
      ? join(base, ".local", "share", "claude", "versions", "2.1.340")
      : executable;
  for (const path of [file, executable]) await mkdir(dirname(path), { recursive: true });
  await writeFile(file, "");
  await chmod(file, 0o755);
  if (file !== executable) await symlink(file, executable);
  const item: Installation = {
    ...(await readVendorInstallation(tool, host))!,
    availableVersion: "2.1.353",
    updateStatus: "available",
  };
  const options = {
    vendor: host,
    discover: async () => assert.fail("A vendor update asks no package manager"),
    npm: async () => assert.fail("A vendor update never runs npm"),
    executable: async () => assert.fail("A vendor update never runs Bun"),
  };
  return { base, executable, file, state, host, item, options };
}
const changedSinceScan = {
  message: "This installation or its source changed. Scan this PC before updating.",
};

test("a vendor update runs the vendor's own updater at its known location", async (t) => {
  const f = await vendorFixture(t);
  const plan = await resolveGlobalToolUpdate(f.item, undefined, f.options);
  assert.equal(plan.executable, f.executable);
  assert.deepEqual(plan.args, ["update"]);
  assert.equal(plan.command, "claude update");
  assert.equal(plan.source, null);
  assert.equal(plan.cwd, f.base);
  for (const [key, value] of Object.entries(noAutoInstall)) assert.equal(plan.env[key], value, key);
});

test("a vendor updater gets the owning Codex home, and Antigravity's update switch is never passed on", async (t) => {
  const codex = await vendorFixture(t, "codex", {
    CODEX_HOME: "relative/home",
    NODE_OPTIONS: "--bad",
  });
  const codexPlan = await resolveGlobalToolUpdate(codex.item, undefined, codex.options);
  assert.equal(codexPlan.env.CODEX_HOME, join(codex.base, ".codex"));
  assert.equal(codexPlan.env.NODE_OPTIONS, undefined);
  assert.equal(codexPlan.command, "codex update");

  const antigravity = await vendorFixture(t, "antigravity", {
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    Agy_Cli_Disable_Auto_Update: "true",
  });
  const plan = await resolveGlobalToolUpdate(antigravity.item, undefined, antigravity.options);
  assert.deepEqual(
    Object.keys(plan.env).filter((key) => /^agy_cli_disable_auto_update$/i.test(key)),
    [],
  );
  assert.equal(plan.command, "agy update");
});

test("a vendor update is refused when the install changed since the scan or is not a proven update", async (t) => {
  const f = await vendorFixture(t);
  const resolve = (changes = {}) =>
    resolveGlobalToolUpdate({ ...f.item, ...changes }, undefined, f.options);
  for (const changes of /** @type {Partial<import("@versionstead/contracts/monitoring").Installation>[]} */ ([
    { updateStatus: "unknown" },
    { updateStatus: "current" },
    { origin: "unknown" },
    { availableVersion: null },
    { availableVersion: "2.1.340" },
    { availableVersion: "2.2.0-beta.1" },
  ]))
    await assert.rejects(resolve(changes), /no supported stable update/, JSON.stringify(changes));
  await assert.rejects(resolve({ rootId: "0".repeat(32) }), changedSinceScan);
  // The CLI updated itself between the scan and the click.
  f.state.version = "2.1.353";
  await assert.rejects(resolve(), changedSinceScan);
  f.state.version = null;
  await assert.rejects(resolve(), changedSinceScan);
  f.state.version = "2.1.340";
  await resolve();
  await rm(f.executable);
  await assert.rejects(resolve(), changedSinceScan);
});

test(
  "a vendor install that cannot be written is refused before its updater runs",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const f = await vendorFixture(t);
    const refused = {
      message:
        'Claude Code\'s folder is not writable. Run "claude update" in an authorized terminal, then scan this PC.',
    };
    const folder = dirname(f.executable);
    await chmod(folder, 0o555);
    try {
      await assert.rejects(resolveGlobalToolUpdate(f.item, undefined, f.options), refused);
    } finally {
      await chmod(folder, 0o755); // Or the cleanup could not empty it.
    }
    await chmod(f.file, 0o555);
    await assert.rejects(resolveGlobalToolUpdate(f.item, undefined, f.options), refused);
    await chmod(f.file, 0o755);
    await resolveGlobalToolUpdate(f.item, undefined, f.options);

    // Codex's updater adds a release folder and relinks `current`, both in packages/standalone.
    const codex = await vendorFixture(t, "codex");
    const standalone = join(codex.base, ".codex", "packages", "standalone");
    await chmod(standalone, 0o555);
    try {
      await assert.rejects(resolveGlobalToolUpdate(codex.item, undefined, codex.options), {
        message:
          'Codex\'s folder is not writable. Run "codex update" in an authorized terminal, then scan this PC.',
      });
    } finally {
      await chmod(standalone, 0o755);
    }
    await resolveGlobalToolUpdate(codex.item, undefined, codex.options);
  },
);

/** A plan whose updater is Node running `script`; the marker it may write names its process. */
async function vendorPlan(t, script) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "versionstead-vendor-run-")));
  const marker = join(base, "marker");
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return {
    marker,
    plan: {
      executable: process.execPath,
      args: ["-e", script.replace("MARK", markScript(marker))],
      cwd: base,
      env: { ...process.env, NODE_OPTIONS: "" },
      command: "claude update",
      source: null,
    },
  };
}
const markScript = (marker) =>
  `require("node:fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid))`;
/** Waits for the updater's marker, then for the updater itself, so no test leaves one behind. */
async function finished(marker) {
  const deadline = Date.now() + 10_000;
  for (let pid = 0; Date.now() < deadline;) {
    pid ||= Number(await readFile(marker, "utf8").catch(() => ""));
    if (pid && gone(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("The updater did not finish");
}

test("a vendor updater has no time limit, and a failure names the command to run", async (t) => {
  const { signal } = new AbortController();
  const slow = await vendorPlan(t, "setTimeout(() => MARK, 500)");
  await executeGlobalToolUpdate(slow.plan, signal, 50);
  await readFile(slow.marker);

  const failing = await vendorPlan(t, "process.exit(3)");
  await assert.rejects(executeGlobalToolUpdate(failing.plan, signal), {
    message:
      'The updater exited with code 3. Run "claude update" in a terminal to see why, then scan this PC.',
  });
  await assert.rejects(
    executeGlobalToolUpdate({ ...failing.plan, executable: `${slow.marker}-missing` }, signal),
    {
      message:
        'The updater could not start. Run "claude update" in a terminal to see why, then scan this PC.',
    },
  );
});

test("closing Versionstead stops waiting for a vendor updater but never stops it", async (t) => {
  const { plan, marker } = await vendorPlan(t, "setTimeout(() => MARK, 2000)");
  const controller = new AbortController();
  const running = executeGlobalToolUpdate(plan, controller.signal);
  const closed = assert.rejects(running, {
    message: "Versionstead closed while the updater was running. Scan this PC to see the result.",
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const aborted = performance.now();
  controller.abort();
  await closed;
  assert(performance.now() - aborted < 1000);
  await assert.rejects(readFile(marker), "The updater was still running");
  await finished(marker);
});

test("a vendor updater is not started once Versionstead is closing", async (t) => {
  const { plan, marker } = await vendorPlan(t, "MARK");
  await assert.rejects(executeGlobalToolUpdate(plan, AbortSignal.abort()), /was stopped/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(readFile(marker));
});

test("a vendor updater outlives the process that started it", async (t) => {
  const { plan, marker } = await vendorPlan(t, "setTimeout(() => MARK, 2000)");
  const adapter = new URL("../dist/adapters/global-tool-updates.js", import.meta.url).href;
  const parent = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { executeGlobalToolUpdate } from ${JSON.stringify(adapter)};
      executeGlobalToolUpdate(${JSON.stringify(plan)}, new AbortController().signal);
      setTimeout(() => process.exit(0), 200);`,
    ],
    { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" },
  );
  assert.equal(await new Promise((resolve) => parent.once("exit", resolve)), 0);
  await assert.rejects(readFile(marker), "The updater was still running");
  if (process.platform !== "win32")
    // POSIX keeps any orphan; ending the parent's group also shows that the updater left it.
    assert.throws(() => process.kill(-parent.pid, "SIGTERM"), { code: "ESRCH" });
  await finished(marker);
});

test("a vendor update counts only when the installed version reached the one shown", async (t) => {
  const f = await vendorFixture(t);
  const plan = await resolveGlobalToolUpdate(f.item, undefined, f.options);
  const verify = () => verifyGlobalToolUpdate(plan, f.item, f.host);
  await assert.rejects(verify(), {
    message:
      'The updater finished, but Claude Code is still 2.1.340. Run "claude update" in a terminal to see why, then scan this PC.',
  });
  f.state.version = null;
  const unread = {
    message: "The updater finished, but the installed version could not be read. Scan this PC.",
  };
  await assert.rejects(verify(), unread);
  for (const version of ["2.1.353", "2.2.0"]) {
    f.state.version = version;
    await verify();
  }
  await rm(f.executable);
  await assert.rejects(verify(), unread);
});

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
      const item: import("@versionstead/contracts/monitoring").Installation = {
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
