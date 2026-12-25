import { spawn } from "node:child_process";
import { extname, win32 } from "node:path";
import type { Project } from "@versionstead/contracts/monitoring";
import {
  projectEditors,
  projectTerminals,
  type OpenProjectTarget,
} from "@versionstead/contracts/project-settings";
import { toolDirectories, toolExecutable } from "@versionstead/server/adapters/tool-paths";
import { actionEnvironment, loginShell, projectDirectory } from "./project-actions.js";

type Command = { file: string; args: string[] };

/**
 * The first two start the terminal the owner chose for the desktop (freedesktop, then Debian). Where
 * that can be Ghostty it is given a shell to run: without one, a Ghostty that is already open answers
 * with a window in the folder of its last one.
 */
const linuxTerminals = (shell: string): readonly [string, string[]][] => [
  ["xdg-terminal-exec", [shell]],
  ["x-terminal-emulator", ["-e", shell]],
  ["gnome-terminal", []],
  ["konsole", []],
  ["xfce4-terminal", []],
  ["foot", []],
  ["alacritty", []],
  ["kitty", []],
  ["ghostty", ["-e", shell]],
  ["xterm", []],
];

/**
 * What opens a terminal window in its working directory, or null without one. No project text is in
 * it: cmd.exe would read a `&` or `%` in a folder's name as its own syntax. `chosen` is the owner's
 * pick from projectTerminals; one that is not listed or not installed opens nothing, never another.
 */
// shortcut: Windows always opens Windows PowerShell, offer Windows Terminal when it can be tried there.
export async function terminalCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  directories: readonly string[] = toolDirectories(env, platform),
  chosen?: string,
): Promise<Command | null> {
  if (platform === "darwin")
    return chosen && !Object.hasOwn(projectTerminals.darwin, chosen)
      ? null
      : { file: "/usr/bin/open", args: ["-a", chosen ?? "Terminal", "."] };
  if (platform === "win32") {
    if (!env.SystemRoot || !win32.isAbsolute(env.SystemRoot)) return null;
    const system = win32.join(env.SystemRoot, "System32");
    const powershell = win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
    // `start` gives it a window of its own; the empty argument is that window's title.
    return {
      file: win32.join(system, "cmd.exe"),
      args: ["/d", "/c", "start", "", powershell, "-NoLogo"],
    };
  }
  if (chosen && !Object.hasOwn(projectTerminals.linux, chosen)) return null;
  for (const [name, args] of linuxTerminals(await loginShell(env))) {
    if (chosen && name !== chosen) continue;
    const file = await toolExecutable(name, directories);
    if (file) return { file, args };
  }
  return null;
}

// Zed's package installs its program as zeditor on some Linux systems.
const editorPrograms: Readonly<Record<string, readonly string[]>> = { zed: ["zed", "zeditor"] };

/**
 * What opens an editor on its working directory, or null without one: the owner's pick from
 * projectEditors, else the first of them found. The folder is only ever ".", never its name.
 */
// shortcut: needs the editor's command on PATH or in a tool directory, and Windows has no entry
// (its editors install .cmd wrappers that need cmd.exe); add both when they can be tried there.
export async function editorCommand(
  chosen?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  directories: readonly string[] = toolDirectories(env, platform),
): Promise<Command | null> {
  if (platform === "win32" || (chosen && !Object.hasOwn(projectEditors, chosen))) return null;
  for (const editor of chosen ? [chosen] : Object.keys(projectEditors))
    for (const name of editorPrograms[editor] ?? [editor]) {
      const file = await toolExecutable(name, directories);
      if (file) return { file, args: ["."] };
    }
  return null;
}

/**
 * Opens a terminal window in the folder and types nothing into it; an editor starts the same way.
 * The window outlives this app.
 */
export async function openTerminal(cwd: string, command?: Command | null): Promise<void> {
  const terminal = command === undefined ? await terminalCommand() : command;
  if (!terminal) throw new Error("No terminal was found.");
  const { file, args } = terminal;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      detached: true,
      shell: false,
      stdio: "ignore",
      env: actionEnvironment(),
    });
    // Some terminals stay until their window closes and others hand over at once, so only an early
    // failure can be told apart.
    const timer = setTimeout(resolve, 1_000);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error("The terminal did not start."));
    });
    child.unref();
  });
}

type Shell = {
  openPath: (path: string) => Promise<string>;
  showItemInFolder: (path: string) => void;
};

/** Opens a selected project's folder, or a terminal or an editor in it (`chosen`: which one). */
export async function openProject(
  project: Project,
  target: OpenProjectTarget,
  shell: Shell,
  platform: NodeJS.Platform = process.platform,
  chosen?: string,
): Promise<void> {
  try {
    const path = await projectDirectory(project);
    if (target === "terminal")
      await openTerminal(path, await terminalCommand(platform, process.env, undefined, chosen));
    else if (target === "editor") await openTerminal(path, await editorCommand(chosen, platform));
    // macOS runs a folder whose name ends in .app, and other bundles by theirs, instead of showing it.
    else if (platform === "darwin" && extname(path)) shell.showItemInFolder(path);
    else if (await shell.openPath(path)) throw new Error("It was refused.");
  } catch {
    // Electron logs what a handler throws, and these reasons can name the path.
    throw new Error(`The project's ${target} could not be opened.`);
  }
}
