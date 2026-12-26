import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodeMonitoringProgress } from "@versionstead/contracts/monitoring";
import {
  languageGuard,
  readRuntime,
  runPowerShell,
  windowsPolicyBlocked,
  type PowerShellRunner,
} from "../runtime.ts";
import { APPIMAGE_LOADER, appImageScript } from "../appimage.ts";
import { bootTime, clearStop, recordStop } from "../stop-marker.ts";
import { discoverGlobalToolSources } from "./inventory.ts";

export const COORDINATOR_LABEL = "dev.versionstead.coordinator";
export const SYSTEMD_UNIT = "versionstead.service";
export const hostActions = ["install", "start", "stop", "restart", "status", "uninstall"] as const;
export type HostAction = (typeof hostActions)[number];
const LAUNCHCTL = "/bin/launchctl";

/** A message for the owner's terminal; anything else is reported generically. */
export class HostError extends Error {}
/** No service manager answers here (no systemd, or no user manager in this session), so no host can be installed. */
export class ServiceUnavailable extends HostError {}

export type CommandResult = { code: number; stdout: string; stderr: string };
export type CommandRunner = (file: string, args: string[]) => Promise<CommandResult>;

/**
 * Synthesizes `XDG_RUNTIME_DIR=/run/user/<uid>` for non-root Linux SSH sessions where PAM/SSH
 * omitted the variable even though the user's systemd runtime directory exists.
 */
export function resolveXdgRuntimeDir(
  env: NodeJS.ProcessEnv = process.env,
  uid = process.getuid?.() ?? -1,
  platform: NodeJS.Platform = process.platform,
  pathExists: (path: string) => boolean = existsSync,
): string | undefined {
  if (platform !== "linux" || env.XDG_RUNTIME_DIR || uid <= 0) return env.XDG_RUNTIME_DIR;
  const candidate = `/run/user/${uid}`;
  return pathExists(candidate) ? candidate : undefined;
}

/** Argument array, 30 s deadline, 256 KiB output; a non-zero exit is a result, not an error. */
export const runCommand: CommandRunner = (file, args) =>
  new Promise((resolve, reject) => {
    const xdgRuntimeDir = resolveXdgRuntimeDir();
    const env =
      xdgRuntimeDir && !process.env.XDG_RUNTIME_DIR
        ? { ...process.env, XDG_RUNTIME_DIR: xdgRuntimeDir }
        : process.env;
    execFile(
      file,
      args,
      { timeout: 30_000, maxBuffer: 256 * 1024, encoding: "utf8", windowsHide: true, env },
      (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (error && typeof code !== "number") reject(new HostError(`${file} did not finish.`));
        else resolve({ code: typeof code === "number" ? code : 0, stdout, stderr });
      },
    );
  });

/** `node` is the Electron exe when `electron` is set, which runs scripts only with ELECTRON_RUN_AS_NODE
 * (on Windows through the trampoline), or the AppImage file when `appImage` is set too. */
export type HostPaths = {
  node: string;
  workspace: string;
  dataDir: string;
  electron?: boolean;
  appImage?: boolean;
};

/** The committed trampoline (under `scripts`) that sets ELECTRON_RUN_AS_NODE for one command. */
export const RUN_AS_NODE = "run-as-node.cmd";

/** The coordinator command both service managers run: the boot-task host with a pinned data directory. */
export function coordinatorArguments(paths: HostPaths, path: typeof posix | typeof win32 = posix) {
  return [
    paths.node,
    ...(paths.appImage
      ? appImageScript("apps/server/dist/bin.js")
      : [path.join(paths.workspace, "apps", "server", "dist", "bin.js")]),
    "--data-dir",
    paths.dataDir,
    "--port",
    "0",
    "--mode",
    "background",
    "--host",
    "boot-task",
    // Without it the coordinator serves the web app beside its own script, which an AppImage needs.
    ...(paths.appImage ? [] : ["--web-root", path.join(paths.workspace, "apps", "web", "dist")]),
  ];
}

/** True for C0 control characters and DEL, which no value in a service definition may hold. */
export const hasControlCharacter = (value: string) =>
  [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);

const xml = (value: string) => {
  if (hasControlCharacter(value))
    throw new HostError("LaunchAgent values cannot contain control characters.");
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
};

/** A launchd property list (launchd.plist(5)): RunAtLoad, optional restart-on-failure, optional Aqua-only. */
export function launchAgentPlist(agent: {
  label: string;
  programArguments: readonly string[];
  workingDirectory?: string;
  keepAliveOnFailure?: boolean;
  aquaOnly?: boolean;
}) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t<string>${xml(agent.label)}</string>`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    ...agent.programArguments.map((argument) => `\t\t<string>${xml(argument)}</string>`),
    "\t</array>",
    ...(agent.workingDirectory
      ? ["\t<key>WorkingDirectory</key>", `\t<string>${xml(agent.workingDirectory)}</string>`]
      : []),
    "\t<key>RunAtLoad</key>",
    "\t<true/>",
    // A clean exit (Stop monitoring) stays stopped; a crash restarts.
    ...(agent.keepAliveOnFailure
      ? [
          "\t<key>KeepAlive</key>",
          "\t<dict>",
          "\t\t<key>SuccessfulExit</key>",
          "\t\t<false/>",
          "\t</dict>",
        ]
      : []),
    ...(agent.aquaOnly ? ["\t<key>LimitLoadToSessionType</key>", "\t<string>Aqua</string>"] : []),
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function absolute(paths: HostPaths) {
  for (const value of [paths.node, paths.workspace, paths.dataDir])
    if (!posix.isAbsolute(value)) throw new HostError("Background host paths must be absolute.");
  return paths;
}

export const coordinatorAgent = (paths: HostPaths) =>
  launchAgentPlist({
    label: COORDINATOR_LABEL,
    programArguments: coordinatorArguments(absolute(paths)),
    workingDirectory: paths.workspace,
    keepAliveOnFailure: true,
  });

/** The data directory a LaunchAgent from coordinatorAgent pins, undoing exactly the entities xml() wrote. */
export function agentDataDir(plist: string) {
  const written = /<string>--data-dir<\/string>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
  // &amp; last, so text that merely looks like an entity comes back as it was.
  return written === undefined
    ? null
    : written.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

export const WINDOWS_TASK_PREFIX = "Versionstead coordinator";
export const OLD_WINDOWS_TASK_PREFIX = "Versionstead Monitoring (";

// The path arrives on stdin as base64, never inside the script.
const ACL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
[Console]::Out.Write((Get-Acl -LiteralPath $path).Sddl)
`;

// schtasks /Query /XML writes in the console code page, which garbles a non-ASCII data directory;
// PowerShell hands the export back as base64 UTF-8. The task name arrives on stdin the same way.
const EXPORT_SCRIPT = `${languageGuard}
$ErrorActionPreference = 'Stop'
$name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$xml = Export-ScheduledTask -TaskPath '\\' -TaskName $name
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($xml)))
`;

/** The registered XML of a task that exists, read without the console code page. */
export async function exportTaskXml(name: string, powershell: PowerShellRunner = runPowerShell) {
  const result = await powershell(EXPORT_SCRIPT, Buffer.from(name, "utf8").toString("base64"));
  if (result.stdout.includes("versionstead-constrained-language"))
    throw new HostError(windowsPolicyBlocked);
  const encoded = result.stdout.trim();
  if (result.code !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))
    throw new HostError("Windows would not let versionstead read its sign-in task.");
  return Buffer.from(encoded, "base64").toString("utf8");
}

/**
 * True when an SDDL string grants LocalService (alias LS, S-1-5-19) access explicitly, as the old
 * boot-task installer always did on the data directory; inherited entries (flag ID) do not count.
 */
const grantsLocalService = (sddl: string) =>
  [...sddl.matchAll(/\(A;([A-Z]*);[^;()]*;[^;()]*;[^;()]*;(?:LS|S-1-5-19)\)/g)].some(
    (ace) => !(ace[1]?.match(/../g) ?? ([] as string[])).includes("ID"),
  );

/** The per-user Task Scheduler name; Task Scheduler cannot name a task with these characters. */
export function windowsTaskName(domain: string, user: string) {
  const name = `${domain}-${user}`;
  if (/[\\/:*?"<>|]/.test(name) || hasControlCharacter(name))
    throw new HostError("The Windows account name cannot be used in a task name.");
  return `${WINDOWS_TASK_PREFIX} (${name})`;
}

/** Task Scheduler runs headless as the user, and starts again within a minute of any exit. */
export function windowsTask(
  paths: HostPaths,
  options: { userId: string; conhost: string; cmd: string },
) {
  for (const value of [paths.node, paths.workspace, paths.dataDir, options.cmd])
    if (!win32.isAbsolute(value) || /["%]/.test(value) || hasControlCharacter(value))
      throw new HostError(
        "Windows paths must be absolute and contain no quotes, % or control characters. Choose another location or --data-dir.",
      );
  // A trailing backslash before the closing quote would escape it; a bare drive root has no space or
  // cmd.exe metacharacter to quote.
  const trim = (value: string) => {
    const trimmed = value.replace(/[\\/]+$/, "");
    return /^[A-Za-z]:$/.test(trimmed) || trimmed === "" ? value : trimmed;
  };
  const quoteWindowsArg = (part: string) => (/[\s&^()<>|;,=!]/.test(part) ? `"${part}"` : part);
  const coordinator = coordinatorArguments(
    { node: trim(paths.node), workspace: trim(paths.workspace), dataDir: trim(paths.dataDir) },
    win32,
  )
    .map(quoteWindowsArg)
    .join(" ");
  // Task Scheduler cannot set environment variables, so cmd runs the trampoline that sets one.
  const trampoline = win32.join(trim(paths.workspace), "scripts", RUN_AS_NODE);
  const command = paths.electron
    ? `${quoteWindowsArg(options.cmd)} /d /s /c ""${trampoline}" ${coordinator}"`
    : coordinator;
  const user = xml(options.userId);
  // conhost reports exit code 0 whatever it hosted, so restart-on-failure never fires; the
  // repeating trigger with IgnoreNew starts the task again within a minute instead.
  return [
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    "    <Description>Versionstead monitoring coordinator</Description>",
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    `      <UserId>${user}</UserId>`,
    "    </LogonTrigger>",
    "    <TimeTrigger>",
    "      <StartBoundary>2000-01-01T00:00:00</StartBoundary>",
    "      <Repetition>",
    "        <Interval>PT1M</Interval>",
    "      </Repetition>",
    "    </TimeTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${user}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>5</Priority>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${xml(options.conhost)}</Command>`,
    `      <Arguments>--headless ${xml(command)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

/** The data directory a task from windowsTask pins, undoing exactly the entities xml() wrote. */
export function taskDataDir(taskXml: string) {
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(taskXml)?.[1];
  if (args === undefined) return null;
  // &amp; last, so text that merely looks like an entity comes back as it was.
  const plain = args.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  const found = /--data-dir (?:"([^"]*)"|(\S+))/.exec(plain);
  return found ? (found[1] ?? found[2] ?? null) : null;
}

/** Whether a task from windowsTask runs this workspace's coordinator (Windows paths compare ignoring case). */
export function taskUses(taskXml: string, workspace: string) {
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(taskXml)?.[1] ?? "";
  const plain = args.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return plain
    .toLowerCase()
    .includes(win32.join(workspace, "apps", "server", "dist", "bin.js").toLowerCase());
}

/** Task Scheduler reads UTF-16LE with a byte order mark. */
export const encodeTaskXml = (taskXml: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml, "utf16le")]);

// systemd expands % specifiers and $ variables in ExecStart, treats quotes and backslashes as syntax, and
// strips trailing whitespace from assignment values such as WorkingDirectory.
function unitPath(value: string) {
  if (!posix.isAbsolute(value) || /["'\\%$]|\s$/.test(value) || hasControlCharacter(value))
    throw new HostError(
      "systemd paths must be absolute, must not end in a space, and contain no quotes, backslashes, %, $ or control characters. Move the checkout or choose another data directory with --data-dir.",
    );
  return value;
}

/** A systemd user unit (systemd.service(5)); paths are quoted and characters systemd would expand are refused. */
export function systemdUnit(paths: HostPaths) {
  for (const value of [paths.node, paths.workspace, paths.dataDir]) unitPath(value);
  const command = coordinatorArguments(paths).map((part) =>
    part.startsWith("/") || part === APPIMAGE_LOADER ? `"${part}"` : part,
  );
  return [
    "[Unit]",
    "Description=Versionstead monitoring coordinator",
    "",
    "[Service]",
    "Type=simple",
    // An AppImage's workspace is a mount that ends with this process.
    ...(paths.appImage ? [] : [`WorkingDirectory=${paths.workspace}`]),
    ...(paths.electron ? ["Environment=ELECTRON_RUN_AS_NODE=1"] : []),
    `ExecStart=${command.join(" ")}`,
    "Restart=on-failure",
    "RestartSec=10",
    // The AppImage's mount helper shares the unit: a stop that signals it too crashes the coordinator
    // mid-shutdown. The helper ends by itself once the coordinator has.
    ...(paths.appImage ? ["KillMode=process"] : []),
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** The data directory a unit from systemdUnit pins. Paths hold no quotes, so it is the plain quoted word after --data-dir. */
export const unitDataDir = (unit: string) =>
  /^ExecStart="[^"]*" (?:-e "[^"]*" -- --no-sandbox \S+|"[^"]*") --data-dir "([^"]*)" /m.exec(
    unit,
  )?.[1] ?? null;

/** The service definition: the LaunchAgents folder, or the user-unit folder of the systemd manager. */
export function hostFile(platform: NodeJS.Platform, home: string, configHome?: string) {
  if (platform === "darwin")
    return posix.join(home, "Library", "LaunchAgents", `${COORDINATOR_LABEL}.plist`);
  const config =
    configHome && posix.isAbsolute(configHome) ? configHome : posix.join(home, ".config");
  return posix.join(config, "systemd", "user", SYSTEMD_UNIT);
}

/**
 * Who answers on a data directory: the background host, another coordinator (a desktop session that
 * started first, so the host lost the lock and stayed stopped), or nobody.
 */
export type Serving = "host" | "other" | "none";

/** The running coordinator, reached through its authenticated loopback API. */
export type CoordinatorControl = {
  stop(dataDir: string): Promise<void>;
  /** Waits up to `timeoutMs` for a coordinator to answer; another coordinator is reported at once. */
  ready(dataDir: string, timeoutMs: number): Promise<Serving>;
  captureSources(dataDir: string): Promise<boolean>;
};

const authorized = (
  runtime: { origin: string; token: string },
  path: string,
  init: RequestInit = {},
) =>
  fetch(`${runtime.origin}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });

export const coordinatorControl: CoordinatorControl = {
  async stop(dataDir) {
    const runtime = await readRuntime(dataDir);
    if (!runtime) return;
    try {
      if (!(await authorized(runtime, "/api/status")).ok) return;
    } catch {
      return; // Nothing answers this descriptor, so nothing is running to stop.
    }
    const response = await authorized(runtime, "/api/shutdown", { method: "POST", body: "{}" });
    if (!response.ok) throw new HostError("The running coordinator refused to stop.");
    for (let attempt = 0; attempt < 150; attempt++) {
      await delay(200);
      if (!(await readRuntime(dataDir))) return;
    }
    throw new HostError("The running coordinator did not stop within 30 seconds.");
  },
  async ready(dataDir, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const runtime = await readRuntime(dataDir);
      if (runtime) {
        try {
          // Whichever coordinator answers owns the directory; only a boot-task host in background mode is ours.
          if ((await authorized(runtime, "/api/status")).ok)
            return runtime.host === "boot-task" && runtime.mode === "background" ? "host" : "other";
        } catch {
          // Not answering yet.
        }
      }
      if (Date.now() >= deadline) return "none";
      await delay(500);
    }
  },
  // The host runs as the owner, but in background mode it reads only saved npm/Bun locations; save the
  // owner's now, through the same validated route the desktop uses when it attaches.
  async captureSources(dataDir) {
    const runtime = await readRuntime(dataDir);
    if (!runtime) return false;
    try {
      // The coordinator rejects new sources while a PC scan runs or is queued. Wait it out, for about a
      // minute counting the requests, through the small progress read instead of the full snapshot.
      const deadline = Date.now() + 60_000;
      for (;;) {
        const { scanProgress } = decodeMonitoringProgress(
          await (await authorized(runtime, "/api/monitoring/progress")).json(),
        );
        if (
          scanProgress.active?.kind !== "pc" &&
          !scanProgress.queued.some((target) => target.kind === "pc")
        )
          break;
        if (Date.now() >= deadline) return false;
        await delay(500);
      }
      const sources = await discoverGlobalToolSources(AbortSignal.timeout(35_000));
      const response = await authorized(runtime, "/api/global-tools/sources", {
        method: "POST",
        body: JSON.stringify({ sources }),
      });
      return response.ok;
    } catch {
      return false;
    }
  },
};

/** A background service's state as values; `status` reports them beside the lines it prints. */
export type HostStatus = {
  /** Whether the unit file, LaunchAgent or sign-in task is installed. */
  installed: boolean;
  /** The service manager's own word: systemd's is-active, launchd's state, Task Scheduler's status in Windows' language. */
  manager: string;
  /** systemd only: is-enabled's word. */
  enabled?: string;
  /** Linux only: whether lingering is on. Absent when it could not be checked. */
  lingering?: boolean;
  /** Who serves the data directory. Absent when no data directory is known. */
  coordinator?: "host" | "other" | "none";
};

export type HostContext = Omit<HostPaths, "dataDir"> & {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  /** The Windows account's domain (USERDOMAIN), which names the per-user task. */
  domain?: string;
  /** The Windows folder (SystemRoot) whose System32 holds the fixed tools; default C:\Windows. */
  systemRoot?: string;
  linger: boolean;
  /**
   * What install pins. Every other action takes its data directory from the installed definition, and
   * is given this only when the owner passed --data-dir, which must then agree with the installed one.
   */
  dataDir?: string;
  run: CommandRunner;
  /** Windows PowerShell, which reads the data directory's access list and the task's XML; tests stand in for it. */
  powershell?: PowerShellRunner;
  out: (line: string) => void;
  /** Given what `status` found, once, after its lines. */
  report?: (status: HostStatus) => void;
  coordinator?: CoordinatorControl;
  /** Fixed tool locations; tests name them, real runs look in /usr/bin and /bin, or System32 on Windows. */
  tools?: {
    launchctl?: string;
    systemctl?: string;
    loginctl?: string;
    schtasks?: string;
    conhost?: string;
    cmd?: string;
    whoami?: string;
  };
  /** How long macOS stop waits for launchd to report the job gone (default 5000); tests shorten it. */
  settleMs?: number;
};

async function firstExisting(candidates: readonly string[]) {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next fixed location; PATH is never searched.
    }
  }
  return null;
}

async function requireBuild(context: HostContext) {
  try {
    await access(context.node, constants.X_OK);
    // The checkout is on this machine, so its paths join the way this platform's file system reads them.
    await access(join(context.workspace, "apps", "server", "dist", "bin.js"), constants.R_OK);
    await access(join(context.workspace, "apps", "web", "dist", "index.html"), constants.R_OK);
    if (context.electron)
      await access(join(context.workspace, "scripts", RUN_AS_NODE), constants.R_OK);
  } catch {
    throw new HostError(
      "Build Versionstead first with pnpm build, and run this script with Node.js 24.",
    );
  }
}

function installPaths(context: HostContext): HostPaths {
  if (context.dataDir === undefined) throw new HostError("Install needs a data directory.");
  return {
    node: context.node,
    workspace: context.workspace,
    dataDir: context.dataDir,
    ...(context.electron ? { electron: true } : {}),
    ...(context.appImage ? { appImage: true } : {}),
  };
}

type PathModule = typeof posix | typeof win32;

/** An installed definition's text: the data directory it pins (null if it names none). */
function installedFrom(
  definition: string,
  dataDirOf: (definition: string) => string | null,
  path: PathModule = posix,
) {
  const dataDir = dataDirOf(definition);
  return { dataDir: dataDir && path.isAbsolute(dataDir) ? dataDir : null };
}
type Installed = ReturnType<typeof installedFrom>;

/** The installed definition file: null when there is none, else what installedFrom reads from it. */
async function installedHost(file: string, dataDirOf: (definition: string) => string | null) {
  let definition: string;
  try {
    definition = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new HostError("The background host definition could not be read. Run install again.");
  }
  return installedFrom(definition, dataDirOf);
}

/** Every action but install works on the data directory the host was installed with; an explicit --data-dir must agree. */
function pinnedDataDir(
  installed: Installed,
  explicit: string | undefined,
  path: PathModule = posix,
) {
  if (!installed.dataDir)
    throw new HostError(
      "The installed background host does not name its data directory. Run install again.",
    );
  // Windows paths ignore case, and the task pins its directory without a trailing separator.
  const key = (dir: string) =>
    path === win32 ? win32.resolve(dir).toLowerCase() : posix.resolve(dir);
  if (explicit !== undefined && key(explicit) !== key(installed.dataDir))
    throw new HostError(
      "The background host is installed for a different data directory, so this command leaves it alone. Run install with the data directory you want it to serve.",
    );
  return installed.dataDir;
}

/** Install stops the coordinator on the data directory it pins, and on the one it replaces. */
async function stopForInstall(
  control: CoordinatorControl,
  dataDir: string,
  replaced: Installed | null,
) {
  await control.stop(dataDir);
  if (replaced?.dataDir && replaced.dataDir !== dataDir) await control.stop(replaced.dataDir);
}

/** Asks the coordinator to stop. A failure is returned, not thrown: the service manager still gets its turn and decides whether it matters. */
const tryStop = (control: CoordinatorControl, dataDir: string): Promise<Error | null> =>
  control.stop(dataDir).then(
    () => null,
    (error: unknown) =>
      error instanceof Error
        ? error
        : new HostError("The running coordinator could not be stopped."),
  );

const handBack = "Run restart to hand monitoring to the background host.";
// A coordinator that is not the background host: its descriptor does not say who started it.
const another = "another coordinator (the desktop app's, or one started by hand)";

async function afterStart(
  context: HostContext,
  control: CoordinatorControl,
  dataDir: string,
  capture: boolean,
) {
  // The Windows task's trigger repeats every minute, so the wait outlasts one repeat: a /Run that Task
  // Scheduler dropped is then covered by the next trigger.
  const serving = await control.ready(dataDir, context.platform === "win32" ? 65_000 : 45_000);
  if (serving === "other")
    throw new HostError(
      `A${another.slice(1)} serves this data directory, so the background host stayed stopped. ${handBack}`,
    );
  if (serving !== "host")
    throw new HostError(
      "The background host did not become ready. Run status, and check that Node.js 24 and the built files are still in place.",
    );
  if (capture && !(await control.captureSources(dataDir)))
    context.out(
      "Owner npm/Bun locations were not saved yet. Open the Versionstead desktop app once, or run install again after the current PC scan.",
    );
}

async function readiness(context: HostContext, control: CoordinatorControl, dataDir: string) {
  const serving = await control.ready(dataDir, 0);
  context.out(
    `Coordinator: ${
      serving === "host"
        ? "ready (background host)"
        : serving === "other"
          ? `served by ${another}, so the background host stayed stopped. ${handBack}`
          : "not running as the background host"
    }`,
  );
  return { coordinator: serving === "host" || serving === "other" ? serving : ("none" as const) };
}

async function launchd(action: HostAction, context: HostContext, control: CoordinatorControl) {
  const file = hostFile("darwin", context.home);
  const launchctlPath = context.tools?.launchctl ?? LAUNCHCTL;
  const domain = `gui/${context.uid}`;
  const service = `${domain}/${COORDINATOR_LABEL}`;
  const launchctl = (...args: string[]) => context.run(launchctlPath, args);
  const bootstrap = async () => {
    if ((await launchctl("bootstrap", domain, file)).code !== 0)
      throw new HostError(
        "launchctl could not load the LaunchAgent. Run this from Terminal in your logged-in Mac desktop session; an SSH session has no gui domain.",
      );
  };
  const state = async () => {
    const printed = await launchctl("print", service);
    return printed.code !== 0
      ? "not loaded"
      : /\bstate = running\b/.test(printed.stdout)
        ? "running"
        : "loaded, not running";
  };
  const status = async (isInstalled: boolean, dataDir: string | undefined) => {
    context.out(`LaunchAgent: ${isInstalled ? "installed" : "not installed"}`);
    const manager = await state();
    context.out(`launchd: ${manager}`);
    // Read first: the lines it prints are owed with or without someone to report to.
    const serving = dataDir ? await readiness(context, control, dataDir) : {};
    context.report?.({ installed: isInstalled, manager, ...serving });
  };
  if (action === "install") {
    const paths = installPaths(context);
    await requireBuild(context);
    const contents = coordinatorAgent(paths);
    await stopForInstall(
      control,
      paths.dataDir,
      await installedHost(file, agentDataDir).catch(() => null),
    );
    await mkdir(posix.dirname(file), { recursive: true });
    await writeFile(file, contents, { mode: 0o644 });
    await launchctl("bootout", service); // Not loaded yet is fine.
    await bootstrap();
    await afterStart(context, control, paths.dataDir, true);
    context.out(
      "Versionstead LaunchAgent installed. It starts when you log in and stops when you log out.",
    );
    return;
  }
  const installed = await installedHost(file, agentDataDir);
  if (!installed) {
    if (action === "status") return status(false, context.dataDir);
    if (action !== "uninstall")
      throw new HostError("The LaunchAgent is not installed. Run install first.");
    // Best effort: a job can stay loaded after its file is gone.
    await launchctl("bootout", service).catch(() => null);
    context.out("The background host is not installed.");
    return;
  }
  const dataDir = pinnedDataDir(installed, context.dataDir);
  switch (action) {
    case "start":
    case "restart": {
      // kickstart -k below replaces a host that is hung and would not stop.
      if (action === "restart") await tryStop(control, dataDir);
      if ((await state()) === "not loaded") await bootstrap();
      else await launchctl("kickstart", ...(action === "restart" ? ["-k"] : []), service);
      await afterStart(context, control, dataDir, false);
      context.out("The LaunchAgent is running.");
      return;
    }
    case "stop": {
      const failure = await tryStop(control, dataDir);
      // The descriptor going away is not proof the job ended; ask launchd, giving it a moment to reap.
      const deadline = Date.now() + (context.settleMs ?? 5_000);
      let current = await state();
      while (current === "running" && Date.now() < deadline) {
        await delay(250);
        current = await state();
      }
      if (current === "running")
        throw new HostError(
          `${failure instanceof HostError ? `${failure.message} ` : ""}The LaunchAgent is still running. Run restart to replace it, or uninstall to remove it.`,
        );
      context.out("Stopped. The LaunchAgent stays installed and starts again at your next login.");
      return;
    }
    case "status":
      return status(true, dataDir);
    case "uninstall": {
      const failure = await tryStop(control, dataDir);
      await launchctl("bootout", service);
      if (failure && (await state()) === "running") throw failure;
      await rm(file, { force: true });
      context.out("LaunchAgent removed. Evidence in the data directory is kept.");
      return;
    }
  }
}

async function systemd(action: HostAction, context: HostContext, control: CoordinatorControl) {
  const systemctl =
    context.tools?.systemctl ?? (await firstExisting(["/usr/bin/systemctl", "/bin/systemctl"]));
  if (!systemctl)
    throw new ServiceUnavailable("systemctl is not installed; this system does not run systemd.");
  const user = (...args: string[]) => context.run(systemctl, ["--user", ...args]);
  const environment = await user("show-environment").catch(() => null);
  if (!environment || environment.code !== 0)
    throw new ServiceUnavailable(
      "systemd --user is unavailable in this session. Log in to a systemd-based desktop or SSH session (XDG_RUNTIME_DIR must be set), then retry.",
    );
  // The manager, not this shell, decides where user units live.
  const configHome = /^XDG_CONFIG_HOME=(.+)$/m.exec(environment.stdout)?.[1];
  // ponytail: an XDG_CONFIG_HOME that systemd prints in its $'...' quoting (it holds spaces or shell
  // characters) is refused; decode that quoting if owners hit this.
  if (configHome?.startsWith("$'"))
    throw new HostError(
      "The systemd user manager's XDG_CONFIG_HOME contains spaces or shell characters, which this script cannot read. Use a configuration folder without them, then retry.",
    );
  const file = hostFile("linux", context.home, configHome);
  const required = async (result: Promise<CommandResult>, message: string) => {
    if ((await result).code !== 0) throw new HostError(message);
  };
  const status = async (isInstalled: boolean, dataDir: string | undefined) => {
    context.out(`Unit file: ${isInstalled ? "installed" : "not installed"}`);
    const enabled = (await user("is-enabled", SYSTEMD_UNIT)).stdout.trim() || "unknown";
    const manager = (await user("is-active", SYSTEMD_UNIT)).stdout.trim() || "unknown";
    context.out(`Enabled: ${enabled}`);
    context.out(`Active: ${manager}`);
    const lingering = await linger(context, false);
    // Read first: the lines it prints are owed with or without someone to report to.
    const serving = dataDir ? await readiness(context, control, dataDir) : {};
    context.report?.({
      installed: isInstalled,
      manager,
      enabled,
      ...(lingering !== undefined && { lingering }),
      ...serving,
    });
  };
  if (action === "install") {
    const paths = installPaths(context);
    await requireBuild(context);
    const contents = systemdUnit(paths);
    await stopForInstall(
      control,
      paths.dataDir,
      await installedHost(file, unitDataDir).catch(() => null),
    );
    await mkdir(posix.dirname(file), { recursive: true });
    await writeFile(file, contents, { mode: 0o644 });
    await required(user("daemon-reload"), "systemd could not reload its user units.");
    await required(
      user("enable", "--now", SYSTEMD_UNIT),
      "systemd could not enable versionstead.service. Run: systemctl --user status versionstead.service",
    );
    // Before the readiness wait, which can fail: the unit is enabled now, so it never stays without the
    // lingering that was asked for.
    await linger(context, true);
    await afterStart(context, control, paths.dataDir, true);
    context.out("Versionstead systemd user service installed.");
    return;
  }
  const installed = await installedHost(file, unitDataDir);
  if (!installed) {
    if (action === "status") return status(false, context.dataDir);
    if (action !== "uninstall")
      throw new HostError("The systemd user service is not installed. Run install first.");
    // Best effort: a unit can stay enabled after its file is gone.
    await user("disable", "--now", SYSTEMD_UNIT).catch(() => null);
    context.out("The background host is not installed.");
    return;
  }
  const dataDir = pinnedDataDir(installed, context.dataDir);
  switch (action) {
    case "start":
    case "restart": {
      // systemd restart replaces a host that is hung and would not stop, so a refusal to stop only matters if it fails too.
      const failure = action === "restart" ? await tryStop(control, dataDir) : null;
      if ((await user(action, SYSTEMD_UNIT)).code !== 0)
        throw (
          failure ??
          new HostError(
            `systemd could not ${action} versionstead.service. Run: systemctl --user status versionstead.service`,
          )
        );
      await afterStart(context, control, dataDir, false);
      context.out("The systemd user service is running.");
      return;
    }
    case "stop": {
      const failure = await tryStop(control, dataDir);
      if ((await user("stop", SYSTEMD_UNIT)).code !== 0 && failure) throw failure;
      context.out(
        "Stopped. The service stays enabled and starts again at your next login, or at boot with lingering.",
      );
      return;
    }
    case "status":
      return status(true, dataDir);
    case "uninstall": {
      const failure = await tryStop(control, dataDir);
      if ((await user("disable", "--now", SYSTEMD_UNIT)).code !== 0 && failure) throw failure;
      await rm(file, { force: true });
      await user("daemon-reload");
      await user("reset-failed", SYSTEMD_UNIT);
      context.out("systemd user service removed. Evidence in the data directory is kept.");
      return;
    }
  }
}

async function schtasks(action: HostAction, context: HostContext, control: CoordinatorControl) {
  if (!context.domain) throw new HostError("Windows did not report your account's domain.");
  const name = windowsTaskName(context.domain, context.user);
  const system32 = win32.join(context.systemRoot ?? "C:\\Windows", "System32");
  const schtasksPath = context.tools?.schtasks ?? win32.join(system32, "schtasks.exe");
  const task = (...args: string[]) => context.run(schtasksPath, args);
  const required = async (result: Promise<CommandResult>, message: string) => {
    if ((await result).code !== 0) throw new HostError(message);
  };
  const installedTask = async () => {
    if ((await task("/Query", "/TN", name)).code !== 0) return null;
    return installedFrom(await exportTaskXml(name, context.powershell), taskDataDir, win32);
  };
  const status = async (isInstalled: boolean, dataDir: string | undefined) => {
    context.out(`Sign-in task: ${isInstalled ? "installed" : "not installed"}`);
    const query = await task("/Query", "/FO", "CSV", "/NH", "/TN", name);
    const manager =
      query.code !== 0
        ? "not registered"
        : (/"([^"]*)"\s*$/.exec(query.stdout.trim())?.[1] ?? "unknown");
    context.out(`Task Scheduler: ${manager}`);
    // Read first: the lines it prints are owed with or without someone to report to.
    const serving = dataDir ? await readiness(context, control, dataDir) : {};
    context.report?.({ installed: isInstalled, manager, ...serving });
  };
  if (action === "install") {
    // The old boot task ran as LocalService on the same data directory; only an administrator can remove it.
    const whoami = await context.run(context.tools?.whoami ?? win32.join(system32, "whoami.exe"), [
      "/user",
      "/fo",
      "csv",
      "/nh",
    ]);
    const sid = /"(S-1-[0-9-]+)"\s*$/.exec(whoami.stdout.trim())?.[1];
    if (whoami.code !== 0 || !sid)
      throw new HostError(
        "Windows did not report your account's security identifier, so an older Versionstead boot task could not be looked for.",
      );
    const oldName = `${OLD_WINDOWS_TASK_PREFIX}${sid})`;
    // Queried by name: listing every task could exceed the output limit.
    if ((await task("/Query", "/TN", oldName)).code === 0)
      throw new HostError(
        `An older Versionstead boot task is installed. Remove it once from an administrator PowerShell with: schtasks /Delete /TN "${oldName}" /F. Then run versionstead service install again.`,
      );
    const paths = installPaths(context);
    // A standard user usually cannot see a task an administrator registered, but can read the explicit
    // LocalService grant the old installer always put on the data directory. A list that cannot be read
    // (a new directory, PowerShell blocked) does not block install.
    const acl = await (context.powershell ?? runPowerShell)(
      ACL_SCRIPT,
      Buffer.from(paths.dataDir, "utf8").toString("base64"),
    );
    if (acl.code === 0 && grantsLocalService(acl.stdout))
      throw new HostError(
        `The data directory still grants access to the LocalService account, so the older Versionstead boot task is probably still installed. From an administrator PowerShell, remove it with: schtasks /Delete /TN "${oldName}" /F, and remove the grant with: icacls "<the data directory>" /remove:g *S-1-5-19 /T. Then run versionstead service install again.`,
      );
    await requireBuild(context);
    const contents = windowsTask(paths, {
      userId: `${context.domain}\\${context.user}`,
      conhost: context.tools?.conhost ?? win32.join(system32, "conhost.exe"),
      cmd: context.tools?.cmd ?? win32.join(system32, "cmd.exe"),
    });
    await stopForInstall(control, paths.dataDir, await installedTask().catch(() => null));
    // An old instance that hangs or is still exiting would make /Run a no-op under IgnoreNew. Not running is fine.
    await task("/End", "/TN", name);
    const folder = await mkdtemp(join(tmpdir(), "versionstead-task-"));
    try {
      const file = join(folder, "task.xml");
      await writeFile(file, encodeTaskXml(contents));
      await required(
        task("/Create", "/XML", file, "/TN", name, "/F"),
        "Task Scheduler could not register the sign-in task.",
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
    await clearStop(paths.dataDir);
    await required(task("/Run", "/TN", name), "Task Scheduler could not start the sign-in task.");
    await afterStart(context, control, paths.dataDir, true);
    context.out(
      "Versionstead sign-in task installed. It starts when you sign in and stops when you sign out.",
    );
    return;
  }
  const installed = await installedTask();
  if (!installed) {
    if (action === "status") return status(false, context.dataDir);
    if (action !== "uninstall")
      throw new HostError("The sign-in task is not installed. Run install first.");
    context.out("The background host is not installed.");
    return;
  }
  const dataDir = pinnedDataDir(installed, context.dataDir, win32);
  switch (action) {
    case "start":
    case "restart": {
      // Ending the task as well replaces a host that is hung and would not stop; the task ignores /Run while it runs.
      const failure = action === "restart" ? await tryStop(control, dataDir) : null;
      if (action === "restart") await task("/End", "/TN", name);
      await clearStop(dataDir);
      if ((await task("/Run", "/TN", name)).code !== 0)
        throw failure ?? new HostError("Task Scheduler could not start the sign-in task.");
      await afterStart(context, control, dataDir, false);
      context.out("The sign-in task is running.");
      return;
    }
    case "stop": {
      // Recorded here too, not only by a coordinator that answered, so the repeating trigger leaves it stopped.
      const failure = await tryStop(control, dataDir);
      await recordStop(dataDir, bootTime());
      if ((await task("/End", "/TN", name)).code !== 0 && failure) throw failure;
      context.out(
        "Stopped. The sign-in task stays installed and starts again after Windows restarts, or with versionstead service start.",
      );
      return;
    }
    case "status":
      return status(true, dataDir);
    case "uninstall": {
      const failure = await tryStop(control, dataDir);
      if ((await task("/End", "/TN", name)).code !== 0 && failure) throw failure;
      await required(
        task("/Delete", "/TN", name, "/F"),
        "Task Scheduler could not remove the sign-in task.",
      );
      await clearStop(dataDir);
      context.out("Sign-in task removed. Evidence in the data directory is kept.");
      return;
    }
  }
}

const keyringNote = "Keyring-backed connection credentials stay locked until you log in.";

async function linger(context: HostContext, install: boolean) {
  const loginctl =
    context.tools?.loginctl ?? (await firstExisting(["/usr/bin/loginctl", "/bin/loginctl"]));
  if (!loginctl) return;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?$/.test(context.user)) {
    context.out("Lingering was not checked: loginctl cannot be given this account name.");
    return;
  }
  if (install && context.linger) {
    const enabled = (await context.run(loginctl, ["enable-linger", context.user])).code === 0;
    context.out(
      enabled
        ? `Lingering enabled: monitoring runs before login and after logout. ${keyringNote}`
        : `loginctl could not enable lingering. Ask an administrator to run: loginctl enable-linger ${context.user}`,
    );
    return;
  }
  const shown = await context.run(loginctl, ["show-user", context.user, "--property=Linger"]);
  const on = /^Linger=yes$/m.test(shown.stdout);
  context.out(
    on
      ? `Lingering: on (runs before login and after logout). ${keyringNote}`
      : "Lingering: off. Monitoring stops when you log out. Run install again with --linger to monitor before login and after logout.",
  );
  return on;
}

/** Installs or operates the Windows sign-in task, macOS LaunchAgent or Linux systemd user service that hosts the coordinator. */
export async function runBackgroundHost(action: HostAction, context: HostContext) {
  if (context.platform !== "win32" && context.platform !== "darwin" && context.platform !== "linux")
    throw new HostError("versionstead service supports Windows, macOS and Linux.");
  if (context.uid === 0) throw new HostError("Run this script as your own user, not with sudo.");
  const control = context.coordinator ?? coordinatorControl;
  return context.platform === "win32"
    ? schtasks(action, context, control)
    : context.platform === "darwin"
      ? launchd(action, context, control)
      : systemd(action, context, control);
}
