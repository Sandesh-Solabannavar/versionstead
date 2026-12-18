import { spawn } from "node:child_process";
import * as Schema from "effect/Schema";
import {
  HostError,
  taskDataDir,
  taskUses,
  type CoordinatorControl,
} from "./adapters/background-host.ts";
import { LAUNCHER_MARK, type LauncherStatus } from "./adapters/command-launcher.ts";
import { languageGuard, runPowerShell, type PowerShellRunner } from "./runtime.ts";

// Another copy's launcher (a checkout's) text: a small file carrying the mark.
const LauncherText = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(new RegExp(LAUNCHER_MARK)),
);
const isLauncherText = Schema.is(LauncherText);
const InstallerStateFile = Schema.Struct({
  restartHost: Schema.Boolean,
  launcher: Schema.Boolean,
  /** Another copy's launcher in the install folder's bin, which the upgrade deletes with the folder. */
  otherLauncher: Schema.optionalKey(LauncherText),
});
/** What `before` stopped that `after` puts back. */
export type InstallerState = typeof InstallerStateFile.Type;
export const decodeInstallerState = Schema.decodeUnknownSync(InstallerStateFile);

/** The installed app's hooks run with its own exe as Node; every piece they touch must be this install's. */
export type InstallerContext = {
  /** This install's Versionstead.exe. */
  executable: string;
  /** This install's resources\app. */
  workspace: string;
  dataDir: string;
  /** Null when no sign-in task exists. */
  taskXml(): Promise<string | null>;
  service(action: "stop" | "start" | "uninstall"): Promise<void>;
  stoppedThisBoot(dataDir: string): Promise<boolean>;
  launcher: {
    status(): Promise<LauncherStatus>;
    install(): Promise<void>;
    uninstall(): Promise<void>;
    read(): Promise<string>;
    /** Writes the text back when no launcher is there; PATH keeps its entry across an upgrade. */
    restore(text: string): Promise<void>;
  };
  readRuntime(dataDir: string): Promise<{ executable?: string } | null>;
  stopCoordinator(dataDir: string): Promise<void>;
  /** Asks the running app to quit and waits up to 15 s for that request to finish. */
  quitApp(): Promise<void>;
  /** Waits up to 10 s, then force-stops whatever still runs from the install folder (not itself). */
  leftovers(): Promise<void>;
  loginEntry: { read(): Promise<string | null>; remove(): Promise<void> };
  out(line: string): void;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The host's coordinator control for installer steps: the host stops whatever answers on the task's data
 * directory, which may be a checkout's coordinator, so stop acts only on one this install's exe runs.
 */
export const ownedCoordinator = (
  executable: string,
  readRuntime: (dataDir: string) => Promise<{ executable?: string } | null>,
  inner: CoordinatorControl,
): CoordinatorControl => ({
  async stop(dataDir) {
    const runs = (await readRuntime(dataDir))?.executable;
    if (runs && same(runs, executable)) await inner.stop(dataDir);
  },
  ready: (dataDir, timeoutMs) => inner.ready(dataDir, timeoutMs),
  captureSources: (dataDir) => inner.captureSources(dataDir),
});

/** Each step fails alone: it prints its fixed line, the next step still runs, and `failed` remembers it. */
function stepper(context: InstallerContext) {
  const steps = {
    failed: false,
    async run<T>(line: string, work: () => Promise<T>, fallback: T): Promise<T> {
      try {
        return await work();
      } catch {
        steps.failed = true;
        context.out(line);
        return fallback;
      }
    },
  };
  return steps;
}

type Steps = ReturnType<typeof stepper>;

/** The sign-in task, when it runs this install's coordinator, and the data directory it pins. */
async function ownTask(context: InstallerContext, steps: Steps) {
  const xml = await steps.run(
    "The sign-in task could not be read, so it was left as it is.",
    () => context.taskXml(),
    null,
  );
  return xml !== null && taskUses(xml, context.workspace) ? { pinned: taskDataDir(xml) } : null;
}

/** Stops a coordinator this install's exe runs, in the resolved and the task's data directory. */
async function stopCoordinators(context: InstallerContext, steps: Steps, pinned: string | null) {
  const dirs = [context.dataDir];
  if (pinned && !same(pinned, context.dataDir)) dirs.push(pinned);
  for (const dir of dirs)
    await steps.run(
      "A running Versionstead coordinator could not be stopped.",
      async () => {
        const executable = (await context.readRuntime(dir))?.executable;
        if (executable && same(executable, context.executable)) await context.stopCoordinator(dir);
      },
      undefined,
    );
}

async function stopApp(context: InstallerContext, steps: Steps) {
  await steps.run("The Versionstead app did not quit.", () => context.quitApp(), undefined);
  await steps.run(
    "Some Versionstead processes could not be stopped.",
    () => context.leftovers(),
    undefined,
  );
}

/** Before files are replaced: stops this install's pieces and records what to restore. Never rejects. */
export async function beforeReplace(context: InstallerContext): Promise<InstallerState> {
  const steps = stepper(context);
  const task = await ownTask(context, steps);
  const pinned = task?.pinned ?? null;
  // Read before stopping, which records a stop of its own. An unreadable marker counts as stopped.
  const restartHost =
    pinned !== null &&
    !(await steps.run(
      "Whether the background host was stopped could not be read, so it will not be restarted.",
      () => context.stoppedThisBoot(pinned),
      true,
    ));
  if (task)
    await steps.run(
      "The background host could not be stopped.",
      () => context.service("stop"),
      undefined,
    );
  await stopCoordinators(context, steps, pinned);
  await stopApp(context, steps);
  const launcher = await steps.run(
    "The versionstead command could not be checked, so it will not be restored.",
    () => context.launcher.status(),
    "absent",
  );
  const otherLauncher =
    launcher === "other"
      ? await steps.run(
          "The other versionstead command could not be saved, so it will not be put back.",
          async () => {
            const text = await context.launcher.read();
            if (!isLauncherText(text)) throw new HostError("Not a launcher.");
            return text;
          },
          undefined,
        )
      : undefined;
  return {
    restartHost,
    launcher: launcher === "this",
    ...(otherLauncher === undefined ? {} : { otherLauncher }),
  };
}

/** After files are in place: restores only what `before` recorded. Never rejects. */
export async function afterReplace(
  context: InstallerContext,
  state: InstallerState,
): Promise<void> {
  const steps = stepper(context);
  if (state.launcher)
    await steps.run(
      "The versionstead command could not be restored. Open Versionstead to put it back.",
      () => context.launcher.install(),
      undefined,
    );
  else if (state.otherLauncher !== undefined) {
    const text = state.otherLauncher;
    await steps.run(
      "The other versionstead command could not be put back. Run node scripts/versionstead.mjs install in its checkout.",
      () => context.launcher.restore(text),
      undefined,
    );
  }
  if (state.restartHost)
    await steps.run(
      "The background host did not start. Run versionstead service start.",
      () => context.service("start"),
      undefined,
    );
}

/** Uninstall from Apps & features: removes this install's task, launcher and login entry; 1 if a step failed. */
export async function removeInstall(context: InstallerContext): Promise<number> {
  const steps = stepper(context);
  const task = await ownTask(context, steps);
  if (task)
    await steps.run(
      "The sign-in task could not be removed.",
      () => context.service("uninstall"),
      undefined,
    );
  await stopCoordinators(context, steps, task?.pinned ?? null);
  await stopApp(context, steps);
  await steps.run(
    "The versionstead command could not be removed.",
    async () => {
      if ((await context.launcher.status()) === "this") await context.launcher.uninstall();
    },
    undefined,
  );
  await steps.run(
    "The login entry could not be removed.",
    async () => {
      const entry = await context.loginEntry.read();
      if (entry?.toLowerCase().includes(context.executable.toLowerCase()))
        await context.loginEntry.remove();
    },
    undefined,
  );
  return steps.failed ? 1 : 0;
}

/** Runs `<exe> --quit` without ELECTRON_RUN_AS_NODE, so it starts as the app and hands the request on. */
export function quitApp(executable: string, timeoutMs = 15_000): Promise<void> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--quit"], { env, windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill();
      reject(new HostError("The app did not quit in time."));
    }, timeoutMs);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new HostError("The app could not be asked to quit."));
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// The folder and the processes to spare arrive on stdin as base64 JSON, never inside the script.
const LEFTOVERS_SCRIPT = `${languageGuard}
$ErrorActionPreference = 'Stop'
$given = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$folder = $given.folder.TrimEnd('\\') + '\\'
$keep = @($given.keep)
$ids = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) -and ($keep -notcontains [int]$_.ProcessId) } | ForEach-Object { [int]$_.ProcessId })
if ($ids.Count -eq 0) { exit 0 }
$running = @(Get-Process -Id $ids -ErrorAction SilentlyContinue)
$running | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue
# A process may exit on its own between the check and the stop; only one still running is a failure.
$running | Where-Object { -not $_.HasExited } | Stop-Process -Force -ErrorAction SilentlyContinue
$running | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue
if (@($running | Where-Object { -not $_.HasExited }).Count -gt 0) { exit 1 }
`;

/** Gives processes from the install folder 10 s to exit, then force-stops them, sparing `keep`. */
export async function installFolderLeftovers(
  folder: string,
  keep: number[],
  run: PowerShellRunner = runPowerShell,
): Promise<void> {
  const input = Buffer.from(JSON.stringify({ folder, keep }), "utf8").toString("base64");
  if ((await run(LEFTOVERS_SCRIPT, input)).code !== 0)
    throw new HostError("Windows would not stop the remaining Versionstead processes.");
}

// Electron's setLoginItemSettings names the HKCU Run value after the AppUserModelId (Electron 44 docs).
const RUN_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const LOGIN_VALUE = "Versionstead.Desktop";
const READ_LOGIN_SCRIPT = `${languageGuard}
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${RUN_KEY}')
$value = if ($key) { $key.GetValue('${LOGIN_VALUE}', '') } else { '' }
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$value)))
`;
const REMOVE_LOGIN_SCRIPT = `${languageGuard}
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${RUN_KEY}', $true)
if ($key) { $key.DeleteValue('${LOGIN_VALUE}', $false) }
`;

/** The app's "open at login" Run value; read back as base64 so PowerShell 5.1's code page cannot garble it. */
export const registryLoginEntry = (run: PowerShellRunner = runPowerShell) => ({
  async read(): Promise<string | null> {
    const { code, stdout } = await run(READ_LOGIN_SCRIPT, "");
    if (code !== 0 || !/^[A-Za-z0-9+/=\s]*$/.test(stdout))
      throw new HostError("Windows would not let versionstead read the login entry.");
    return Buffer.from(stdout.trim(), "base64").toString("utf8") || null;
  },
  async remove(): Promise<void> {
    if ((await run(REMOVE_LOGIN_SCRIPT, "")).code !== 0)
      throw new HostError("Windows would not let versionstead remove the login entry.");
  },
});
