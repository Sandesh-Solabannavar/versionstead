// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError } from "../dist/adapters/background-host.js";
import {
  LAUNCHER_MARK,
  installCommand,
  launcherFolder,
  posixLauncher,
  registryUserPath,
  uninstallCommand,
  windowsLauncher,
  withPathEntry,
  withoutPathEntry,
} from "../dist/adapters/command-launcher.js";

test("launchers run the pinned Node with this checkout and are recognizably ours", () => {
  assert.equal(
    posixLauncher("/usr/bin/node", "/home/o/vs/scripts/versionstead.mjs"),
    "#!/bin/sh\n# versionstead launcher\nexec '/usr/bin/node' '/home/o/vs/scripts/versionstead.mjs' \"$@\"\n",
  );
  assert.equal(
    windowsLauncher(
      "C:\\Program Files\\nodejs\\node.exe",
      "D:\\My Code\\vs\\scripts\\versionstead.mjs",
    ),
    '@echo off\r\nrem versionstead launcher\r\n"C:\\Program Files\\nodejs\\node.exe" "D:\\My Code\\vs\\scripts\\versionstead.mjs" %*\r\n',
  );
  assert.throws(() => windowsLauncher("C:\\100%\\node.exe", "x"), HostError);
  assert.throws(() => windowsLauncher('C:\\a"b\\node.exe', "x"), HostError);
  assert.throws(() => posixLauncher("/it's/node", "x"), HostError);
  assert.throws(() => posixLauncher("/n\node", "x"), HostError);
  assert.ok(posixLauncher("/n", "/e").includes(LAUNCHER_MARK));
});

test("PATH gains the folder once and loses only it", () => {
  const f = "C:\\Users\\o\\AppData\\Local\\Programs\\Versionstead\\bin";
  assert.equal(withPathEntry("C:\\a;%USERPROFILE%\\b", f), `C:\\a;%USERPROFILE%\\b;${f}`);
  assert.equal(withPathEntry(`C:\\a;${f.toLowerCase()}\\`, f), `C:\\a;${f.toLowerCase()}\\`);
  assert.equal(withPathEntry("", f), f);
  assert.equal(withoutPathEntry(`C:\\a;${f};C:\\b`, f), "C:\\a;C:\\b");
  assert.throws(() => withPathEntry("C:\\a", "C:\\x;y"), HostError);
});

test("launcher folder follows t3code's candidates", () => {
  assert.equal(
    launcherFolder("linux", "/h", {}, () => false),
    "/h/.local/bin",
  );
  assert.equal(
    launcherFolder("linux", "/h", {}, (p) => p === "/h/bin"),
    "/h/bin",
  );
  assert.equal(
    launcherFolder(
      "win32",
      "C:\\Users\\o",
      { LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local" },
      () => false,
    ),
    "C:\\Users\\o\\AppData\\Local\\Programs\\Versionstead\\bin",
  );
});

test("install twice keeps one launcher and one PATH entry; a foreign versionstead is left alone", async () => {
  const home = await mkdtemp(join(tmpdir(), "vs-launcher-"));
  try {
    const lines = /** @type {string[]} */ ([]);
    const context = {
      platform: /** @type {NodeJS.Platform} */ ("linux"),
      home,
      env: { PATH: "/usr/bin" },
      node: "/usr/bin/node",
      entry: "/vs/scripts/versionstead.mjs",
      out: (/** @type {string} */ line) => lines.push(line),
    };
    const folder = join(home, ".local", "bin");
    const file = join(folder, "versionstead");
    await installCommand(context);
    await installCommand(context);
    assert.equal(await readFile(file, "utf8"), posixLauncher(context.node, context.entry));
    assert.equal((await stat(file)).mode & 0o777, 0o755);
    assert.equal(lines[0], `versionstead is installed at ${folder}.`);
    assert.equal(lines[1], `Add it to your PATH: export PATH="${folder}:$PATH"`);
    lines.length = 0;
    await installCommand({ ...context, env: { PATH: `/usr/bin:${folder}` } });
    assert.deepEqual(lines, [`versionstead is installed at ${folder}.`]);
    await uninstallCommand(context);
    await assert.rejects(stat(file));
    assert.equal(lines.at(-1), "versionstead command removed.");

    await mkdir(folder, { recursive: true });
    await writeFile(file, "#!/bin/sh\necho other\n");
    lines.length = 0;
    await installCommand(context);
    await uninstallCommand(context);
    assert.equal(await readFile(file, "utf8"), "#!/bin/sh\necho other\n");
    const foreign = `Another versionstead command is already at ${folder}; it was left unchanged.`;
    assert.deepEqual(lines, [foreign, foreign]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Windows install and uninstall edit only the user PATH through userPath", async () => {
  const home = await mkdtemp(join(tmpdir(), "vs-launcher-"));
  // win32 paths on Linux are relative file names; run inside the temp home so nothing lands elsewhere.
  const cwd = process.cwd();
  process.chdir(home);
  try {
    let stored = "C:\\a";
    const writes = /** @type {string[]} */ ([]);
    const lines = /** @type {string[]} */ ([]);
    const localAppData = join(home, "Local");
    const context = {
      platform: /** @type {NodeJS.Platform} */ ("win32"),
      home,
      env: { LOCALAPPDATA: localAppData },
      node: "C:\\node.exe",
      entry: "C:\\vs.mjs",
      out: (/** @type {string} */ line) => lines.push(line),
      userPath: {
        read: async () => stored,
        write: async (/** @type {string} */ value) => {
          writes.push(value);
          stored = value;
        },
      },
    };
    await installCommand(context);
    await installCommand(context);
    assert.equal(writes.length, 1);
    assert.match(stored, /^C:\\a;.*Programs\\Versionstead\\bin$/);
    assert.equal(lines.at(-1), "Open a new terminal to use versionstead.");
    await uninstallCommand(context);
    assert.equal(stored, "C:\\a");
  } finally {
    process.chdir(cwd);
    await rm(home, { recursive: true, force: true });
  }
});

test("the registry PATH write sends the value as base64 UTF-8 so non-ASCII entries survive", async () => {
  const value = "C:\\Users\\Zoë\\tools;%USERPROFILE%\\b";
  const calls = /** @type {{ script: string; input: string }[]} */ ([]);
  const store = registryUserPath(async (script, input) => {
    calls.push({ script, input });
    return { code: 0, stdout: Buffer.from(value, "utf8").toString("base64") };
  });
  assert.equal(await store.read(), value);
  await store.write(value);
  const write = calls[1];
  assert.equal(Buffer.from(write?.input ?? "", "base64").toString("utf8"), value);
  assert.match(
    write?.script ?? "",
    /UTF8\.GetString\(\[Convert\]::FromBase64String\(\[Console\]::In\.ReadToEnd/,
  );
  assert.ok(!(write?.script ?? "").includes("Zoë"));
});
