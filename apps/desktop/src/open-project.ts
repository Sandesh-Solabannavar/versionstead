import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { toolDirectories, toolExecutable } from "@versionstead/server/adapters/tool-paths";
import { actionEnvironment } from "./project-actions.js";

type Command = { file: string; args: string[] };

// The first two start the terminal the owner chose for the desktop (freedesktop, then Debian).
const linuxTerminals = [
  "xdg-terminal-exec",
  "x-terminal-emulator",
  "gnome-terminal",
  "konsole",
  "xfce4-terminal",
  "foot",
  "alacritty",
  "kitty",
  "ghostty",
  "xterm",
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
  for (const name of linuxTerminals) {
    const file = await toolExecutable(name, directories);
    if (file) return { file, args: [] };
  }
  return null;
}

/** Opens a terminal window in the folder and types nothing into it. The window outlives this app. */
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
