import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { runPowerShell, type PowerShellRunner } from "../runtime.ts";
import { HostError } from "./background-host.ts";

export const LAUNCHER_MARK = "versionstead launcher";

export type UserPath = { read(): Promise<string>; write(value: string): Promise<void> };
export type LauncherContext = {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  node: string;
  entry: string;
  /** `node` is the Electron exe, which runs scripts only with ELECTRON_RUN_AS_NODE set. */
  electron?: boolean;
  out(line: string): void;
  userPath?: UserPath;
};

// eslint-disable-next-line no-control-regex
const control = /[\u0000-\u001f\u007f]/;

/** The sh launcher: this checkout's script under the Node that ran the install. */
export function posixLauncher(node: string, entry: string): string {
  if ([node, entry].some((v) => v.includes("'") || control.test(v)))
    throw new HostError("The launcher cannot hold a quote or control character in a path.");
  return `#!/bin/sh\n# ${LAUNCHER_MARK}\nexec '${node}' '${entry}' "$@"\n`;
}

const ascii = /^[\x20-\x7e]*$/;
const key = (entry: string) => entry.replace(/[\\/]+$/, "").toLowerCase();

/** The exe and script as `%~dp0..\<tail>` when the launcher folder sits in the exe's folder and holds both. */
function besideInstall(
  node: string,
  entry: string,
  folder: string | undefined,
): [string, string] | null {
  const install = win32.dirname(node);
  if (folder === undefined || key(win32.dirname(folder)) !== key(install)) return null;
  const [exe, script] = [node, entry].map((path) => win32.relative(install, path));
  const inside = (tail?: string): tail is string =>
    !!tail && !tail.startsWith("..") && !win32.isAbsolute(tail);
  return inside(exe) && inside(script) ? [`%~dp0..\\${exe}`, `%~dp0..\\${script}`] : null;
}

/** The cmd launcher; `%` would expand in cmd and `"` would end the quoted path. */
export function windowsLauncher(
  node: string,
  entry: string,
  electron = false,
  folder?: string,
): string {
  if ([node, entry].some((v) => /["%]/.test(v) || control.test(v)))
    throw new HostError(
      "The launcher cannot hold a quote, percent or control character in a path.",
    );
  if (!electron) return `@echo off\r\nrem ${LAUNCHER_MARK}\r\n"${node}" "${entry}" %*\r\n`;
  // cmd reads a batch file in the OEM code page, so the installed app's launcher names its exe and
  // script from its own location; any other Electron launcher must hold ASCII paths only.
  const paths = besideInstall(node, entry, folder) ?? [node, entry];
  if (!paths.every((path) => ascii.test(path)))
    throw new HostError(
      "The launcher cannot run Versionstead from a folder with non-ASCII letters.",
    );
  // setlocal keeps the variable out of the caller's shell.
  return `@echo off\r\nsetlocal\r\nrem ${LAUNCHER_MARK}\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${paths[0]}" "${paths[1]}" %*\r\n`;
}

/** Windows: under the local app data; elsewhere `~/.local/bin`, or `~/bin` when only that exists. */
export function launcherFolder(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string {
  if (platform === "win32")
    return win32.join(
      env.LOCALAPPDATA || win32.join(home, "AppData", "Local"),
      "Programs",
      "Versionstead",
      "bin",
    );
  const local = posix.join(home, ".local", "bin");
  const bin = posix.join(home, "bin");
  return !exists(local) && exists(bin) ? bin : local;
}

function checkFolder(folder: string): void {
  if (folder.includes(";")) throw new HostError("The launcher folder cannot contain a semicolon.");
}

export function withPathEntry(value: string, folder: string): string {
  checkFolder(folder);
  if (value.split(";").some((entry) => key(entry) === key(folder))) return value;
  // A trailing ";" stays last, so uninstall gives back exactly the value install found.
  return !value ? folder : value.endsWith(";") ? `${value}${folder};` : `${value};${folder}`;
}

export function withoutPathEntry(value: string, folder: string): string {
  checkFolder(folder);
  return value
    .split(";")
    .filter((entry) => key(entry) !== key(folder))
    .join(";");
}

// The value travels on stdin, never in the script. A failed read must exit non-zero so PATH is never
// replaced from an empty read.
const READ_SCRIPT = `
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
$value = if ($key) { $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$value)))
`;
const WRITE_SCRIPT = `
$ErrorActionPreference = 'Stop'
$value = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$kind = [Microsoft.Win32.RegistryValueKind]::String
if (($value.Contains('%')) -or (($key.GetValueNames() -contains 'Path') -and ($key.GetValueKind('Path') -eq 'ExpandString'))) {
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
}
$key.SetValue('Path', $value, $kind)
Add-Type -Namespace Versionstead -Name Env -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);'
$result = [System.UIntPtr]::Zero
[void][Versionstead.Env]::SendMessageTimeout([System.IntPtr]0xffff, 0x1A, [System.UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
`;

// The value crosses stdin as base64: PowerShell 5.1 would decode raw UTF-8 with the OEM code page.
export const registryUserPath = (run: PowerShellRunner = runPowerShell): UserPath => ({
  async read() {
    const { code, stdout } = await run(READ_SCRIPT, "");
    // Buffer.from skips characters that are not base64, so garbled output would decode to a wrong PATH.
    if (code !== 0 || !/^[A-Za-z0-9+/=\s]*$/.test(stdout))
      throw new HostError("Windows would not let versionstead read the user PATH.");
    return Buffer.from(stdout.trim(), "base64").toString("utf8");
  },
  async write(value) {
    const { code } = await run(WRITE_SCRIPT, Buffer.from(value, "utf8").toString("base64"));
    if (code !== 0) throw new HostError("Windows would not let versionstead update the user PATH.");
  },
});

async function ownership(file: string): Promise<"absent" | "ours" | "foreign"> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return text === null ? "absent" : text.includes(LAUNCHER_MARK) ? "ours" : "foreign";
}

function where(context: LauncherContext) {
  const windows = context.platform === "win32";
  const folder = launcherFolder(context.platform, context.home, context.env, existsSync);
  const file = (windows ? win32 : posix).join(
    folder,
    windows ? "versionstead.cmd" : "versionstead",
  );
  return { windows, folder, file };
}

export type LauncherStatus = "absent" | "this" | "other" | "foreign";

/** Whether the command here is this install's (it names context.entry, or its own folder's script
 * for the installed app), another copy's, or not ours. */
export async function launcherStatus(context: LauncherContext): Promise<LauncherStatus> {
  const { windows, folder, file } = where(context);
  const owner = await ownership(file);
  if (owner !== "ours") return owner;
  const text = await readFile(file, "utf8");
  if (!windows) return text.includes(context.entry) ? "this" : "other";
  const relative = context.electron ? besideInstall(context.node, context.entry, folder) : null;
  const names = [context.entry, ...(relative ? [relative[1]] : [])];
  return names.some((name) => text.toLowerCase().includes(`"${name.toLowerCase()}"`))
    ? "this"
    : "other";
}

/** The launcher file's text. */
export const readLauncher = (context: LauncherContext): Promise<string> =>
  readFile(where(context).file, "utf8");

/** Writes back a launcher's text only when no file is there; PATH is left as it is. */
export async function restoreLauncher(context: LauncherContext, text: string): Promise<void> {
  const { folder, file } = where(context);
  await mkdir(folder, { recursive: true });
  await writeFile(file, text, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
}

const foreignLine = (folder: string) =>
  `Another versionstead command is already at ${folder}; it was left unchanged.`;

export async function installCommand(context: LauncherContext): Promise<void> {
  const { windows, folder, file } = where(context);
  if ((await ownership(file)) === "foreign") return context.out(foreignLine(folder));
  await mkdir(folder, { recursive: true });
  if (windows) {
    await writeFile(file, windowsLauncher(context.node, context.entry, context.electron, folder));
    const userPath = context.userPath ?? registryUserPath();
    const current = await userPath.read();
    const next = withPathEntry(current, folder);
    if (next !== current) await userPath.write(next);
  } else {
    await writeFile(file, posixLauncher(context.node, context.entry));
    await chmod(file, 0o755);
  }
  context.out(`versionstead is installed at ${folder}.`);
  if (windows) context.out("Open a new terminal to use versionstead.");
  else if (!(context.env.PATH ?? "").split(":").includes(folder))
    context.out(`Add it to your PATH: export PATH="${folder}:$PATH"`);
}

/** Removes only what install added: a launcher carrying the mark, and (Windows) its PATH entry. */
export async function uninstallCommand(context: LauncherContext): Promise<void> {
  const { windows, folder, file } = where(context);
  if ((await ownership(file)) === "foreign") return context.out(foreignLine(folder));
  await rm(file, { force: true });
  if (windows) {
    const userPath = context.userPath ?? registryUserPath();
    const current = await userPath.read();
    const next = withoutPathEntry(current, folder);
    if (next !== current) await userPath.write(next);
  }
  context.out("versionstead command removed.");
}
