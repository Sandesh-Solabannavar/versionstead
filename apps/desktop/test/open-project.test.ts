import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { Project } from "@versionstead/contracts/monitoring";
import { decodeOpenProjectRequest } from "@versionstead/contracts/project-settings";
import { editorCommand, openProject, openTerminal, terminalCommand } from "../dist/open-project.js";
import { loginShell, projectDirectory } from "../dist/project-actions.js";

// A name that a shell would split, expand or run.
const awkward = "my app & echo $HOME %PATH%";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "versionstead-open-project-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));
  const folder = join(root, awkward);
  await mkdir(folder);
  return { root, folder };
}
async function written(file: string) {
  for (const end = performance.now() + 30_000; performance.now() < end; await delay(50)) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text.endsWith("\n")) return text.trim();
  }
  throw new Error("The terminal wrote nothing.");
}

test("only a folder on this PC that is still where it was selected can be opened", async (t) => {
  const { root, folder } = await fixture(t);
  const directory = (path: string, more: Partial<Project> = {}) =>
    projectDirectory({ path, ...more } as Project);
  assert.equal(await directory(folder), folder);
  await writeFile(join(root, "file"), "");
  for (const path of ["relative", "//server/share", "\\\\server\\share", join(root, "gone")])
    await assert.rejects(directory(path), path);
  await assert.rejects(directory(join(root, "file")), "a file is not a folder");
  await assert.rejects(directory(folder, { repository: {} as Project["repository"] }));
});

test("each system's terminal is a fixed absolute program, and the folder is never an argument", async (t) => {
  const { root } = await fixture(t);
  assert.deepEqual(await terminalCommand("darwin", {}), {
    file: "/usr/bin/open",
    args: ["-a", "Terminal", "."],
  });
  if (process.platform === "win32") {
    const { file, args } = (await terminalCommand("win32"))!;
    assert.match(file, /^[A-Z]:\\.*\\System32\\cmd\.exe$/i);
    // `start` looks in the project's folder first for a bare name, so PowerShell has its full path.
    assert.match(args.join(" "), /^\/d \/c start {2}[A-Z]:\\.*\\powershell\.exe -NoLogo$/i);
    return;
  }
  assert.equal(await terminalCommand("win32", { SystemRoot: "relative" }), null);
  const xterm = join(root, "xterm");
  await writeFile(xterm, "#!/bin/sh\n");
  assert.equal(await terminalCommand("linux", { PATH: root }, [root]), null, "not executable");
  await chmod(xterm, 0o755);
  assert.deepEqual(await terminalCommand("linux", {}, [root]), { file: xterm, args: [] });
  // Given a program to run, a terminal that is already open cannot answer from a folder of its own.
  const shell = await loginShell({});
  const ghostty = join(root, "ghostty");
  await writeFile(ghostty, "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual(await terminalCommand("linux", {}, [root]), {
    file: ghostty,
    args: ["-e", shell],
  });
  // The owner's own choice of terminal comes before any we know by name.
  const preferred = join(root, "xdg-terminal-exec");
  await writeFile(preferred, "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual(await terminalCommand("linux", {}, [root]), {
    file: preferred,
    args: [shell],
  });
});

test("a folder is shown and never launched, and a failure names no path", async (t) => {
  const { root, folder } = await fixture(t);
  const bundle = join(root, "checkout.app");
  await mkdir(bundle);
  const calls: string[][] = [];
  let failure = "";
  const shell = {
    openPath: async (path: string) => (calls.push(["open", path]), failure),
    showItemInFolder: (path: string) => void calls.push(["show", path]),
  };
  const open = (path: string, platform: NodeJS.Platform) =>
    openProject({ path } as Project, "folder", shell, platform);
  await open(folder, "darwin");
  // macOS runs a folder with this name as an app.
  await open(bundle, "darwin");
  await open(bundle, "linux");
  assert.deepEqual(calls, [
    ["open", folder],
    ["show", bundle],
    ["open", bundle],
  ]);
  const unnamed = (error: Error) => !`${error.stack} ${String(error.cause)}`.includes(root);
  await assert.rejects(open(join(root, "gone"), "linux"), unnamed);
  failure = `No application for ${folder}`;
  await assert.rejects(open(folder, "linux"), unnamed);
});

test("a terminal starts in the project's folder, and one that does not start is reported", async (t) => {
  const { root, folder } = await fixture(t);
  const file = join(root, "where.txt");
  if (process.platform === "win32") {
    // The real one: a window of its own whose keyboard input is not redirected, then closed again.
    const command = (await terminalCommand("win32"))!;
    const script = `[IO.File]::WriteAllText('${file}', "$([Console]::IsInputRedirected) $((Get-Location).Path)\n")`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    await openTerminal(folder, {
      ...command,
      args: [...command.args, "-NoProfile", "-EncodedCommand", encoded],
    });
    assert.equal(await written(file), `False ${folder}`);
    return;
  }
  const terminal = join(root, "terminal");
  await writeFile(terminal, `#!/bin/sh\npwd > '${file}'\nsleep 3\n`, { mode: 0o755 });
  await openTerminal(folder, { file: terminal, args: [] });
  assert.equal(await written(file), folder);
  await assert.rejects(openTerminal(folder, { file: "/bin/sh", args: ["-c", "exit 1"] }));
  await assert.rejects(openTerminal(folder, { file: join(root, "none"), args: [] }));
  await assert.rejects(openTerminal(folder, null));
});

test("the owner's chosen terminal is used, and one that is unknown or not installed opens nothing", async (t) => {
  const { root } = await fixture(t);
  for (const name of ["xdg-terminal-exec", "xterm", "rm"])
    await writeFile(join(root, name), "#!/bin/sh\n", { mode: 0o755 });
  const linux = (chosen?: string) => terminalCommand("linux", {}, [root], chosen);
  assert.deepEqual(await linux("xterm"), { file: join(root, "xterm"), args: [] });
  assert.equal(await linux("kitty"), null, "not installed: never another one in its place");
  assert.equal(await linux("rm"), null, "only a terminal known by name");
  assert.equal(await linux("xdg-terminal-exec"), null, "the desktop's own choice is Automatic");
  assert.deepEqual(await terminalCommand("darwin", {}, [], "iTerm"), {
    file: "/usr/bin/open",
    args: ["-a", "iTerm", "."],
  });
  assert.equal(await terminalCommand("darwin", {}, [], "Calculator"), null);
});

test("an editor is a known program found on this PC, given only the folder it starts in", async (t) => {
  const { root } = await fixture(t);
  const find = (chosen?: string, platform: NodeJS.Platform = "linux") =>
    editorCommand(chosen, platform, {}, [root]);
  assert.equal(await find(), null, "none installed");
  // Zed's package names its program zeditor on some systems.
  for (const name of ["zeditor", "rm"])
    await writeFile(join(root, name), "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual(await find(), { file: join(root, "zeditor"), args: ["."] });
  assert.deepEqual(await find("zed"), { file: join(root, "zeditor"), args: ["."] });
  assert.equal(await find("code"), null, "the chosen one is not installed");
  assert.equal(await find("rm"), null, "only an editor known by name");
  await writeFile(join(root, "code"), "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual(await find(), { file: join(root, "code"), args: ["."] }, "VS Code first");
  assert.deepEqual(await find(undefined, "darwin"), { file: join(root, "code"), args: ["."] });
  assert.equal(await find(undefined, "win32"), null, "not offered on Windows yet");
});

test(
  "Open in editor starts the chosen editor in the project's folder",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, folder } = await fixture(t);
    const file = join(root, "where.txt");
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "codium"), `#!/bin/sh\necho "$PWD $*" > '${file}'\n`, {
      mode: 0o755,
    });
    const path = process.env.PATH;
    t.after(() => void (process.env.PATH = path));
    process.env.PATH = `${bin}:${path}`;
    const shell = { openPath: async () => "", showItemInFolder: () => {} };
    await openProject({ path: folder } as Project, "editor", shell, process.platform, "codium");
    assert.equal(await written(file), `${folder} .`);
    await assert.rejects(
      openProject({ path: folder } as Project, "editor", shell, process.platform, "rm"),
      /The project's editor could not be opened\./,
    );
  },
);

test("an open request names an editor or terminal only by a short plain name", () => {
  const request = { projectId: "p", target: "editor" };
  assert.deepEqual(decodeOpenProjectRequest(request), request);
  assert.deepEqual(decodeOpenProjectRequest({ ...request, app: "code" }), {
    ...request,
    app: "code",
  });
  for (const app of ["", "/usr/bin/code", "a".repeat(41), "code --wait", 7])
    assert.throws(() => decodeOpenProjectRequest({ ...request, app }));
});
