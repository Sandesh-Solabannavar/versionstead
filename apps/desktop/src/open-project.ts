import { spawn } from "node:child_process";
import { extname, win32 } from "node:path";
import type { Project } from "@versionstead/contracts/monitoring";
import type { OpenProjectTarget } from "@versionstead/contracts/project-settings";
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
 * it: cmd.exe would read a `&` or `%` in a folder's name as its own syntax.
 */
export async function terminalCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  directories: readonly string[] = toolDirectories(env, platform),
): Promise<Command | null> {
  if (platform === "darwin") return { file: "/usr/bin/open", args: ["-a", "Terminal", "."] };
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
  for (const [name, args] of linuxTerminals(await loginShell(env))) {
    const file = await toolExecutable(name, directories);
    if (file) return { file, args };
  }
  return null;
}

/** Opens a terminal window in the folder and types nothing into it. The window outlives this app. */
export async function openTerminal(cwd: string, command?: Command | null): Promise<void> {
  const terminal = command === undefined ? await terminalCommand() : command;
  if (!terminal) throw new Error("No terminal was found.");
  await launch(cwd, terminal);
}

/** Starts a program of its own in the folder; it outlives this app. */
export async function launch(cwd: string, { file, args }: Command): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      detached: true,
      shell: false,
      stdio: "ignore",
      env: actionEnvironment(),
    });
    // Some programs stay until their window closes and others hand over at once, so only an early
    // failure can be told apart.
    const timer = setTimeout(resolve, 1_000);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error("The program did not start."));
    });
    child.unref();
  });
}

type Shell = {
  openPath: (path: string) => Promise<string>;
  showItemInFolder: (path: string) => void;
};

/** Opens a selected project's folder, or a terminal in it. */
export async function openProject(
  project: Project,
  target: OpenProjectTarget,
  shell: Shell,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  try {
    const path = await projectDirectory(project);
    if (target === "terminal") await openTerminal(path);
    // macOS runs a folder whose name ends in .app, and other bundles by theirs, instead of showing it.
    else if (platform === "darwin" && extname(path)) shell.showItemInFolder(path);
    else if (await shell.openPath(path)) throw new Error("It was refused.");
  } catch {
    // Electron logs what a handler throws, and these reasons can name the path.
    throw new Error(`The project's ${target} could not be opened.`);
  }
}
