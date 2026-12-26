import { spawn } from "node:child_process";
import { access, open, readFile } from "node:fs/promises";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  acquireCoordinatorLock,
  createDataDirectory,
  dataDirectoryNotRestricted,
  readRuntime,
  startupFailureReason,
  resolveDataDir,
  windowsPolicyIssue,
} from "@versionstead/server/runtime";
import {
  decodeAcceptedResponse,
  decodeMonitoringProgress,
  decodeMonitoringSnapshot,
  type AttentionCounts,
  type MonitoringProgress,
  type MonitoringSettings,
  type NotificationSummary,
  type Project,
  currentBuild,
} from "@versionstead/contracts/monitoring";
import { decodeStatus } from "@versionstead/contracts/status";
import { appImageScript, ownAppImage } from "@versionstead/server/appimage";
import {
  agentDataDir,
  hostFile,
  runBackgroundHost,
  runCommand,
  unitDataDir,
  type HostContext,
} from "@versionstead/server/adapters/background-host";
import { discoverGlobalToolSources } from "@versionstead/server/adapters/inventory";
import {
  inspectNode,
  miseInstalls,
  toolDirectories,
} from "@versionstead/server/adapters/tool-paths";

export const dataDir = resolveDataDir();
/** The built web app, which a session coordinator serves and the desktop window loads. */
export const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
export type CoordinatorRuntime = NonNullable<Awaited<ReturnType<typeof readRuntime>>>;
let connecting: ReturnType<typeof connectCoordinator> | undefined;
let connectingRestart = false;
let pendingRestart: ReturnType<typeof connectCoordinator> | undefined;

export async function coordinatorRequest(
  runtime: CoordinatorRuntime,
  path: string,
  init: RequestInit = {},
) {
  return fetch(`${runtime.origin}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init.headers,
      Authorization: `Bearer ${runtime.token}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
}

/** Forwards a renderer request with its own signal and a 120 s cap. A slow or abandoned request keeps
 * the coordinator attached and answers 504; null means the connection itself failed. */
export async function forwardRequest(
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number | null = 120_000,
): Promise<Response | null> {
  const bounded =
    timeoutMs === null ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    return await fetcher(url, { ...init, signal: bounded });
  } catch {
    return bounded.aborted
      ? new Response("The coordinator took too long to respond.", { status: 504 })
      : null;
  }
}

/** Replace an unreachable coordinator only while its descriptor names an interactive session host (a
 * crash or kill leaves it; graceful stops remove it), never after the owner chose Stop monitoring,
 * and at most once a minute. Boot/background hosts are never replaced. */
export function shouldRecoverCoordinator(
  descriptor: Pick<CoordinatorRuntime, "host" | "mode"> | null,
  ownerStopped: boolean,
  lastAttempt: number,
  now: number,
) {
  return (
    !ownerStopped &&
    descriptor?.host === "session" &&
    descriptor.mode === "interactive" &&
    now - lastAttempt >= 60_000
  );
}

/**
 * How the owner restarts a boot/background host, which the desktop never replaces. Each tool is named
 * only on the platform that has it.
 */
export function backgroundRestartMessage(platform: NodeJS.Platform = process.platform) {
  if (platform === "win32" || platform === "darwin" || platform === "linux")
    return "Restart this coordinator with versionstead service restart.";
  return "Restart this coordinator through its background host.";
}

/** The Stop monitoring dialog's detail: what happens to startup registration afterwards. */
export function stopMonitoringDetail(
  host: CoordinatorRuntime["host"],
  platform: NodeJS.Platform = process.platform,
) {
  if (host !== "boot-task") return "Use Start monitoring to resume.";
  if (platform === "win32")
    return "The Windows sign-in task stays installed and starts again after Windows restarts, or with versionstead service start.";
  if (platform === "darwin")
    return "The LaunchAgent stays installed and starts again at your next login.";
  if (platform === "linux")
    return "The systemd user service stays enabled and starts again at your next login, or at boot with lingering.";
  return "The background host's startup registration stays installed.";
}

/** A start-up failure whose message was written for the owner and holds no paths. */
export class StartupError extends Error {}

/** What a failed launch shows: an owner-facing StartupError message, otherwise a generic one. */
export function startupFailureMessage(error: unknown) {
  return error instanceof StartupError
    ? error.message
    : "Versionstead desktop initialization failed. Check Node.js 24, data-directory access, and background host status.";
}

/** What the window's requests get while no coordinator answers: the reason the start failed, when there is one, for its banner. */
export function disconnectedResponse(problem: string | null): Response {
  return problem
    ? Response.json({ error: problem }, { status: 503 })
    : new Response("Coordinator disconnected", { status: 503 });
}

/**
 * What must hold before a coordinator is started on Windows: PowerShell runs in full language mode, and
 * a data folder that does not exist yet can be restricted to its owner. Checking them before it starts
 * turns each into a StartupError that the tray dialogs and the launch failure show.
 */
export async function checkWindowsStartup(
  folder: string,
  policy: () => Promise<string | null> = windowsPolicyIssue,
  prepare: (folder: string) => void = createDataDirectory,
) {
  const blocked = await policy();
  if (blocked) throw new StartupError(blocked);
  try {
    prepare(folder);
  } catch (error) {
    // Only this message was written for the owner; any other file-system error holds a path.
    throw error instanceof Error && error.message === dataDirectoryNotRestricted
      ? new StartupError(error.message)
      : error;
  }
}

export async function readyCoordinator() {
  const runtime = await readRuntime(dataDir);
  if (!runtime) return null;
  try {
    const [status, response] = await Promise.all([
      coordinatorRequest(runtime, "/api/status"),
      coordinatorRequest(runtime, "/api/monitoring"),
    ]);
    if (!status.ok || !response.ok) return null;
    const version = decodeStatus(await status.json()).appVersion;
    const snapshot = decodeMonitoringSnapshot(await response.json());
    return { runtime, snapshot, version };
  } catch {
    return null;
  }
}

/** What the tray and notifier keep between polls. */
export type TrayCache = {
  /** The ETag of the snapshot `projects` came from; null when none was read or it sent none. */
  tag: string | null;
  settings: MonitoringSettings;
  /** Each project's id and actions as of `tag`; null until a poll needed them. */
  projects: readonly Pick<Project, "id" | "actions">[] | null;
};
export type CoordinatorPoll = TrayCache & {
  runtime: CoordinatorRuntime;
  notificationSummary: NotificationSummary | null;
  /** Null from a coordinator that does not count what needs attention. */
  attention: AttentionCounts | null;
  /** The newer Versionstead release on offer; null when none, or from a coordinator that names none. */
  appRelease: { version: string; quiet: boolean } | null;
  /** The scan that runs and those waiting; null from a coordinator without the progress read. */
  scan: MonitoringProgress["scanProgress"] | null;
  /** When a scan last saved its results; null before the first, or from a coordinator that names none. */
  lastScanAt: string | null;
};

/**
 * Headers for the snapshot read behind a poll, or null when the cached copy is still current.
 * Without a cached tag or progress (the first poll, or an older coordinator) the read is
 * unconditional.
 */
export function snapshotHeaders(
  cachedTag: string | null,
  progress: Pick<MonitoringProgress, "revision"> | null,
): Record<string, string> | null {
  if (!cachedTag || !progress) return {};
  return cachedTag === `"${progress.revision}"` ? null : { "If-None-Match": cachedTag };
}

/**
 * The tray and notification poll. Progress is tiny and carries the settings, so the snapshot
 * (megabytes at the 50-project cap) is read only while a project command needs the current project
 * actions (`needProjects`), and then only when its revision differs from `previous`. A coordinator
 * whose progress has no settings (before v8) is read when the revision changes, and one without the
 * progress endpoint (404) in full each time.
 *
 * ponytail: while a project command runs, each durable change, such as a scan starting or
 * finishing, costs the next poll one snapshot read; carry project actions in progress if that
 * matters at the 50-project cap.
 */
export async function pollCoordinator(
  previous: TrayCache | null,
  needProjects = false,
): Promise<CoordinatorPoll | null> {
  const runtime = await readRuntime(dataDir);
  if (!runtime) return null;
  try {
    const [status, live] = await Promise.all([
      coordinatorRequest(runtime, "/api/status"),
      coordinatorRequest(runtime, "/api/monitoring/progress"),
    ]);
    if (!status.ok || (!live.ok && live.status !== 404)) return null;
    decodeStatus(await status.json());
    const progress = live.ok ? decodeMonitoringProgress(await live.json()) : null;
    let cache = previous;
    let notificationSummary = progress?.notificationSummary ?? null;
    const headers =
      needProjects || !progress?.settings ? snapshotHeaders(previous?.tag ?? null, progress) : null;
    if (headers) {
      const response = await coordinatorRequest(runtime, "/api/monitoring", { headers });
      if (response.status === 200) {
        const snapshot = decodeMonitoringSnapshot(await response.json());
        cache = {
          tag: response.headers.get("ETag"),
          settings: snapshot.settings,
          projects: snapshot.projects.map(({ id, actions }) => ({
            id,
            ...(actions && { actions }),
          })),
        };
        if (!progress) notificationSummary = snapshot.notificationSummary ?? null;
      } else if (response.status !== 304) return null;
    }
    // Without settings in progress, the snapshot was read or the cached one is current.
    const settings = progress?.settings ?? cache?.settings;
    if (!settings) return null;
    return {
      tag: cache?.tag ?? null,
      settings,
      projects: cache?.projects ?? null,
      runtime,
      notificationSummary,
      attention: progress?.attention ?? null,
      appRelease: progress?.appRelease ?? null,
      scan: progress?.scanProgress ?? null,
      lastScanAt: progress?.lastScanAt ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * The release to announce as a native notification now, or null: none on offer, quiet hours hold it,
 * or `announced` says this run of the app said it already.
 */
export function releaseToAnnounce(
  release: CoordinatorPoll["appRelease"],
  announced: string | null,
): string | null {
  return release && !release.quiet && release.version !== announced ? release.version : null;
}

/**
 * The summary to show as a native notification now, or null when there is none, `shown` says it was
 * shown already, or quiet hours hold it until they end. The in-app summary never waits for them, and a
 * coordinator that sends no `quiet` flag never holds one.
 */
export function summaryToShow(
  summary: NotificationSummary | null,
  shown: (id: string) => boolean,
): NotificationSummary | null {
  return summary && !summary.quiet && !shown(summary.id) ? summary : null;
}

/**
 * How a summary arrives: with the system's sound and as urgent when its worst new advisory is
 * critical or high, quietly otherwise; and the page a click opens, which is that advisory's
 * evidence when the monitor names one.
 */
export function summaryNotice(summary: NotificationSummary): {
  silent: boolean;
  urgency: "normal" | "critical";
  path: string;
} {
  const severity = summary.worst?.severity;
  const urgent = severity === "critical" || severity === "high";
  return {
    silent: !urgent,
    urgency: urgent ? "critical" : "normal",
    path: `/?filter=${summary.filter}${summary.worst ? `&finding=${encodeURIComponent(summary.worst.findingId)}` : ""}`,
  };
}

let packaged = false;
/** An installed app has no Node 24 to find: its own executable runs the coordinator as Node. */
export const usePackagedRuntime = () => {
  packaged = true;
};
export async function coordinatorLaunch(
  isPackaged: boolean,
  execPath = process.execPath,
  findNode: () => Promise<string> = nodeExecutable,
): Promise<{ file: string; env?: NodeJS.ProcessEnv; appImage?: boolean }> {
  if (!isPackaged) return { file: await findNode() };
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  // The coordinator outlives the app, whose mount ends with it, so it runs from a mount of its own.
  const appImage = ownAppImage(process.env, execPath);
  return appImage ? { file: appImage, env, appImage: true } : { file: execPath, env };
}

export async function nodeExecutable() {
  const configured = process.env.VERSIONSTEAD_NODE_EXECUTABLE;
  if (configured && !isAbsolute(configured))
    throw new Error("VERSIONSTEAD_NODE_EXECUTABLE must be absolute");
  const file = process.platform === "win32" ? "node.exe" : "node";
  // mise shims are never run (miseShim), so a Node that only mise provides is found among its installs.
  const candidates = configured
    ? [configured]
    : [
        ...toolDirectories().map((directory) => join(directory, file)),
        ...(await miseInstalls("node", file)),
      ];
  for (const candidate of candidates) {
    // Never a shell. A candidate may be a Volta, mise or snap shim, so start the Node that it reports.
    const node = await inspectNode(candidate, { sqlite: true });
    if (node?.version.split(".")[0] === "24") return node.execPath;
  }
  throw new Error(
    "Node.js 24 with SQLite support is required. Set VERSIONSTEAD_NODE_EXECUTABLE to its absolute executable path.",
  );
}

export function ensureCoordinator() {
  return connectOnce(false);
}

let lastRecovery = -Infinity;
/** Restarts a crashed or killed interactive session coordinator through ensureCoordinator(). */
export async function recoverCoordinator(
  ownerStopped: boolean,
  now = performance.now(),
  ensure: typeof ensureCoordinator = ensureCoordinator,
) {
  if (!shouldRecoverCoordinator(await readRuntime(dataDir), ownerStopped, lastRecovery, now))
    return null;
  lastRecovery = now;
  let release;
  try {
    release = acquireCoordinatorLock(dataDir);
  } catch {
    return null; // A live owner holds the lock, including a hung or gracefully stopping one.
  }
  // A graceful stop removes runtime.json before releasing the lock; a crash or kill leaves it.
  const crashed = existsSync(join(dataDir, "runtime.json"));
  release();
  return crashed ? ensure() : null;
}

export function restartCoordinator() {
  return connectOnce(true);
}

/** How this app asks the service manager about the background host, as the app that would run it. */
const hostContext = (appImage: string | null): HostContext => ({
  platform: process.platform,
  home: homedir(),
  uid: process.getuid?.() ?? -1,
  user: userInfo().username,
  node: appImage ?? process.execPath,
  workspace: fileURLToPath(new URL("../../..", import.meta.url)),
  electron: true,
  appImage: appImage !== null,
  linger: false,
  run: runCommand,
  out: () => {},
});

/** After an update: the coordinator still runs the old version (for an AppImage, from the old file), so
 * its service, or the one the old app started, starts again from this app. */
export async function restartUpdatedCoordinator(appImage: string | null) {
  const host = (await readRuntime(dataDir))?.host;
  if (host === "session") await restartCoordinator();
  else if (host === "boot-task") await runBackgroundHost("restart", hostContext(appImage));
}

/**
 * Starts the background service installed for this data directory, and returns its coordinator; null
 * when there is none, or it could not be started, and the app must start its own. Without this the
 * app and the service race at sign-in: when the app's coordinator takes the lock first, the service
 * exits cleanly, is not retried on macOS and Linux, and monitoring ends with the session.
 * Windows is left out: its sign-in task starts again every minute, and asking Task Scheduler
 * whether one is installed means starting PowerShell at every launch.
 */
export async function startInstalledHost({
  platform = process.platform,
  home = homedir(),
  configHome = process.env.XDG_CONFIG_HOME,
  dataDir: directory = dataDir,
  read = (path: string) => readFile(path, "utf8"),
  start = () =>
    runBackgroundHost("start", {
      ...hostContext(ownAppImage(process.env, process.execPath)),
      dataDir: directory,
    }),
  ready = readyCoordinator,
  report = (line: string) => console.error(line),
}: {
  platform?: NodeJS.Platform;
  home?: string;
  configHome?: string | undefined;
  dataDir?: string;
  read?: (path: string) => Promise<string>;
  start?: () => Promise<void>;
  ready?: typeof readyCoordinator;
  report?: (line: string) => void;
} = {}) {
  if (platform !== "darwin" && platform !== "linux") return null;
  const definition = await read(hostFile(platform, home, configHome)).catch(() => null);
  const pinned =
    definition && (platform === "darwin" ? agentDataDir(definition) : unitDataDir(definition));
  if (!pinned || resolve(pinned) !== resolve(directory)) return null;
  try {
    await start();
    const connected = await ready();
    if (connected) return connected;
  } catch {
    // Reported below without the reason, which can name a path.
  }
  report(
    "The background service could not be started, so the app is running its own monitoring. Run versionstead service status.",
  );
  return null;
}

function startConnect(restart: boolean): ReturnType<typeof connectCoordinator> {
  connectingRestart = restart;
  const run = connectCoordinator(restart)
    .then(syncOwnerSources)
    .finally(() => {
      if (connecting === run) {
        connecting = undefined;
        connectingRestart = false;
      }
    });
  connecting = run;
  return run;
}

function connectOnce(restart: boolean): ReturnType<typeof connectCoordinator> {
  if (!connecting) return startConnect(restart);
  // An explicit restart must not be dropped behind an automatic ensureCoordinator() already in flight.
  if (restart && !connectingRestart) {
    pendingRestart ??= (async () => {
      // Loop until any in-flight non-restart connect clears, then start the restart directly
      // (never re-entering pendingRestart, which would deadlock on a concurrent ensureCoordinator()).
      for (let current = connecting; current; current = connecting) {
        if (connectingRestart) return current;
        await current.catch(() => undefined);
      }
      return startConnect(true);
    })().finally(() => {
      pendingRestart = undefined;
    });
    return pendingRestart;
  }
  return connecting;
}

async function syncOwnerSources(
  connected: NonNullable<Awaited<ReturnType<typeof readyCoordinator>>>,
) {
  if (
    connected.runtime.host !== "boot-task" ||
    connected.snapshot.inventory.collector !== "npm-bun-global-v1"
  )
    return connected;
  try {
    const sources = await discoverGlobalToolSources();
    const response = await coordinatorRequest(connected.runtime, "/api/global-tools/sources", {
      method: "POST",
      body: JSON.stringify({ sources }),
    });
    if (response.ok)
      return { ...connected, snapshot: decodeMonitoringSnapshot(await response.json()) };
  } catch {
    // Retain the boot host's saved owner locations when discovery or access is unavailable.
  }
  return connected;
}

async function connectCoordinator(restart: boolean) {
  const existing = await readyCoordinator();
  if (!existing) {
    const descriptor = await readRuntime(dataDir);
    if (descriptor && (descriptor.host !== "session" || descriptor.mode !== "interactive"))
      throw new StartupError(backgroundRestartMessage());
  }
  if (existing) {
    const session = existing.runtime.host === "session" && existing.runtime.mode === "interactive";
    const current = currentBuild(existing.snapshot);
    if (!restart && (current || !session)) return existing;
    if (!session) throw new StartupError(backgroundRestartMessage());
  }
  if (!existing) {
    const hosted = await startInstalledHost();
    if (hosted) return hosted;
  }
  if (process.platform === "win32") await checkWindowsStartup(dataDir);
  const launch = await coordinatorLaunch(packaged);
  const entry = fileURLToPath(new URL("../../server/dist/bin.js", import.meta.url));
  await Promise.all([
    access(entry, constants.R_OK),
    access(join(webRoot, "index.html"), constants.R_OK),
  ]);
  if (existing) {
    const response = await coordinatorRequest(existing.runtime, "/api/shutdown", {
      method: "POST",
      body: "{}",
    });
    if (!response.ok) throw new Error("The coordinator rejected the restart.");
    decodeAcceptedResponse(await response.json());
    const deadline = Date.now() + 30_000;
    while (true) {
      if ((await readRuntime(dataDir))?.pid !== existing.runtime.pid) {
        const replacement = await readyCoordinator();
        if (replacement) return replacement;
        try {
          const release = acquireCoordinatorLock(dataDir);
          release();
          break;
        } catch {
          // Descriptor removal can precede the old writer releasing its SQLite lock.
        }
      }
      if (Date.now() >= deadline) throw new Error("The coordinator did not finish stopping.");
      await delay(200);
    }
  }
  createDataDirectory(dataDir);
  const startLog = join(dataDir, "coordinator-start.log");
  // A file, not a pipe: the detached coordinator outlives this process and must never write to a
  // closed pipe. It prints only fixed messages, or a stack trace that is never shown (below).
  const stderr = openSync(startLog, "w", 0o600);
  let child;
  try {
    child = spawn(
      launch.file,
      [
        ...(launch.appImage ? appImageScript("apps/server/dist/bin.js") : [entry]),
        "--data-dir",
        dataDir,
        "--port",
        "0",
        "--mode",
        "interactive",
        "--host",
        "session",
        ...(launch.appImage ? [] : ["--web-root", webRoot]),
      ],
      {
        detached: true,
        stdio: ["ignore", "ignore", stderr],
        windowsHide: true,
        ...(launch.env && { env: launch.env }),
      },
    );
  } finally {
    closeSync(stderr);
  }
  let spawnFailed = false;
  let exited = false;
  child.on("error", () => {
    spawnFailed = true;
  });
  child.once("exit", () => {
    exited = true;
  });
  child.unref();
  const deadline = Date.now() + 30_000;
  let lockedBy: string | null = null;
  while (Date.now() < deadline) {
    if (spawnFailed) break;
    const connected = await readyCoordinator();
    if (connected) return connected;
    if (exited && lockedBy === null) {
      const reason = await startupReason(startLog);
      // Another host owns the data folder and may still be starting (a boot task at sign-in): wait.
      if (reason?.startsWith("A coordinator already")) lockedBy = reason;
      else if (reason) throw new StartupError(reason);
      else break;
    }
    await delay(200);
  }
  if (lockedBy) throw new StartupError(lockedBy);
  throw new Error(
    "The independent coordinator did not become ready. Check Node.js, data-directory access, and the background host status.",
  );
}

/** The reason a coordinator printed on its last line before exiting, if it marked it as owner-safe. */
async function startupReason(path: string) {
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      const length = Math.min(size, 4096);
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
      const line = buffer.toString("utf8", 0, bytesRead).trim().split(/\r?\n/).at(-1)?.trim() ?? "";
      return startupFailureReason(line);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
