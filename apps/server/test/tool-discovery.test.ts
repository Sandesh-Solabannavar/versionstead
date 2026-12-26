import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  access,
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  discoverTools,
  gitHubSignIn,
  runTool,
  toolCandidates,
  toolExecutable as developmentTool,
  usableTool,
} from "../dist/adapters/development-tools.js";
import {
  discoverGlobalToolSources,
  npmGlobalCommand,
  pathNodeVersion,
} from "../dist/adapters/inventory.js";
import { outdatedExecutable } from "../dist/adapters/outdated.js";
import {
  firstExecutable,
  inspectBun,
  inspectNode,
  localPath,
  miseInstalls,
  miseShim,
  ownNode,
  ownerNode,
  runBounded,
  toolDirectories,
  toolExecutable,
} from "../dist/adapters/tool-paths.js";

const windows = process.platform === "win32";
const launcher = windows ? "npm.cmd" : "npm";
async function temporary(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "versionstead-discovery-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function executableFile(path, contents = "") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents);
  await chmod(path, 0o755);
}
// One executable that behaves as whatever name it is invoked by, like Volta, mise and snap shims. Its Bun
// answers the identity probe with the real Bun beside it.
async function multiCall(base) {
  const shims = join(base, "shims");
  await mkdir(shims);
  const realBun = join(base, "real-bun");
  await executableFile(realBun, "#!/bin/sh\necho 1.4.0\n");
  const program = join(base, "multi-call");
  await executableFile(
    program,
    `#!/bin/sh
case "$(basename "$0")" in
  node) exec "${process.execPath}" "$@" ;;
  bun) printf '%s' '{"version":"1.4.0","execPath":"${realBun}"}' ;;
  *) echo "dispatched on $0" >&2; exit 1 ;;
esac
`,
  );
  for (const name of ["node", "bun"]) await symlink(program, join(shims, name));
  return { shims, realBun };
}
// A package manager's package at <prefix>/<layout>/<name>, as Windows (node_modules/npm) or POSIX
// (lib/node_modules/npm) lay it out.
async function installManager(prefix, layout, name, version) {
  const directory = join(prefix, ...layout, name);
  const script = join(directory, "bin", name === "npm" ? "npm-cli.js" : "pnpm.cjs");
  await mkdir(join(directory, "bin"), { recursive: true });
  await writeFile(script, "");
  await writeFile(join(directory, "package.json"), JSON.stringify({ name, version }));
  return realpath(script);
}
const installNpm = (prefix, layout, version = "11.7.0") =>
  installManager(prefix, layout, "npm", version);

test("macOS and Linux keep PATH first, then add install, version-manager and system fallbacks", () => {
  // A Finder or Dock launch inherits only the system PATH, so the fallbacks must supply Homebrew and the managers.
  assert.deepEqual(
    toolDirectories({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, "darwin", "/Users/owner"),
    [
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/Users/owner/.bun/bin",
      "/Users/owner/.volta/bin",
      "/Users/owner/Library/pnpm",
      "/Users/owner/.local/bin",
      "/Users/owner/.local/share/mise/shims",
      "/Users/owner/.asdf/shims",
      "/Users/owner/.local/share/fnm/aliases/default/bin",
      "/Users/owner/.fnm/aliases/default/bin",
      "/Users/owner/Library/Application Support/fnm/aliases/default/bin",
    ],
  );
  assert.deepEqual(
    toolDirectories({ PATH: "/usr/local/bin:/home/owner/bin" }, "linux", "/home/owner"),
    [
      "/usr/local/bin",
      "/home/owner/bin",
      "/home/owner/.bun/bin",
      "/home/owner/.volta/bin",
      "/home/owner/.local/share/pnpm",
      "/home/owner/.local/bin",
      "/home/owner/.local/share/mise/shims",
      "/home/owner/.asdf/shims",
      "/home/owner/.local/share/fnm/aliases/default/bin",
      "/home/owner/.fnm/aliases/default/bin",
      "/usr/bin",
      "/bin",
      "/snap/bin",
    ],
  );
  const configured = {
    PATH: "/first",
    BUN_INSTALL: "/opt/bun",
    VOLTA_HOME: "/opt/volta",
    PNPM_HOME: "/opt/pnpm",
    FNM_DIR: "/opt/fnm",
  };
  assert.deepEqual(toolDirectories(configured, "darwin", "/Users/owner"), [
    "/first",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/bun/bin",
    "/opt/volta/bin",
    "/opt/pnpm",
    "/Users/owner/.local/bin",
    "/Users/owner/.local/share/mise/shims",
    "/Users/owner/.asdf/shims",
    "/opt/fnm/aliases/default/bin",
    "/usr/bin",
    "/bin",
  ]);
  assert.deepEqual(toolDirectories(configured, "linux", "/home/owner"), [
    "/first",
    "/usr/local/bin",
    "/opt/bun/bin",
    "/opt/volta/bin",
    "/opt/pnpm",
    "/home/owner/.local/bin",
    "/home/owner/.local/share/mise/shims",
    "/home/owner/.asdf/shims",
    "/opt/fnm/aliases/default/bin",
    "/usr/bin",
    "/bin",
    "/snap/bin",
  ]);
});

// nvm and fnm put Node on PATH from a shell profile, so an app started from a launcher never
// inherits it. nvm is a shell script and does not exist on Windows.
test(
  "nvm's default Node is found from its alias files, without a shell",
  { skip: process.platform === "win32" },
  async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "versionstead-nvm-test-")));
    t.after(() => rm(home, { recursive: true, force: true }));
    const nvm = join(home, ".nvm");
    for (const version of ["v18.20.0", "v22.3.0", "v20.11.1", "v9.11.2"])
      await mkdir(join(nvm, "versions", "node", version, "bin"), { recursive: true });
    await mkdir(join(nvm, "alias", "lts"), { recursive: true });
    const bin = (version) => join(nvm, "versions", "node", version, "bin");
    const found = async (alias, env = {}) => {
      if (alias === null) await rm(join(nvm, "alias", "default"), { force: true });
      else await writeFile(join(nvm, "alias", "default"), `${alias}\n`);
      return toolDirectories({ PATH: "/first", ...env }, "linux", home).filter((directory) =>
        directory.startsWith(nvm),
      );
    };
    assert.deepEqual(await found("v18.20.0"), [bin("v18.20.0")]);
    assert.deepEqual(await found("20"), [bin("v20.11.1")], "a partial version");
    assert.deepEqual(await found("node"), [bin("v22.3.0")], "the newest installed");
    assert.deepEqual(await found("stable"), [bin("v22.3.0")]);
    await writeFile(join(nvm, "alias", "lts", "*"), "lts/iron\n");
    await writeFile(join(nvm, "alias", "lts", "iron"), "v20.11.1\n");
    assert.deepEqual(await found("lts/*"), [bin("v20.11.1")], "an alias of an alias");
    // What nvm itself would not resolve falls back to the newest installed Node, never outside nvm.
    assert.deepEqual(await found(null), [bin("v22.3.0")]);
    assert.deepEqual(await found("24"), [bin("v22.3.0")], "not installed");
    assert.deepEqual(await found("default"), [bin("v22.3.0")], "an alias of itself");
    assert.deepEqual(await found("../../../etc/passwd"), [bin("v22.3.0")]);
    const directories = toolDirectories({ PATH: "/first" }, "linux", home);
    assert.ok(
      directories.indexOf(bin("v22.3.0")) < directories.indexOf("/usr/bin"),
      "before the system's own Node, as in the owner's shell",
    );
    assert.equal(directories[0], "/first");

    // NVM_DIR, or XDG_CONFIG_HOME/nvm, replaces ~/.nvm.
    const elsewhere = join(home, "config", "nvm");
    await mkdir(join(elsewhere, "versions", "node", "v21.0.0", "bin"), { recursive: true });
    const only = [join(elsewhere, "versions", "node", "v21.0.0", "bin")];
    const from = (env) =>
      toolDirectories({ PATH: "/first", ...env }, "linux", home).filter((directory) =>
        directory.startsWith(home),
      );
    assert.deepEqual(
      from({ NVM_DIR: elsewhere }).filter((directory) => directory.includes("/versions/node/")),
      only,
    );
    assert.deepEqual(
      from({ XDG_CONFIG_HOME: join(home, "config") }).filter((directory) =>
        directory.includes("/versions/node/"),
      ),
      only,
    );
    assert.deepEqual(
      toolDirectories({ PATH: "/first" }, "linux", join(home, "nobody")).filter((directory) =>
        directory.includes("/versions/node/"),
      ),
      [],
      "no nvm: nothing added",
    );
  },
);

test(
  "fnm's default Node is found through its default alias, without a shell",
  { skip: process.platform === "win32" },
  async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "versionstead-fnm-test-")));
    t.after(() => rm(home, { recursive: true, force: true }));
    const fnm = join(home, ".local", "share", "fnm");
    const installation = join(fnm, "node-versions", "v22.3.0", "installation");
    await mkdir(join(installation, "bin"), { recursive: true });
    await mkdir(join(fnm, "aliases"), { recursive: true });
    await symlink(process.execPath, join(installation, "bin", "node"));
    await symlink(installation, join(fnm, "aliases", "default"));
    assert.equal(
      await toolExecutable(
        "node",
        toolDirectories({ PATH: "" }, "linux", home).filter((directory) =>
          directory.startsWith(home),
        ),
      ),
      join(fnm, "aliases", "default", "bin", "node"),
    );
  },
);

test("fallback directories are absolute and unique: relative values, UNC-style entries and an empty home add nothing", () => {
  assert.deepEqual(
    toolDirectories(
      {
        PATH: "relative:./bin::~/bin:/dup:/dup:\\\\server\\share",
        BUN_INSTALL: "relative-bun",
        PNPM_HOME: "",
      },
      "linux",
      "",
    ),
    ["/dup", "/usr/local/bin", "/usr/bin", "/bin", "/snap/bin"],
  );
  // Windows keeps its own list; macOS/Linux variables and directories never leak into it.
  assert.deepEqual(toolDirectories({ PATH: "C:\\first", PNPM_HOME: "/opt/pnpm" }, "win32", "/h"), [
    "C:\\first",
  ]);
});

test(
  "POSIX executables keep the name they were found under so version-manager shims still dispatch",
  { skip: windows },
  async (t) => {
    const base = await temporary(t);
    const { shims, realBun } = await multiCall(base);
    assert.equal(await toolExecutable("node", [shims]), join(shims, "node"));
    assert.equal(await toolExecutable("missing", [shims]), null);
    const node = await inspectNode(join(shims, "node"));
    assert.deepEqual(node, { version: process.versions.node, execPath: process.execPath });
    assert.deepEqual(await inspectBun(join(shims, "bun")), { version: "1.4.0", execPath: realBun });
    // The shim is asked who it is; what a project run gets is the real Bun behind it.
    const root = await temporary(t);
    assert.deepEqual(await outdatedExecutable("bun", root, [shims]), {
      executable: realBun,
      prefix: [],
      version: "1.4.0",
    });
  },
);

test("Bun is asked for its own version and real path the same way", async () => {
  const shim = join(tmpdir(), "shims", "bun");
  const real = join(tmpdir(), "real", "bun");
  const seen = [];
  const run = async (file, args) => {
    seen.push([file, args]);
    return JSON.stringify({ version: "1.4.0", execPath: real });
  };
  assert.deepEqual(await inspectBun(shim, { run }), { version: "1.4.0", execPath: real });
  assert.equal(seen[0][0], shim);
  assert.equal(seen[0][1][0], "-e");
  assert.match(seen[0][1][1], /process\.versions\.bun.*process\.execPath/s);
  for (const candidate of ["relative/bun", "\\\\server\\share\\bun.exe", "//server/share/bun"])
    assert.equal(await inspectBun(candidate, { run }), null, candidate);
  assert.equal(seen.length, 1, "a relative or network candidate is never executed");
  assert.equal(
    await inspectBun(shim, {
      run: async () => JSON.stringify({ version: "1.4.0", execPath: "bun" }),
    }),
    null,
  );
});

test("a real Bun answers the probe with the version and path that it reports itself", async (t) => {
  const bun = await toolExecutable(windows ? "bun.exe" : "bun");
  if (!bun) return t.skip("Bun is unavailable on this host.");
  const reported = await inspectBun(bun);
  assert.ok(reported, "Bun must accept the probe");
  assert.equal(reported.version, execFileSync(bun, ["--version"], { encoding: "utf8" }).trim());
  assert.ok((await stat(reported.execPath)).isFile());
});

test("the bun -e probe never loads the owner's global bunfig preload (Bun reads it only for package-manager commands)", async (t) => {
  const bun = await toolExecutable(windows ? "bun.exe" : "bun");
  if (!bun) return t.skip("Bun is unavailable on this host.");
  const base = await temporary(t);
  const marker = join(base, "preloaded");
  const preload = join(base, "preload.js");
  await writeFile(preload, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  const config = join(base, "config");
  const local = join(base, "local");
  await mkdir(config);
  await mkdir(local);
  const bunfig = `preload = [${JSON.stringify(preload)}]\n`;
  await writeFile(join(config, ".bunfig.toml"), bunfig);
  await writeFile(join(local, "bunfig.toml"), bunfig);
  // Control: the same preload in a working-directory bunfig.toml does run for `bun -e`.
  execFileSync(bun, ["-e", "0"], {
    cwd: local,
    env: { ...process.env, BUN_OPTIONS: "" },
    stdio: "ignore",
  });
  assert.equal(await readFile(marker, "utf8"), "ran");
  await rm(marker);
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = config;
  try {
    assert.ok(await inspectBun(bun), "Bun must still answer the probe");
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
  await assert.rejects(
    access(marker),
    { code: "ENOENT" },
    "The global bunfig preload must not run",
  );
});

test("a rejected candidate does not end the search", async (t) => {
  const base = await temporary(t);
  const name = windows ? "tool.exe" : "tool";
  for (const directory of ["first", "second"]) await executableFile(join(base, directory, name));
  const candidates = [join(base, "first", name), join(base, "second", name)];
  const notFirst = async (candidate) => !candidate.startsWith(join(base, "first"));
  assert.equal(await firstExecutable(candidates, notFirst), join(base, "second", name));
  assert.equal(await firstExecutable(candidates, async () => false), null);
  assert.equal(await firstExecutable([join(base, "absent", name), ...candidates]), candidates[0]);
  assert.equal(
    await toolExecutable(name, [join(base, "absent"), join(base, "second")]),
    candidates[1],
  );
});

test("lookups consider only absolute local candidates, never the current directory or a network share", async (t) => {
  const base = await temporary(t);
  const name = windows ? "tool.exe" : "tool";
  await executableFile(join(base, name));
  const bin = join(base, "bin");
  await executableFile(join(bin, launcher));
  await installNpm(bin, ["node_modules"]);
  const root = await temporary(t);
  const previous = process.cwd();
  process.chdir(base);
  try {
    // Both exist and are executable relative to the current directory.
    assert.equal(await firstExecutable([name, `.${windows ? "\\" : "/"}${name}`]), null);
    assert.equal(await toolExecutable(name, ["."]), null);
    // A relative manager directory is not searched either, though a complete npm sits there.
    assert.equal(await outdatedExecutable("npm", root, ["bin"], join(base, "node-24")), null);
  } finally {
    process.chdir(previous);
  }
  assert.ok(await outdatedExecutable("npm", root, [bin], join(base, "node-24")));
  assert.equal(
    await firstExecutable([`\\\\server\\share\\${name}`, `//server/share/${name}`]),
    null,
  );
  assert.equal(await firstExecutable([join(base, name)]), join(base, name));
});

test("a local path is absolute with a drive letter on Windows and never a network share", () => {
  for (const [path, platform, expected] of [
    ["/usr/bin", "linux", true],
    ["/Applications/Tailscale.app", "darwin", true],
    ["bin", "linux", false],
    ["", "linux", false],
    ["//server/share/bin", "linux", false],
    ["C:\\Tools", "win32", true],
    ["c:/tools", "win32", true],
    ["C:tools", "win32", false],
    ["\\rooted", "win32", false],
    ["relative\\tools", "win32", false],
    ["\\\\server\\share\\tools", "win32", false],
    ["//server/share/tools", "win32", false],
  ] as const)
    assert.equal(localPath(path, platform), expected, `${platform}: ${path}`);
});

test("Node is verified by running it and trusting its own report of version and real path", async () => {
  assert.deepEqual(await inspectNode(process.execPath), {
    version: process.versions.node,
    execPath: process.execPath,
  });
  assert.deepEqual(await inspectNode(process.execPath, { sqlite: true }), {
    version: process.versions.node,
    execPath: process.execPath,
  });
  const shim = join(tmpdir(), "shims", "node");
  const real = join(tmpdir(), "real", "bin", "node-24");
  const seen = [];
  const report = (value) => async (file, args) => {
    seen.push([file, args]);
    return value;
  };
  assert.deepEqual(
    await inspectNode(shim, {
      run: report(JSON.stringify({ version: "24.5.0", execPath: real })),
    }),
    { version: "24.5.0", execPath: real },
  );
  assert.equal(seen[0][0], shim, "the candidate itself is run, not a resolved copy");
  assert.equal(seen[0][1][0], "-e");
  assert.match(seen[0][1][1], /process\.versions\.node.*process\.execPath/s);
  assert.doesNotMatch(seen[0][1][1], /node:sqlite/);
  await inspectNode(shim, { sqlite: true, run: report("{}") });
  assert.match(seen[1][1][1], /require\('node:sqlite'\)/);
  for (const bad of [
    "",
    "not json",
    "null",
    "[]",
    JSON.stringify({ version: 24, execPath: real }),
    JSON.stringify({ version: "v24", execPath: real }),
    JSON.stringify({ version: "24.5.0", execPath: "relative/node" }),
    JSON.stringify({ version: "24.5.0", execPath: "\\\\server\\share\\node.exe" }),
  ])
    assert.equal(await inspectNode(shim, { run: report(bad) }), null, bad);
  const calls = seen.length;
  for (const candidate of ["relative/node", "\\\\server\\share\\node.exe", "//server/share/node"])
    assert.equal(await inspectNode(candidate, { run: report("unused") }), null, candidate);
  assert.equal(seen.length, calls, "a relative or network candidate is never executed");
  assert.equal(
    await inspectNode(shim, {
      run: async () => {
        throw new Error("exit 1");
      },
    }),
    null,
  );
});

// The owner's own settings switch mise's auto-install on; every runner must switch it off again.
const autoInstallOn = {
  MISE_AUTO_INSTALL: "true",
  MISE_EXEC_AUTO_INSTALL: "true",
  MISE_NOT_FOUND_AUTO_INSTALL: "true",
};
const autoInstallOff = Object.fromEntries(Object.keys(autoInstallOn).map((key) => [key, "false"]));
const autoInstallScript = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(autoInstallOn))}.map((key) => [key, process.env[key]]))))`;
async function withEnvironment(changes, action) {
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changes);
  try {
    return await action();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("probes run in a fresh empty directory, with runtime options cleared, and leave nothing behind", async () => {
  const environment = {
    NODE_OPTIONS: "--no-warnings",
    BUN_OPTIONS: "--preload=./evil.js",
    ...autoInstallOn,
  };
  await withEnvironment(environment, async () => {
    const report = await runBounded(process.execPath, [
      "-e",
      `process.stdout.write(JSON.stringify([process.cwd(), require('node:fs').readdirSync('.'), process.env.NODE_OPTIONS, process.env.BUN_OPTIONS, ${JSON.stringify(Object.keys(autoInstallOn))}.map((key) => process.env[key])]))`,
    ]);
    const [cwd, entries, nodeOptions, bunOptions, autoInstall] = JSON.parse(report);
    assert.match(basename(cwd), /^versionstead-probe-/);
    assert.equal(await realpath(dirname(cwd)), await realpath(tmpdir()));
    assert.deepEqual(entries, []);
    assert.equal(nodeOptions, "");
    assert.equal(bunOptions, "");
    assert.deepEqual(autoInstall, ["false", "false", "false"], "mise must not install for a probe");
    await assert.rejects(access(cwd), { code: "ENOENT" });
  });
});

test("development tools run with mise's auto-install off", async (t) => {
  const base = await temporary(t);
  // Node under a tool's name prints the environment that the tool would have been given.
  const gh = join(base, windows ? "gh.exe" : "gh");
  await link(process.execPath, gh).catch(() => copyFile(process.execPath, gh));
  const report = await withEnvironment({ PATH: base, ...autoInstallOn }, () =>
    runTool("gh", ["-e", autoInstallScript]),
  );
  assert.deepEqual(JSON.parse(report), autoInstallOff);
});

test("global npm and Bun discovery runs with mise's auto-install off, and asks Bun from an empty folder", async (t) => {
  const base = await temporary(t);
  const root = join(base, "global", "lib", "node_modules");
  const cli = await installNpm(base, ["node_modules"]);
  // npm's script answers only when mise's auto-install is off and its debug logs go to a folder of
  // Versionstead's own, not the owner's ~/.npm/_logs; otherwise its root is not a path.
  await writeFile(
    cli,
    `const off = ${JSON.stringify(Object.keys(autoInstallOn))}.every((key) => process.env[key] === "false") && /versionstead-npm-logs-/.test(process.env.npm_config_logs_dir ?? "");
const [command, , key] = process.argv.slice(2);
const answers = { root: ${JSON.stringify(root)}, registry: "https://registry.npmjs.org/", userconfig: ${JSON.stringify(join(base, "user.npmrc"))}, globalconfig: ${JSON.stringify(join(base, "global.npmrc"))} };
process.stdout.write(off ? answers[command === "root" ? "root" : key] : "auto-install is on");
`,
  );
  await executableFile(join(base, launcher));
  if (!windows) {
    // Bun answers only its identity probe, from an empty directory, with auto-install off.
    const reply = JSON.stringify({ version: "1.4.0", execPath: join(base, "real-bun") });
    await executableFile(
      join(base, "bun"),
      `#!/bin/sh\n[ "$1" = "-e" ] && [ -z "$(ls -A)" ] && [ "$MISE_NOT_FOUND_AUTO_INSTALL" = false ] || exit 1\nprintf '%s' '${reply}'\n`,
    );
  }
  const sources = await withEnvironment(
    { ...autoInstallOn, BUN_INSTALL_GLOBAL_DIR: join(base, "bun-global") },
    () => discoverGlobalToolSources(undefined, [], [base]),
  );
  const npm = sources.find((source) => source.manager === "npm");
  assert.equal(npm.status, "detected", npm.error ?? "");
  assert.equal(npm.root, root);
  if (!windows) assert.equal(sources.find((source) => source.manager === "bun").version, "1.4.0");
});

test("a plain Node process is its own runtime but Electron's binary never runs a package manager's script", () => {
  assert.equal(ownNode(), process.execPath);
  Object.defineProperty(process.versions, "electron", { value: "44.0.0", configurable: true });
  try {
    assert.equal(ownNode(), null);
  } finally {
    delete process.versions.electron;
  }
});

test("npm's script is found beside its launcher or beside the verified Node, whatever the Node is called", async (t) => {
  const base = await temporary(t);
  const beside = join(base, "beside");
  await executableFile(join(beside, launcher));
  const cli = await installNpm(beside, ["node_modules"]);
  // Fedora's nodejs24 binary is /usr/bin/node-24: the name says nothing, the verified path does.
  const renamed = join(base, "node-24");
  assert.deepEqual(await npmGlobalCommand([beside], renamed), {
    executable: renamed,
    cli,
    version: "11.7.0",
  });
  // A version-manager launcher has no npm beside it; the Node it dispatches to owns the script.
  const shims = join(base, "shims");
  await executableFile(join(shims, launcher));
  const real = join(base, "real");
  const realCli = await installNpm(real, ["lib", "node_modules"]);
  const realNode = join(real, "bin", "node-24");
  assert.deepEqual(await npmGlobalCommand([shims], realNode), {
    executable: realNode,
    cli: realCli,
    version: "11.7.0",
  });
  await writeFile(
    join(real, "lib", "node_modules", "npm", "package.json"),
    JSON.stringify({ name: "not-npm", version: "11.7.0" }),
  );
  await assert.rejects(npmGlobalCommand([shims], realNode), /could not be verified/);
  assert.equal(await npmGlobalCommand([], realNode), null);
});

test(
  "without a Node of its own, npm runs under the real path that the discovered Node reports",
  { skip: windows },
  async (t) => {
    const base = await temporary(t);
    const shims = join(base, "shims");
    const real = join(base, "real");
    const realCli = await installNpm(real, ["lib", "node_modules"]);
    const realNode = join(real, "bin", "node-24");
    await executableFile(join(shims, "npm"));
    // Stands in for a shim whose real Node lives elsewhere.
    const reply = JSON.stringify({ version: "24.5.0", execPath: realNode });
    await executableFile(join(shims, "node"), `#!/bin/sh\nprintf '%s' '${reply}'\n`);
    const previous = process.env.VERSIONSTEAD_NODE_EXECUTABLE;
    try {
      delete process.env.VERSIONSTEAD_NODE_EXECUTABLE;
      const found = await npmGlobalCommand([shims], null);
      assert.deepEqual(found, { executable: realNode, cli: realCli, version: "11.7.0" });
      process.env.VERSIONSTEAD_NODE_EXECUTABLE = join(shims, "node");
      assert.equal(await npmGlobalCommand([], null), null);
      assert.equal((await npmGlobalCommand([shims], null)).executable, realNode);
      // The variable names the Node the coordinator runs on. npm's global folder belongs to the
      // Node that runs npm, so the owner's own Node still runs it when the two differ.
      const other = join(base, "other");
      await installNpm(other, ["lib", "node_modules"]);
      const otherReply = JSON.stringify({
        version: "24.9.0",
        execPath: join(other, "bin", "node"),
      });
      await executableFile(join(other, "bin", "node"), `#!/bin/sh\nprintf '%s' '${otherReply}'\n`);
      process.env.VERSIONSTEAD_NODE_EXECUTABLE = join(other, "bin", "node");
      assert.equal((await npmGlobalCommand([shims], null)).executable, realNode);
      // It stands in only where the owner has no Node on the search path.
      const launcherOnly = join(base, "launcher-only");
      await executableFile(join(launcherOnly, "npm"));
      assert.equal(
        (await npmGlobalCommand([launcherOnly], null)).executable,
        join(other, "bin", "node"),
      );
      process.env.VERSIONSTEAD_NODE_EXECUTABLE = "relative/node";
      await assert.rejects(npmGlobalCommand([launcherOnly], null), /could not be verified/);
    } finally {
      if (previous === undefined) delete process.env.VERSIONSTEAD_NODE_EXECUTABLE;
      else process.env.VERSIONSTEAD_NODE_EXECUTABLE = previous;
    }
  },
);

test("native manager discovery searches the given directories but never the project or node_modules", async (t) => {
  const root = await temporary(t);
  const base = await temporary(t);
  const node = join(base, "node-24");
  const inProject = join(root, "bin");
  await executableFile(join(inProject, launcher));
  await installNpm(inProject, ["node_modules"]);
  const inModules = join(base, "node_modules", ".bin");
  await executableFile(join(inModules, launcher));
  await installNpm(inModules, ["node_modules"]);
  const system = join(base, "system");
  await executableFile(join(system, launcher));
  const cli = await installNpm(system, ["node_modules"]);
  assert.deepEqual(await outdatedExecutable("npm", root, [inProject, inModules, system], node), {
    executable: node,
    prefix: [cli],
    version: "11.7.0",
  });
  assert.equal(await outdatedExecutable("npm", root, [inProject, inModules], node), null);
  // A shim has no npm beside it: the Node it was installed with owns the script.
  const shims = join(base, "shims");
  await executableFile(join(shims, launcher));
  const real = join(base, "real");
  const realCli = await installNpm(real, ["lib", "node_modules"]);
  assert.deepEqual(await outdatedExecutable("npm", root, [shims], join(real, "bin", "node-24")), {
    executable: join(real, "bin", "node-24"),
    prefix: [realCli],
    version: "11.7.0",
  });
  // Only npm 11 has verified output; Electron's own binary cannot run a package manager's script.
  await installNpm(real, ["lib", "node_modules"], "10.9.0");
  assert.equal(await outdatedExecutable("npm", root, [shims], join(real, "bin", "node-24")), null);
  assert.equal(await outdatedExecutable("npm", root, [system], null), null);
});

test(
  "npm and pnpm launchers are only located; their scripts run under Node, never the launcher",
  { skip: windows },
  async (t) => {
    const base = await temporary(t);
    const root = await temporary(t);
    const log = join(base, "launchers.log");
    const shims = join(base, "shims");
    // Volta reads a project's "volta" pins and may fetch what it names, so a launcher must never run.
    for (const manager of ["npm", "pnpm"])
      await executableFile(
        join(shims, manager),
        `#!/bin/sh\necho "${manager} launcher run in $(pwd -P)" >> "${log}"\nexit 1\n`,
      );
    const real = join(base, "real");
    const npmCli = await installManager(real, ["lib", "node_modules"], "npm", "11.7.0");
    const pnpmCli = await installManager(real, ["lib", "node_modules"], "pnpm", "10.14.0");
    const node = join(real, "bin", "node-24");
    assert.deepEqual(await outdatedExecutable("npm", root, [shims], node), {
      executable: node,
      prefix: [npmCli],
      version: "11.7.0",
    });
    assert.deepEqual(await outdatedExecutable("pnpm", root, [shims], node), {
      executable: node,
      prefix: [pnpmCli],
      version: "10.14.0",
    });
    await assert.rejects(access(log), { code: "ENOENT" });
  },
);

test("macOS git is not run until the developer tools exist, and that is asked only once", async () => {
  const calls = [];
  const missing = async (file, args) => {
    calls.push([file, ...args]);
    throw new Error("xcode-select: error: unable to get active developer directory");
  };
  assert.equal(await usableTool("git", "/usr/bin/git", "darwin", missing), false);
  assert.equal(await usableTool("git", "/usr/bin/git", "darwin", missing), false);
  assert.deepEqual(calls, [["/usr/bin/xcode-select", "-p"]]);
  // Only Apple's stub is gated: other Git builds, other tools and other platforms never ask.
  assert.equal(await usableTool("git", "/opt/homebrew/bin/git", "darwin", missing), true);
  assert.equal(await usableTool("ssh", "/usr/bin/ssh", "darwin", missing), true);
  assert.equal(await usableTool("git", "/usr/bin/git", "linux", missing), true);
  assert.equal(await usableTool("git", "/usr/bin/git", "win32", missing), true);
  assert.equal(calls.length, 1);
  const installed = async (file, args) => {
    calls.push([file, ...args]);
    return "/Library/Developer/CommandLineTools\n";
  };
  assert.equal(await usableTool("git", "/usr/bin/git", "darwin", installed), true);
  assert.equal(await usableTool("git", "/usr/bin/git", "darwin", installed), true);
  assert.equal(calls.length, 2);
});

test("a git found outside Apple's stub is used without asking about developer tools", async (t) => {
  const base = await temporary(t);
  await executableFile(join(base, "brew", "git"));
  const asked = [];
  const run = async (file) => {
    asked.push(file);
    throw new Error("must not be asked");
  };
  assert.equal(
    await developmentTool("git", { directories: [join(base, "brew")], platform: "darwin", run }),
    join(base, "brew", "git"),
  );
  assert.equal(await developmentTool("git", { directories: [], platform: "darwin", run }), null);
  assert.deepEqual(asked, []);
});

test("tool candidates keep PATH first and add only each tool's own locations after the shared fallbacks", () => {
  const directories = [join(tmpdir(), "first"), join(tmpdir(), "second")];
  assert.deepEqual(
    toolCandidates("git", { platform: "linux", directories }),
    directories.map((directory) => join(directory, "git")),
  );
  const tailscale = toolCandidates("tailscale", { platform: "darwin", directories });
  assert.deepEqual(
    tailscale.slice(0, 2),
    directories.map((d) => join(d, "tailscale")),
  );
  assert.equal(tailscale.at(-1), "/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  assert.equal(tailscale.length, 3);
  assert.equal(toolCandidates("tailscale", { platform: "linux", directories }).length, 2);
  assert.equal(toolCandidates("git", { platform: "darwin", directories }).length, 2);
  // A relative or network directory is not a candidate, wherever it came from.
  const ok = join(tmpdir(), "ok");
  assert.deepEqual(
    toolCandidates("git", { platform: "linux", directories: ["bin", "//server/share", ok] }),
    [join(ok, "git")],
  );
});

test("Windows extra directories that are relative or network shares are dropped", () => {
  const env = { ProgramFiles: "\\\\server\\share", SystemRoot: "relative\\Windows" };
  assert.deepEqual(toolCandidates("git", { platform: "win32", directories: [], env }), []);
});

test(
  "Windows candidates keep the .exe names and the Git, GitHub CLI, Tailscale and OpenSSH directories",
  { skip: !windows },
  () => {
    const [first, ...rest] = toolCandidates("git", {
      platform: "win32",
      directories: ["C:\\first"],
    });
    assert.equal(first, "C:\\first\\git.exe");
    const programs = process.env.ProgramFiles ?? "C:\\Program Files";
    for (const suffix of [
      join(programs, "Git", "cmd", "git.exe"),
      join(programs, "GitHub CLI", "git.exe"),
      join(programs, "Tailscale", "git.exe"),
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "git.exe"),
    ])
      assert(rest.includes(suffix), suffix);
  },
);

test("Git discovery is skipped, not failed, while Git context is off, so the switch can be turned back on", async () => {
  const calls = [];
  const run = async (name) => {
    calls.push(name);
    return `${name} 1.2.3\nsecond line`;
  };
  const enabled = await discoverTools(true, run);
  assert.deepEqual(calls.sort(), ["gh", "gh", "git", "glab", "ssh", "tailscale"]);
  assert.deepEqual(enabled.git, { available: true, version: "git 1.2.3" });
  calls.length = 0;
  const disabled = await discoverTools(false, run);
  assert.deepEqual(
    calls.sort(),
    ["gh", "gh", "glab", "ssh", "tailscale"],
    "Git must not be executed",
  );
  assert.equal(disabled.git.version, null);
  // Located, not executed: the interface keeps its enable switch whenever Git is installed.
  assert.equal(disabled.git.available, (await developmentTool("git")) !== null);
});

test("gh is asked whether it is signed in, without letting it rotate the stored credential", async () => {
  const at = Date.parse("2026-12-22T12:00:00Z");
  const status = (...accounts) => JSON.stringify({ hosts: { "github.com": accounts } });
  const account = { state: "success", active: true, host: "github.com", login: "owner" };
  const expired = { ...account, state: "error", refreshable: true };
  const other = { ...account, active: false, state: "error", login: "other" };
  const answers: [string, boolean | null][] = [
    [status(account), true],
    [status(other, account), true],
    ['{"hosts":{}}', false],
    [status({ ...account, state: "error" }), null], // offline, or a keyring gh cannot read
    [status({ ...expired, refreshTokenExpiresAt: "2027-06-22T05:09:28Z" }), true],
    [status({ ...expired, refreshTokenExpiresAt: "2026-12-01T00:00:00Z" }), null],
    [status(expired), null],
    ["not json", null],
  ];
  for (const [output, expected] of answers)
    assert.deepEqual(
      gitHubSignIn(output, at),
      expected ? { signedIn: true, account: "owner" } : { signedIn: expected },
      output,
    );

  let asked;
  const discover = (answer) =>
    discoverTools(false, async (name, args) => {
      if (name !== "gh" || args[0] !== "auth") return `${name} 1.2.3`;
      asked = args;
      return answer();
    });
  assert.deepEqual((await discover(() => status(account))).github, {
    available: true,
    version: "gh 1.2.3",
    signedIn: true,
    account: "owner",
  });
  assert(asked.includes("--no-refresh"));
  assert(!asked.includes("--show-token"));
  // An older gh refuses the flags: it is still installed, and its sign-in is unknown.
  const refused = await discover(() => Promise.reject(new Error("unknown flag")));
  assert.deepEqual(refused.github, { available: true, version: "gh 1.2.3", signedIn: null });
});

test("a mise shim is never run to inspect a runtime: mise installs a lazy tool on first use", async (t) => {
  const root = await temporary(t);
  const runs = [];
  const run = async (file) => {
    runs.push(file);
    return JSON.stringify({ version: "24.5.0", execPath: process.execPath });
  };
  const node = windows ? "node.exe" : "node";
  assert.equal(
    await inspectNode(join(root, ".local", "share", "mise", "shims", node), { run }),
    null,
  );
  assert.equal(
    await inspectBun(join(root, "mise", "shims", windows ? "bun.exe" : "bun"), { run }),
    null,
  );
  const saved = process.env.MISE_DATA_DIR;
  process.env.MISE_DATA_DIR = join(root, "custom");
  t.after(() => {
    if (saved === undefined) delete process.env.MISE_DATA_DIR;
    else process.env.MISE_DATA_DIR = saved;
  });
  assert.equal(await inspectNode(join(root, "custom", "shims", node), { run }), null);
  assert.deepEqual(runs, [], "no shim was run");
  assert.ok(
    await inspectNode(join(root, "bin", node), { run }),
    "any other candidate is still asked",
  );
  assert.equal(runs.length, 1);
});

test("a link to the mise binary is a shim wherever it sits", { skip: windows }, async (t) => {
  const root = await temporary(t);
  const marker = join(root, "ran");
  await mkdir(join(root, "mise-bin"));
  await writeFile(join(root, "mise-bin", "mise"), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(root, "mise-bin", "mise"), 0o755);
  await mkdir(join(root, "elsewhere"));
  await symlink(join(root, "mise-bin", "mise"), join(root, "elsewhere", "node"));
  assert.equal(await miseShim(join(root, "elsewhere", "node")), true);
  assert.equal(await inspectNode(join(root, "elsewhere", "node")), null);
  await assert.rejects(access(marker), "the shim never ran");
});

test("a Node that only mise provides is found among its installs, newest first", async (t) => {
  const root = await temporary(t);
  const data = join(root, "mise");
  const file = windows ? "node.exe" : "node";
  for (const version of ["22.11.0", "24.2.0", "24.10.1"])
    await mkdir(join(data, "installs", "node", version), { recursive: true });
  assert.deepEqual(
    await miseInstalls("node", file, { MISE_DATA_DIR: data }),
    ["24.10.1", "24.2.0", "22.11.0"].map((version) =>
      windows
        ? join(data, "installs", "node", version, file)
        : join(data, "installs", "node", version, "bin", file),
    ),
  );
  assert.deepEqual(await miseInstalls("bun", "bun", { MISE_DATA_DIR: data }), []);
  assert.deepEqual(await miseInstalls("node", file, { MISE_DATA_DIR: "relative" }), []);
});

// Shims that link to a stand-in mise. It answers `mise which node` as `active` says and records every call.
async function miseWithNode(base, active) {
  const shims = join(base, "mise", "shims");
  const bin = join(base, "bin");
  const calls = join(base, "calls");
  const mise = join(bin, "mise");
  await executableFile(
    mise,
    `#!/bin/sh
echo "$(basename "$0") $* auto=$MISE_NOT_FOUND_AUTO_INSTALL" >> '${calls}'
${active ? `echo '${active}'` : "echo 'node is not currently active' >&2; exit 1"}
`,
  );
  await mkdir(shims, { recursive: true });
  for (const name of ["node", "npm"]) await symlink(mise, join(shims, name));
  return { shims, bin, calls };
}
// A Node at <base>/<name>/bin that reports itself, with its own npm.
async function nodeWithNpm(base, name, version) {
  const node = join(base, name, "bin", "node");
  const reply = JSON.stringify({ version, execPath: node });
  await executableFile(node, `#!/bin/sh\nprintf '%s' '${reply}'\n`);
  return { node, cli: await installNpm(join(base, name), ["lib", "node_modules"]) };
}

test(
  "behind a mise shim, the owner's Node is the one mise has active, asked without running the shim",
  { skip: windows },
  async (t) => {
    const base = await temporary(t);
    const active = await nodeWithNpm(base, "active", "22.11.0");
    await nodeWithNpm(base, "system", "26.1.0");
    const { shims, bin, calls } = await miseWithNode(base, active.node);
    const directories = [shims, join(base, "system", "bin"), bin];
    assert.deepEqual(await ownerNode(directories), { version: "22.11.0", execPath: active.node });
    assert.equal(
      await readFile(calls, "utf8"),
      `mise -C ${homedir()} which node auto=false\n`,
      "Only mise itself ran, from the owner's home, and it may not install",
    );
    assert.equal(await pathNodeVersion(directories), "22.11.0");
    // The owner's Node decides which global packages npm sees, not the Node Versionstead runs on.
    for (const own of [null, process.execPath])
      assert.deepEqual(await npmGlobalCommand(directories, own), {
        executable: active.node,
        cli: active.cli,
        version: "11.7.0",
      });
  },
);

test(
  "a mise shim with no active Node passes to the next Node on PATH, as the shim itself does",
  { skip: windows },
  async (t) => {
    const base = await temporary(t);
    const system = await nodeWithNpm(base, "system", "26.1.0");
    const { shims, bin } = await miseWithNode(base, null);
    const directories = [shims, join(base, "system", "bin"), bin];
    assert.deepEqual(await ownerNode(directories), { version: "26.1.0", execPath: system.node });
    assert.equal((await npmGlobalCommand(directories, null)).cli, system.cli);
    assert.equal(await ownerNode([shims, bin]), null, "Nothing else on PATH");
    assert.equal(
      await ownerNode([shims, join(base, "system", "bin")]),
      null,
      "Without mise to ask, another Node is not guessed",
    );
  },
);

test("development tools come from real files, never from a mise shim", async (t) => {
  const root = await temporary(t);
  const name = windows ? "gh.exe" : "gh";
  const shims = join(root, "mise", "shims");
  const real = join(root, "real");
  for (const directory of [shims, real]) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, name), "");
    await chmod(join(directory, name), 0o755);
  }
  assert.equal(
    await developmentTool("gh", { directories: [shims, real], env: {} }),
    join(real, name),
  );
});

test("a Bun that only a mise shim provides is reported as such and never run", async (t) => {
  const root = await temporary(t);
  const marker = join(root, "ran");
  const shims = join(root, "mise", "shims");
  const name = windows ? "bun.exe" : "bun";
  await mkdir(shims, { recursive: true });
  await writeFile(join(shims, name), windows ? "" : `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(shims, name), 0o755);
  const bun = (await discoverGlobalToolSources(undefined, [], [shims])).find(
    (source) => source.manager === "bun",
  );
  assert.equal(bun.status, "unavailable");
  assert.match(bun.error, /mise shim/);
  await assert.rejects(access(marker), "the shim never ran");
});
