import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { runPowerShell } from "../dist/runtime.js";
import { HostError } from "../dist/adapters/background-host.js";
import {
  LAUNCHER_MARK,
  installCommand,
  launcherStatus,
  launcherFolder,
  posixLauncher,
  readLauncher,
  registryUserPath,
  restoreLauncher,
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
  const win = windowsLauncher(
    "C:\\Program Files\\nodejs\\node.exe",
    "D:\\My Code\\vs\\scripts\\versionstead.mjs",
  );
  assert.match(win, /^@echo off\r\nrem versionstead launcher\r\n/);
  assert.match(win, /setlocal EnableExtensions DisableDelayedExpansion\r\n/);
  assert.match(win, /if not exist "C:\\Program Files\\nodejs\\node\.exe" goto moved\r\n/);
  assert.match(win, /if not exist "D:\\My Code\\vs\\scripts\\versionstead\.mjs" goto moved\r\n/);
  assert.match(
    win,
    /:run\r\n"C:\\Program Files\\nodejs\\node\.exe" "D:\\My Code\\vs\\scripts\\versionstead\.mjs" %\*\r\n$/,
  );
  assert.ok(!win.includes("chcp"));
  // Percent signs in paths are doubled so cmd.exe does not expand them as env vars.
  const percent = windowsLauncher("C:\\100%\\node.exe", "D:\\50%\\vs.mjs");
  assert.ok(percent.includes('"C:\\100%%\\node.exe" "D:\\50%%\\vs.mjs" %*'));
  assert.throws(() => windowsLauncher('C:\\a"b\\node.exe', "x"), HostError);
  assert.throws(() => posixLauncher("/it's/node", "x"), HostError);
  assert.throws(() => posixLauncher("/n\node", "x"), HostError);
  assert.ok(posixLauncher("/n", "/e").includes(LAUNCHER_MARK));
});

test("the installed app's launcher runs it as Node, and an AppImage's names only the file", async (t) => {
  assert.equal(
    posixLauncher("/opt/V/versionstead-desktop", "/opt/V/vs.mjs", { electron: true }),
    "#!/bin/sh\n# versionstead launcher\nexport ELECTRON_RUN_AS_NODE=1\nexec '/opt/V/versionstead-desktop' '/opt/V/vs.mjs' \"$@\"\n",
  );
  if (process.platform === "win32") return;
  const home = await mkdtemp(join(tmpdir(), "vs-launcher-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const context = {
    platform: "linux" as NodeJS.Platform,
    home,
    env: {},
    node: "/home/o/Versionstead-x86_64.AppImage",
    entry: "/tmp/.mount_VersioAAA/resources/app/scripts/versionstead.mjs",
    electron: true,
    appImage: true,
    out: () => {},
  };
  await installCommand(context);
  const text = await readFile(join(home, ".local", "bin", "versionstead"), "utf8");
  assert.ok(text.includes("exec '/home/o/Versionstead-x86_64.AppImage' "));
  assert.ok(!text.includes(".mount_"));
  // The next run has another mount and still knows its own command; another file does not.
  const entry = context.entry.replace("AAA", "BBB");
  assert.equal(await launcherStatus({ ...context, entry }), "this");
  assert.equal(await launcherStatus({ ...context, node: "/home/o/Other.AppImage" }), "other");
});

test("PATH gains the folder once and loses only it", () => {
  const f = "C:\\Users\\o\\AppData\\Local\\Programs\\Versionstead\\bin";
  assert.equal(withPathEntry("C:\\a;%USERPROFILE%\\b", f), `C:\\a;%USERPROFILE%\\b;${f}`);
  assert.equal(withPathEntry(`C:\\a;${f.toLowerCase()}\\`, f), `C:\\a;${f.toLowerCase()}\\`);
  assert.equal(withPathEntry("", f), f);
  assert.equal(withoutPathEntry(`C:\\a;${f};C:\\b`, f), "C:\\a;C:\\b");
  // Uninstall gives back exactly the value install found (found on the owner's PC: a trailing ";").
  for (const value of ["", "C:\\a", "C:\\a;", "C:\\a;;", ";C:\\a", "%SystemRoot%;C:\\b;"])
    assert.equal(withoutPathEntry(withPathEntry(value, f), f), value, JSON.stringify(value));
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

test(
  "install twice keeps one launcher and one PATH entry; a foreign versionstead is left alone",
  // A POSIX home on a Windows host has a drive colon, which breaks the ":"-separated PATH it simulates.
  { skip: process.platform === "win32" },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "vs-launcher-"));
    try {
      const lines = [] as string[];
      const context = {
        platform: "linux" as NodeJS.Platform,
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
  },
);

test("Windows install and uninstall edit only the user PATH through userPath", async () => {
  const home = await mkdtemp(join(tmpdir(), "vs-launcher-"));
  // win32 paths on Linux are relative file names; run inside the temp home so nothing lands elsewhere.
  const cwd = process.cwd();
  process.chdir(home);
  try {
    let stored = "C:\\a";
    const writes = [] as string[];
    const lines = [] as string[];
    const localAppData = join(home, "Local");
    const context = {
      platform: "win32" as NodeJS.Platform,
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
  const calls = [] as { script: string; input: string }[];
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

test("a PATH read that is not base64 is refused, so no PATH is written from it", async () => {
  const writes = [];
  for (const stdout of ["Exception calling GetValue: access denied", "QzpcYQ==\r\n<garbled>"]) {
    const store = registryUserPath(async (_script, input) => {
      if (input) writes.push(input);
      return { code: 0, stdout };
    });
    await assert.rejects(store.read(), HostError);
  }
  assert.deepEqual(writes, []);
  const empty = registryUserPath(async () => ({ code: 0, stdout: "\r\n" }));
  assert.equal(await empty.read(), "");
});

test(
  "launcher: install and uninstall round-trip on a real user PATH",
  {
    skip: process.platform !== "win32" || process.env.VERSIONSTEAD_SCHTASKS_SMOKE !== "1",
  },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "vs-launcher-smoke-"));
    const localAppData = join(home, "Local");
    const userPath = registryUserPath();
    const kind = async () =>
      (
        await runPowerShell(
          "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); if ($k -and ($k.GetValueNames() -contains 'Path')) { [Console]::Out.Write($k.GetValueKind('Path')) } else { [Console]::Out.Write('none') }",
          "",
        )
      ).stdout.trim();
    const original = await userPath.read();
    const entry = "C:\\vs-smoke-Zoë";
    const seeded = original ? `${original};${entry}` : entry;
    const context = {
      platform: "win32" as NodeJS.Platform,
      home,
      env: { LOCALAPPDATA: localAppData },
      node: process.execPath,
      entry: join(home, "versionstead.mjs"),
      out: () => {},
      userPath,
    };
    const folder = join(localAppData, "Programs", "Versionstead", "bin");
    const entries = async () => (await userPath.read()).split(";");
    try {
      await userPath.write(seeded);
      const seededKind = await kind();
      await installCommand(context);
      const added = await entries();
      assert.ok(added.includes(entry), "the non-ASCII entry survived install");
      assert.equal(added.filter((item) => item === folder).length, 1);
      await uninstallCommand(context);
      assert.equal(await userPath.read(), seeded);
      assert.equal(await kind(), seededKind);
    } finally {
      await userPath.write(original);
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("an Electron launcher sets ELECTRON_RUN_AS_NODE only inside its own cmd scope", () => {
  const text = windowsLauncher(
    "C:\\P\\Versionstead.exe",
    "C:\\P\\resources\\app\\scripts\\versionstead.mjs",
    true,
  );
  assert.ok(text.includes("setlocal EnableExtensions DisableDelayedExpansion\r\n"));
  assert.ok(text.includes('set "ELECTRON_RUN_AS_NODE=1"\r\n'));
  assert.ok(text.includes('if not exist "C:\\P\\Versionstead.exe" goto moved\r\n'));
  assert.ok(
    text.includes('if not exist "C:\\P\\resources\\app\\scripts\\versionstead.mjs" goto moved\r\n'),
  );
  assert.ok(
    text.includes(
      '"C:\\P\\Versionstead.exe" "C:\\P\\resources\\app\\scripts\\versionstead.mjs" %*',
    ),
  );
  assert.ok(!text.includes("chcp"));
  // The plain-Node launcher omits ELECTRON_RUN_AS_NODE.
  const plain = windowsLauncher("C:\\n\\node.exe", "C:\\r\\v.mjs");
  assert.ok(!plain.includes("ELECTRON_RUN_AS_NODE"));
  assert.ok(plain.includes('"C:\\n\\node.exe" "C:\\r\\v.mjs" %*'));
});

test(
  "launcherStatus tells this install's launcher from another copy's and a foreign file",
  { skip: process.platform === "win32" },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "vs-launcher-"));
    try {
      const context = {
        platform: "linux" as NodeJS.Platform,
        home,
        env: {},
        node: "/usr/bin/node",
        entry: "/vs/scripts/versionstead.mjs",
        out: () => {},
      };
      assert.equal(await launcherStatus(context), "absent");
      await installCommand(context);
      assert.equal(await launcherStatus(context), "this");
      assert.equal(await launcherStatus({ ...context, entry: "/other/versionstead.mjs" }), "other");
      await writeFile(join(home, ".local", "bin", "versionstead"), "#!/bin/sh\necho other\n");
      assert.equal(await launcherStatus(context), "foreign");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

const install = "C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead";
const installed = {
  node: `${install}\\Versionstead.exe`,
  entry: `${install}\\resources\\app\\scripts\\versionstead.mjs`,
};

test("an installed app's launcher names its exe and script from its own folder, in ASCII", () => {
  for (const folder of [`${install}\\bin`, `${install.toLowerCase()}\\BIN\\`]) {
    const text = windowsLauncher(installed.node, installed.entry, true, folder);
    assert.ok(
      text.includes(
        '"%~dp0..\\Versionstead.exe" "%~dp0..\\resources\\app\\scripts\\versionstead.mjs" %*',
      ),
      folder,
    );
    // Relative ASCII %~dp0 paths need no codepage switch.
    assert.ok(!text.includes("chcp"), folder);
  }
  // Absolute non-ASCII paths switch temporarily to UTF-8 (65001) via System32\chcp.com and never call bare chcp.
  for (const text of [
    windowsLauncher(installed.node, installed.entry, true, "C:\\Users\\o\\bin"),
    windowsLauncher(installed.node, installed.entry, true),
    windowsLauncher("C:\\José\\node.exe", "C:\\José\\v.mjs", false, `${install}\\bin`),
  ]) {
    assert.ok(text.includes('"%SystemRoot%\\System32\\chcp.com" 65001 >nul\r\n'));
    assert.ok(text.includes('"%SystemRoot%\\System32\\chcp.com" %vs_codepage% >nul\r\n'));
    assert.ok(text.includes("('\"%SystemRoot%\\System32\\chcp.com\"')"));
    // Never invoke bare `chcp` (which cmd.exe would search for in the current directory first).
    assert.doesNotMatch(text, /(?:^|['\s])chcp(?:\.com)?\b/m);
    assert.ok(text.includes('set "vs_exit=%ERRORLEVEL%"\r\n'));
    assert.ok(text.includes("exit /b %vs_exit%\r\n"));
  }
});

test("launcherStatus recognizes a Windows launcher whose path contains a percent sign", async () => {
  const home = await mkdtemp(join(tmpdir(), "vs-launcher-pct-"));
  const cwd = process.cwd();
  process.chdir(home);
  try {
    let stored = "";
    const context = {
      platform: "win32" as NodeJS.Platform,
      home,
      env: { LOCALAPPDATA: join(home, "Local") },
      node: "C:\\100%\\node.exe",
      entry: "D:\\50%\\versionstead\\scripts\\versionstead.mjs",
      out: () => {},
      userPath: {
        read: async () => stored,
        write: async (value: string) => {
          stored = value;
        },
      },
    };
    await installCommand(context);
    assert.equal(await launcherStatus(context), "this");
    assert.equal(
      await launcherStatus({
        ...context,
        entry: "D:\\60%\\versionstead\\scripts\\versionstead.mjs",
      }),
      "other",
    );
  } finally {
    process.chdir(cwd);
    await rm(home, { recursive: true, force: true });
  }
});

test("the installed app's relative launcher is this install's; a checkout's is another copy's", async () => {
  const home = await mkdtemp(join(tmpdir(), "vs-launcher-"));
  // win32 paths on Linux are relative file names; run inside the temp home so nothing lands elsewhere.
  // On Windows they are real, so they name a folder in the temp home.
  const local = win32.join(
    process.platform === "win32" ? home : "C:\\Users",
    "José Smith\\AppData\\Local",
  );
  const folder = win32.join(local, "Programs\\Versionstead");
  const paths = {
    node: `${folder}\\Versionstead.exe`,
    entry: `${folder}\\resources\\app\\scripts\\versionstead.mjs`,
  };
  const cwd = process.cwd();
  process.chdir(home);
  try {
    let stored = "";
    const base = {
      platform: "win32" as NodeJS.Platform,
      home,
      env: { LOCALAPPDATA: local },
      out: () => {},
      userPath: {
        read: async () => stored,
        write: async (/** @type {string} */ value) => {
          stored = value;
        },
      },
    };
    const app = { ...base, ...paths, electron: true };
    const checkout = {
      ...base,
      node: "C:\\node\\node.exe",
      entry: "C:\\src\\versionstead\\scripts\\versionstead.mjs",
    };
    const file = `${folder}\\bin\\versionstead.cmd`;
    await installCommand(app);
    assert.equal(
      await readFile(file, "utf8"),
      windowsLauncher(paths.node, paths.entry, true, `${folder}\\bin`),
    );
    assert.equal(await launcherStatus(app), "this");
    assert.equal(await launcherStatus(checkout), "other");
    await installCommand(checkout);
    assert.equal(await launcherStatus(checkout), "this");
    assert.equal(await launcherStatus(app), "other");

    // An upgrade puts a checkout's launcher back as it was, never over a file, and leaves PATH alone.
    const text = await readLauncher(app);
    const path = stored;
    await rm(file);
    await restoreLauncher(app, text);
    assert.equal(await readFile(file, "utf8"), text);
    await restoreLauncher(app, "@echo off\r\nrem versionstead launcher\r\n");
    assert.equal(await readFile(file, "utf8"), text);
    assert.equal(stored, path);
  } finally {
    process.chdir(cwd);
    await rm(home, { recursive: true, force: true });
  }
});
