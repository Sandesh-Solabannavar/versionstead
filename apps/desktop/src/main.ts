import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  protocol,
  session,
  screen,
  shell,
  Tray,
} from "electron";
import { fileURLToPath } from "node:url";
import { stat, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  coordinatorRequest,
  dataDir,
  ensureCoordinator,
  forwardRequest,
  pollCoordinator,
  releaseToAnnounce,
  readyCoordinator,
  recoverCoordinator,
  restartCoordinator,
  restartUpdatedCoordinator,
  disconnectedResponse,
  StartupError,
  startupFailureMessage,
  stopMonitoringDetail,
  usePackagedRuntime,
  summaryNotice,
  summaryToShow,
  webRoot,
  type CoordinatorPoll,
  type CoordinatorRuntime,
} from "./coordinator.js";
import { readWebFile, responseHeaders } from "@versionstead/server/web-files";
import { readRuntime } from "@versionstead/server/runtime";
import { ownAppImage } from "@versionstead/server/appimage";
import { externalApplicationUrl } from "./navigation.js";
import { keepDesktopLog } from "./log.js";
import { decodeAcceptedResponse } from "@versionstead/contracts/monitoring";
import {
  decodeActionRequest,
  decodeOpenProjectRequest,
  decodeRunActionRequest,
  decodeActionRun,
  decodeActionShell,
} from "@versionstead/contracts/project-settings";
import { openProject } from "./open-project.js";
import { ProjectActionRunner, projectActionShell } from "./project-actions.js";
import {
  decodeGlobalToolUpdateBatch,
  decodeGlobalToolUpdateBatchRequest,
  decodeGlobalToolUpdateBatchStatus,
  decodeGlobalToolUpdateHistory,
  decodeGlobalToolUpdateOutput,
  decodeGlobalToolUpdateRequest,
  decodeGlobalToolUpdateRun,
  decodeGlobalToolUpdateRuns,
} from "@versionstead/contracts/global-tool-updates";
import {
  currentUpdateItems,
  GlobalToolUpdateRunner,
  globalToolUpdateDependencies,
  previousVersionItem,
} from "./global-tool-updates.js";
import { readUpdateHistory, recordUpdate } from "./update-history.js";
import { runRemoteUpdates } from "./remote-updates.js";
import { AppUpdateController, createUpdater, relaunchAppImage } from "./app-updater.js";
import {
  decodeAppUpdateInstallResult,
  decodeAppUpdateState,
  decodeCommandItemChange,
  decodeCommandItemState,
  decodeLoginItemChange,
  decodeLoginItemState,
  desktopChannels,
  decodeWindowTheme,
  decodeShowShortcutChange,
  decodeShowShortcutState,
  decodeWindowPreferences,
  type WindowPreferences,
} from "@versionstead/contracts/desktop";
import {
  installCommand,
  launcherStatus,
  uninstallCommand,
  type LauncherContext,
} from "@versionstead/server/adapters/command-launcher";
import { commandOnLaunch, readCommandWanted, saveCommandWanted } from "./command-item.js";
import { changeLoginItem, readLoginItem, type LoginItemContext } from "./login-item.js";
import {
  applicationMenu,
  buildContextMenuTemplate,
  defaultWindowPreferences,
  initialWindowBounds,
  keypadZoomAction,
  loadWindowPreferences,
  applyShowShortcut,
  dockMenu,
  showShortcutAvailable,
  taskbarTasks,
  windowRoute,
  makeAltMenuTap,
  maximizedToSave,
  rendererRecovery,
  roundWindowBounds,
  saveWindowPreferences,
  launchAddressPath,
  secondInstanceAction,
  titleBarHeight,
  titleBarOptions,
  trayAttention,
  monitorIsOlder,
  notificationShown,
  staleMonitoringAdvice,
  trayCanRestart,
  quitWarning,
  showError,
  trayIconPixels,
  trayScan,
  traySignature,
  trayState,
  type TrayState,
  trayTooltip,
  windowBoundsFit,
  wireWindowReveal,
} from "./window.js";
import {
  appUserModelId,
  clearStaleGpuCachesSync,
  ShutdownStallGuard,
  ThemeSourceController,
  watchLinuxColorScheme,
} from "./startup.js";

// Before anything can fail: an installed app has no console, so its errors go to a file too.
keepDesktopLog(dataDir);
const smoke = !app.isPackaged && process.argv.includes("--smoke-test");
// A login entry starts the tray app without a window; launching it by hand still shows one.
const startHidden = process.argv.includes("--hidden");
export const loginContext = (): LoginItemContext => ({
  platform: process.platform,
  home: homedir(),
  env: process.env,
  executable: ownAppImage() ?? process.execPath,
  appPath: app.getAppPath(),
  packaged: app.isPackaged,
  app,
});
// The installed app owns the `versionstead` command; a checkout has nothing to manage.
const commandAvailable = () => app.isPackaged;
const commandContext = (): LauncherContext => ({
  platform: process.platform,
  home: homedir(),
  env: process.env,
  node: ownAppImage() ?? process.execPath,
  entry: join(app.getAppPath(), "scripts", "versionstead.mjs"),
  electron: true,
  appImage: ownAppImage() !== null,
  out: () => {},
});
const commandState = async () =>
  decodeCommandItemState({
    available: commandAvailable(),
    status: commandAvailable() ? await launcherStatus(commandContext()) : "absent",
  });
export let runtime: CoordinatorRuntime | null = null;
export let window: BrowserWindow | null = null;
export let tray: Tray | null = null;
// Set once the protocol handler and first window exist.
let started = false;
let monitoringStopped = false;
/** Why monitoring could not be reached at launch, for the window's banner; null once it answers. */
let startupProblem: string | null = null;
let quitting = false;
let polling = false;
// The last good tray poll; the full snapshot is read again only when its revision changes.
let lastPoll: CoordinatorPoll | null = null;
let notificationTimer: ReturnType<typeof setInterval> | undefined;
const presented = new Set<string>();
const pendingReceipts = new Set<string>();
// Pages and assets the window asked for, kept only for the smoke check.
export const requestedFiles = new Set<string>();
const notifications = new Map<string, Notification>();
export const projectActionRunner = new ProjectActionRunner();
export const globalToolUpdateRunner = new GlobalToolUpdateRunner({
  ...globalToolUpdateDependencies,
  record: (entry) => recordUpdate(app.getPath("userData"), entry),
  refresh: async () => {
    const connected = await readyCoordinator();
    if (!connected) throw new Error("Monitoring is unavailable.");
    const response = await coordinatorRequest(connected.runtime, "/api/scans", {
      method: "POST",
      body: JSON.stringify({ target: "pc" }),
    });
    if (!response.ok) throw new Error("The PC rescan could not start.");
    decodeAcceptedResponse(await response.json());
  },
});
// Ends the remote update loop on quit; a start that still arrives is refused by the closing runner.
const remoteUpdates = new AbortController();
// The closing work a quit and an update install share; before-quit holds the quit until it settles.
let closingActions: Promise<void> | null = null;
let closingSettled = false;
let notificationRuntimePid: number | null = null;
let windowPreferences: WindowPreferences = defaultWindowPreferences;
let windowPreferencesLoaded = false;
let persistWindowBounds = true;
let preferencesWrite: Promise<void> = Promise.resolve();
let preferencesTimer: ReturnType<typeof setTimeout> | undefined;
let lastTraySignature: string | null = null;
let pendingSecondInstance: "show" | null = null;
// The page a `versionstead://open/...` launch asked for before the first window existed.
let pendingPath: string | null = null;
let linuxThemeWatcher: { stop: () => void } | null = null;
const stopLinuxThemeWatcher = () => {
  linuxThemeWatcher?.stop();
  linuxThemeWatcher = null;
};
const shutdownStall = new ShutdownStallGuard();
const themeController = new ThemeSourceController("system", (effective) => {
  nativeTheme.themeSource = effective;
  syncWindowAppearance();
});

export function captureWindowPreferences() {
  if (!window || window.isDestroyed()) return;
  try {
    windowPreferences = decodeWindowPreferences({
      ...windowPreferences,
      bounds: persistWindowBounds
        ? roundWindowBounds(window.getNormalBounds())
        : windowPreferences.bounds,
      maximized: maximizedToSave(window, windowPreferences.maximized),
    });
  } catch {
    /* Ignore transient/undersized geometry, including the narrow smoke viewport. */
  }
}
export function persistWindowPreferences() {
  const value = windowPreferences;
  preferencesWrite = preferencesWrite
    .catch(() => {})
    .then(() => saveWindowPreferences(app.getPath("userData"), value));
  return preferencesWrite;
}
function closeActions(): Promise<void> {
  closingActions ??= (() => {
    if (preferencesTimer) clearTimeout(preferencesTimer);
    if (windowPreferencesLoaded) captureWindowPreferences();
    remoteUpdates.abort();
    return Promise.all([
      projectActionRunner.close(),
      globalToolUpdateRunner.close(),
      windowPreferencesLoaded
        ? persistWindowPreferences().catch(() =>
            console.error("Window preferences could not be saved."),
          )
        : Promise.resolve(),
    ])
      .then(() => undefined)
      .finally(() => {
        closingSettled = true;
      });
  })();
  return closingActions;
}
function scheduleWindowPreferences() {
  if (preferencesTimer) clearTimeout(preferencesTimer);
  preferencesTimer = setTimeout(() => {
    captureWindowPreferences();
    void persistWindowPreferences().catch(() =>
      console.error("Window preferences could not be saved."),
    );
  }, 250);
}
function syncWindowAppearance() {
  if (!window || window.isDestroyed()) return;
  window.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#0c0c0c" : "#f8f8fa");
  const overlay = titleBarOptions(nativeTheme.shouldUseDarkColors).titleBarOverlay;
  if (overlay && typeof overlay === "object") window.setTitleBarOverlay(overlay);
}

app.setName("Versionstead");
app.setAppUserModelId(appUserModelId(app.isPackaged));
if (app.isPackaged) usePackagedRuntime();
if (process.env.VERSIONSTEAD_USER_DATA) app.setPath("userData", process.env.VERSIONSTEAD_USER_DATA);
app.enableSandbox();
protocol.registerSchemesAsPrivileged([
  {
    scheme: "versionstead",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      codeCache: true,
    },
  },
]);

function trustedLocation(value: string) {
  try {
    const target = new URL(value);
    return target.protocol === "versionstead:" && target.host === "app";
  } catch {
    return false;
  }
}

export async function showWindow(path = "/", always = false) {
  // During startup the first window is about to appear; never load early or create a second one.
  if (!started) return;
  const created = !window || window.isDestroyed();
  if (created) await createWindow(!smoke, path);
  if (!window) return;
  // A plain "show" keeps the page that is open; an address names its page, the first one included.
  // The running app is told to go there, so a reload does not throw away what the owner was doing.
  const contents = window.webContents;
  const route = created
    ? "keep"
    : windowRoute(path, always, !contents.isLoading() && trustedLocation(contents.getURL()));
  if (route === "send") contents.send(desktopChannels.navigate, path);
  else if (route === "load") await window.loadURL(`versionstead://app${path}`);
  if (window.isMinimized()) window.restore();
  window.show();
  if (process.platform === "darwin") app.focus({ steal: true });
  window.focus();
}

let rendererCrashes: number[] = [];
async function createWindow(show = !smoke, initialPath = "/") {
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  // If saved bounds belong to an unplugged display, keep them until the owner moves or resizes.
  persistWindowBounds =
    windowPreferences.bounds === null || windowBoundsFit(windowPreferences.bounds, displays);
  window = new BrowserWindow({
    ...initialWindowBounds(windowPreferences, displays),
    ...titleBarOptions(nativeTheme.shouldUseDarkColors),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0c0c0c" : "#f8f8fa",
    minWidth: 680,
    minHeight: 520,
    title: "Versionstead",
    icon: trayIcon(),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
    },
  });
  const currentWindow = window;
  wireWindowReveal(currentWindow, windowPreferences.maximized, show, () => {
    if (!currentWindow.isDestroyed() && !smoke) {
      currentWindow.webContents.setBackgroundThrottling(true);
    }
  });
  const altMenuTap = makeAltMenuTap(() => {
    if (!currentWindow.isDestroyed()) {
      Menu.getApplicationMenu()?.popup({ window: currentWindow, x: 12, y: titleBarHeight });
    }
  });
  currentWindow.on("blur", () => altMenuTap.reset());
  currentWindow.webContents.on("before-input-event", (event, input) => {
    const zoom = keypadZoomAction(input);
    if (zoom) {
      event.preventDefault();
      altMenuTap.disarm();
      const level = currentWindow.webContents.getZoomLevel();
      const next =
        zoom === "resetZoom"
          ? 0
          : Math.max(-5, Math.min(5, level + (zoom === "zoomIn" ? 0.5 : -0.5)));
      currentWindow.webContents.setZoomLevel(next);
      return;
    }
    if (process.platform !== "darwin") {
      altMenuTap.onKey(input);
    }
  });
  currentWindow.webContents.on("context-menu", (event, params) => {
    event.preventDefault();
    altMenuTap.disarm();
    if (currentWindow.isDestroyed()) return;
    const template = buildContextMenuTemplate(params, {
      replaceMisspelling: (suggestion) => {
        if (!currentWindow.isDestroyed()) currentWindow.webContents.replaceMisspelling(suggestion);
      },
      copyText: (text) => clipboard.writeText(text),
    });
    Menu.buildFromTemplate(template).popup({ window: currentWindow });
  });
  const noteBoundsChange = () => {
    if (window && !window.isDestroyed() && !window.isMaximized() && !window.isMinimized())
      persistWindowBounds = true;
    scheduleWindowPreferences();
  };
  window.on("move", noteBoundsChange);
  window.on("resize", noteBoundsChange);
  window.on("maximize", scheduleWindowPreferences);
  window.on("unmaximize", scheduleWindowPreferences);
  window.webContents.setWindowOpenHandler(({ url }) => {
    const destination = externalApplicationUrl(url);
    if (destination && window && trustedLocation(window.webContents.getURL())) {
      void shell.openExternal(destination).catch(() => {
        showError(dialog, "The link could not open. Check your default browser and retry.");
      });
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!trustedLocation(url)) event.preventDefault();
  });
  window.webContents.on("render-process-gone", (_event, { reason }) => {
    if (quitting || !window) return;
    const now = performance.now();
    const recovery = rendererRecovery(reason, rendererCrashes, now);
    if (recovery === "ignore") return;
    console.error(`Renderer process ended: ${reason}`);
    if (recovery === "reload") {
      rendererCrashes.push(now);
      window.webContents.reload();
    } else {
      rendererCrashes = [];
      window.destroy();
      // Async: a modal error box would block the main process, and with it the tray.
      void dialog.showMessageBox({
        type: "warning",
        title: "Versionstead",
        message: "The Versionstead window stopped working and was closed.",
        detail: "Open it again from the tray icon. Monitoring keeps running.",
      });
    }
  });
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      window?.hide();
    }
  });
  window.on("closed", () => {
    window = null;
  });
  await window.loadURL(`versionstead://app${initialPath}`);
}

export function trayIcon(state?: TrayState) {
  return nativeImage.createFromBitmap(trayIconPixels(state), {
    width: 32,
    height: 32,
    // macOS shows the 32 px bitmap at 2x: the 16 pt menu-bar size.
    scaleFactor: process.platform === "darwin" ? 2 : 1,
  });
}

// A failed page load (for example one superseded by another navigation) never quits the tray UI.
function reopenFailed() {
  console.error("The Versionstead window could not finish loading.");
  void showWindow().catch(() => console.error("The Versionstead window could not be shown."));
}

/** The tray's Start and Restart monitoring failure: a StartupError's own message, else the generic advice. */
function showStartupFailure(verb: "start" | "restart") {
  return (error: unknown) => {
    showError(
      dialog,
      error instanceof StartupError
        ? error.message
        : `Monitoring could not ${verb}. Check Node.js 24 and the background host status, then retry. Saved evidence is retained.`,
    );
  };
}

/**
 * How many packages are to fix, on the app's own icon: the dock on macOS and launchers that take a
 * count on Linux, and a dot on the Windows taskbar button, which takes a picture and its description
 * instead of a number. Each is best effort: the tray and the window say the same.
 */
function showBadge(fixable: number) {
  if (process.platform !== "win32") app.setBadgeCount(fixable);
  else if (window && !window.isDestroyed())
    window.setOverlayIcon(
      fixable ? trayIcon("attention").crop({ x: 17, y: 17, width: 15, height: 15 }) : null,
      fixable ? `${fixable} to fix` : "",
    );
}

async function updateTray() {
  // Only a running project command needs the project actions, which take a snapshot read.
  const reconcile = projectActionRunner.active;
  const connected = await pollCoordinator(lastPoll, reconcile);
  if (connected) {
    lastPoll = connected;
    startupProblem = null;
    if (reconcile && connected.projects) await projectActionRunner.reconcile(connected.projects);
  } else
    void recoverCoordinator(monitoringStopped)
      .then((recovered) => recovered && updateTray())
      .catch(() => console.error("Monitoring stopped unexpectedly and could not restart."));
  runtime = connected?.runtime ?? null;
  const paused = connected?.settings.paused ?? false;
  const attention = connected?.attention ?? null;
  const counts = trayAttention(attention);
  const release = connected?.appRelease?.version ?? null;
  const scan = trayScan(connected?.scan ?? null, connected?.lastScanAt ?? null);
  const signature = traySignature(runtime, paused, attention, release, scan);
  // At every poll, so a window opened since the last one gets its dot. A monitor that cannot be
  // reached leaves the last count: clearing it would read as nothing to fix.
  if (connected) showBadge(attention?.fixable ?? 0);
  if (tray && signature !== lastTraySignature) {
    lastTraySignature = signature;
    tray.setToolTip(
      trayTooltip(Boolean(connected), paused, attention, Boolean(connected?.scan?.active)),
    );
    tray.setImage(trayIcon(trayState(Boolean(connected), paused, attention)));
    tray.setContextMenu(
      Menu.buildFromTemplate([
        // Some Linux trays show no tooltip, so the menu says it too.
        ...(counts
          ? [{ label: counts, click: () => void showWindow("/?filter=all").catch(reopenFailed) }]
          : []),
        ...(release ? [{ label: `Versionstead ${release} is available`, click: showUpdates }] : []),
        ...(scan.line ? [{ label: scan.line, enabled: false }] : []),
        {
          label: "Open Versionstead",
          click: () => {
            void showWindow().catch(reopenFailed);
          },
        },
        {
          label: "Scan now",
          enabled: Boolean(runtime),
          click: () => {
            void action("/api/scans", "POST", { target: "all" });
          },
        },
        // Shown only while a scan runs; greyed once it writes its evidence and cannot be stopped.
        ...(connected?.scan?.active
          ? [
              {
                label: "Cancel scan",
                enabled: scan.cancel !== null,
                click: () => {
                  void action("/api/scans/cancel", "POST", { scanId: scan.cancel });
                },
              },
            ]
          : []),
        {
          label: paused ? "Resume scans" : "Pause scans",
          enabled: Boolean(runtime),
          click: () => {
            void action("/api/settings", "PATCH", { paused: !paused });
          },
        },
        { type: "separator" },
        {
          label: "Start monitoring",
          enabled: !runtime,
          click: () => {
            monitoringStopped = false;
            void ensureCoordinator()
              .then(() => updateTray())
              .catch(showStartupFailure("start"));
          },
        },
        {
          label: "Restart monitoring",
          enabled: trayCanRestart(runtime),
          click: () => {
            monitoringStopped = false;
            void restartCoordinator()
              .then(() => updateTray())
              .catch(showStartupFailure("restart"));
          },
        },
        {
          label: "Stop monitoring",
          enabled: Boolean(runtime),
          click: () => {
            void stopMonitoring();
          },
        },
        { label: "Quit Versionstead UI", click: () => void quitWhenAsked() },
      ]),
    );
  }
  return connected;
}

async function action(path: string, method: string, body?: unknown) {
  try {
    if (!runtime) throw new Error("Coordinator disconnected");
    const response = await coordinatorRequest(runtime, path, {
      method,
      ...(body === undefined
        ? method === "POST"
          ? { body: "{}" }
          : {}
        : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error("Coordinator rejected the action");
    await updateTray();
  } catch {
    showError(
      dialog,
      "The action could not be completed. Open Background monitoring to inspect the current connection and retry.",
    );
  }
}

/**
 * The owner's Quit. Asked only here: a signal, the end of the session and the installer's --quit
 * must not wait for an answer nobody is there to give.
 */
async function quitWhenAsked() {
  const warning = quitWarning(globalToolUpdateRunner.active, projectActionRunner.active);
  if (warning) {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      buttons: ["Keep running", "Quit anyway"],
      defaultId: 0,
      cancelId: 0,
      title: "Quit Versionstead?",
      ...warning,
    });
    if (response !== 1) return;
  }
  app.quit();
}

async function stopMonitoring() {
  if (!runtime) return;
  const result = await dialog.showMessageBox({
    type: "question",
    buttons: ["Keep monitoring", "Stop monitoring"],
    defaultId: 0,
    cancelId: 0,
    title: "Stop background monitoring?",
    message:
      "This stops the coordinator. Closing or quitting the interface normally keeps monitoring running.",
    detail: stopMonitoringDetail(runtime.host),
  });
  if (result.response === 1) {
    monitoringStopped = true;
    await action("/api/shutdown", "POST");
  }
}

/** Opens the window with the update drawer, which the page shows for the `#updates` address. */
const showUpdates = () =>
  void (async () => {
    if (!window || window.isDestroyed()) return showWindow("/#updates");
    await showWindow();
    // On the home page this changes the address inside the page, which listens for it. Electron 44
    // rejects such a load although the address changed, so the rejection says nothing here.
    await window.loadURL("versionstead://app/#updates").catch(() => {});
  })().catch(reopenFailed);
// Kept so the notification is not collected before it is clicked.
let releaseNotice: Notification | null = null;
let testNotice: Notification | null = null;
// shortcut: a release is announced again after each start of the app, keep the version on disk if that nags.
let announcedRelease: string | null = null;

async function pollNotifications() {
  if (polling || quitting) return;
  polling = true;
  try {
    const connected = await updateTray();
    if (!connected || smoke || !Notification.isSupported()) return;
    if (notificationRuntimePid !== connected.runtime.pid) {
      presented.clear();
      pendingReceipts.clear();
      notifications.clear();
      notificationRuntimePid = connected.runtime.pid;
    }
    for (const id of pendingReceipts) await acknowledgeSummary(connected.runtime, id);
    if (!connected.settings.notifyNewFindings) return;
    const release = releaseToAnnounce(connected.appRelease, announcedRelease);
    if (release) {
      announcedRelease = release;
      releaseNotice = new Notification({
        id: "versionstead-release",
        groupId: "monitoring",
        title: `Versionstead ${release} is available`,
        body: "Open Versionstead to download it, or to skip this version.",
        icon: trayIcon(),
        silent: true,
      });
      releaseNotice.once("click", showUpdates);
      releaseNotice.show();
    }
    // Quiet hours hold the native notification until they end; the in-app summary is unaffected.
    const summary = summaryToShow(
      connected.notificationSummary,
      (id) => presented.has(id) || notifications.has(id),
    );
    if (!summary) return;
    notifications.clear();
    const notice = summaryNotice(summary);
    const notification = new Notification({
      id: "versionstead-summary",
      groupId: "monitoring",
      title: summary.title,
      body: summary.body,
      icon: trayIcon(),
      silent: notice.silent,
      urgency: notice.urgency,
    });
    notifications.set(summary.id, notification);
    notification.once("show", () => {
      if (window && !window.isDestroyed() && trustedLocation(window.webContents.getURL()))
        window.webContents.send(desktopChannels.notificationSummary, summary);
      presented.add(summary.id);
      pendingReceipts.add(summary.id);
      if (presented.size > 200) presented.delete(presented.values().next().value!);
      void acknowledgeSummary(connected.runtime, summary.id).catch(() => {});
    });
    notification.once("failed", () => notifications.delete(summary.id));
    notification.once("close", () => notifications.delete(summary.id));
    notification.once("click", () => {
      void showWindow(notice.path).catch(reopenFailed);
    });
    notification.show();
  } catch {
    // Retain pending notifications and cached renderer evidence through disconnections.
  } finally {
    polling = false;
  }
}

async function acknowledgeSummary(coordinator: CoordinatorRuntime, id: string) {
  const response = await coordinatorRequest(coordinator, "/api/notifications/summary/ack", {
    method: "POST",
    body: JSON.stringify({ summaryId: id }),
  });
  if (!response.ok) {
    // A resolved summary or restarted coordinator no longer needs a retry.
    if (response.status === 400) pendingReceipts.delete(id);
    else throw new Error("Notification receipt could not be saved");
    return;
  }
  decodeAcceptedResponse(await response.json());
  pendingReceipts.delete(id);
}

function fail(error: unknown) {
  // Routine logs must not print private discovery tokens or selected filesystem paths.
  const message = startupFailureMessage(error);
  console.error(message);
  // A launch from Explorer, Finder or the Dock has no visible console, so startup failures are shown.
  if (smoke)
    console.error(
      `Desktop smoke diagnostic: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  // The one box that waits on purpose: the app exits right after, which would close any other kind.
  else if (!started) dialog.showErrorBox("Versionstead", message);
  stopLinuxThemeWatcher();
  app.exit(1);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else if (process.argv.includes("--quit")) {
  // The installer's --quit with no tray running: nothing to close, so start nothing.
  app.exit(0);
} else {
  // Only the lock-holding instance may clear Chromium GPU caches for this userData profile.
  clearStaleGpuCachesSync(app.getPath("userData"), process.versions.electron);
  app.on("second-instance", (_event, argv) => {
    // An address only chooses a page, and is read before --quit and --hidden so it cannot carry them.
    const path = launchAddressPath(argv);
    if (path) {
      if (started) void showWindow(path, true).catch(reopenFailed);
      else pendingPath = path;
      return;
    }
    const launchAction = secondInstanceAction(argv);
    if (launchAction === "quit") app.quit();
    else if (launchAction === "show") {
      if (started) void showWindow().catch(reopenFailed);
      else pendingSecondInstance = "show";
    }
  });
  app.on("activate", () => {
    void showWindow().catch(reopenFailed);
  });
  app.on("window-all-closed", () => {});
  if (process.platform !== "win32") {
    const handleSignal = () => {
      if (!closingSettled && closingActions && shutdownStall.shouldForceExit()) {
        console.error("Desktop shutdown stalled; exiting.");
        stopLinuxThemeWatcher();
        app.exit(0);
        return;
      }
      app.quit();
    };
    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
  }
  app.on("before-quit", (event) => {
    if (!closingSettled) {
      event.preventDefault();
      if (shutdownStall.shouldForceExit()) {
        console.error("Desktop shutdown stalled; exiting.");
        stopLinuxThemeWatcher();
        app.exit(0);
        return;
      }
      void closeActions()
        .then(() => app.quit())
        .catch(fail);
      return;
    }
    quitting = true;
    if (notificationTimer) clearInterval(notificationTimer);
    stopLinuxThemeWatcher();
    lastTraySignature = null;
    tray?.destroy();
    // The independent coordinator intentionally outlives the user-session client.
  });
  app.on("quit", stopLinuxThemeWatcher);
  void app
    .whenReady()
    .then(async () => {
      Menu.setApplicationMenu(
        Menu.buildFromTemplate(applicationMenu(undefined, undefined, () => void quitWhenAsked())),
      );
      // Read before anything saves window-settings.json: its absence is what marks a fresh install.
      const firstLaunch = !existsSync(join(app.getPath("userData"), "window-settings.json"));
      windowPreferences = await loadWindowPreferences(app.getPath("userData"));
      windowPreferencesLoaded = true;
      await projectActionRunner.keep(app.getPath("userData"));
      // The owner's shortcut from any app, and the taskbar's and Dock's own entries for the pages.
      const showShortcut = () =>
        decodeShowShortcutState(
          applyShowShortcut(
            globalShortcut,
            windowPreferences.showShortcut === true,
            showShortcutAvailable(process.platform, process.env),
            () => void showWindow().catch(reopenFailed),
          ),
        );
      if (windowPreferences.showShortcut) showShortcut();
      app.once("will-quit", () => globalShortcut.unregisterAll());
      if (process.platform === "win32" && app.isPackaged)
        app.setUserTasks(taskbarTasks(process.execPath));
      app.dock?.setMenu(
        Menu.buildFromTemplate(dockMenu((path) => void showWindow(path, true).catch(reopenFailed))),
      );
      if (commandAvailable())
        void (async () => {
          const directory = app.getPath("userData");
          const launch = commandOnLaunch({
            wanted: await readCommandWanted(directory),
            firstLaunch,
            status: await launcherStatus(commandContext()),
          });
          if (launch.wanted !== null) await saveCommandWanted(directory, launch.wanted);
          if (launch.install) await installCommand(commandContext());
        })().catch(() => console.error("The versionstead command could not be installed."));
      themeController.setSource(windowPreferences.theme);
      nativeTheme.on("updated", syncWindowAppearance);
      if (process.platform === "linux" && !smoke) {
        linuxThemeWatcher = watchLinuxColorScheme((scheme) => {
          themeController.setSystemScheme(scheme);
        });
      }
      if (smoke) console.log("Desktop smoke: native ready");
      // Copy buttons write plain text from the app's own pages; every other permission stays denied.
      const clipboardWrite = (permission: string, origin: string) =>
        permission === "clipboard-sanitized-write" && trustedLocation(origin);
      session.defaultSession.setPermissionRequestHandler(
        (_webContents, permission, callback, details) =>
          callback(clipboardWrite(permission, details.requestingUrl)),
      );
      session.defaultSession.setPermissionCheckHandler(
        (_webContents, permission, requestingOrigin) =>
          clipboardWrite(permission, requestingOrigin),
      );
      ipcMain.handle(desktopChannels.selectProjectDirectory, async (event) => {
        if (
          !window ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          !trustedLocation(event.senderFrame.url)
        )
          throw new Error("Unauthorized directory request");
        const selected = await dialog.showOpenDialog(window, {
          title: "Select a folder",
          properties: ["openDirectory"],
        });
        const path = selected.filePaths[0];
        if (selected.canceled || !path) return null;
        if (!isAbsolute(path) || !(await stat(path)).isDirectory())
          throw new Error("Select an existing directory");
        return realpath(path);
      });
      const assertActionSender = (event: Electron.IpcMainInvokeEvent) => {
        if (
          !window ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          !trustedLocation(event.senderFrame.url)
        )
          throw new Error("Unauthorized desktop request");
      };
      ipcMain.handle(desktopChannels.windowTheme, async (event, input: unknown) => {
        assertActionSender(event);
        const theme = decodeWindowTheme(input);
        windowPreferences = { ...windowPreferences, theme };
        themeController.setSource(theme);
        await persistWindowPreferences();
      });
      ipcMain.handle(desktopChannels.loginItem, async (event) => {
        assertActionSender(event);
        return decodeLoginItemState(await readLoginItem(loginContext()));
      });
      ipcMain.handle(desktopChannels.loginItemSet, async (event, input: unknown) => {
        assertActionSender(event);
        return decodeLoginItemState(
          await changeLoginItem(loginContext(), decodeLoginItemChange(input)),
        );
      });
      ipcMain.handle(desktopChannels.showShortcut, (event) => {
        assertActionSender(event);
        return showShortcut();
      });
      ipcMain.handle(desktopChannels.showShortcutSet, async (event, input: unknown) => {
        assertActionSender(event);
        windowPreferences = { ...windowPreferences, showShortcut: decodeShowShortcutChange(input) };
        await persistWindowPreferences();
        return showShortcut();
      });
      ipcMain.handle(desktopChannels.commandItem, async (event) => {
        assertActionSender(event);
        return commandState();
      });
      ipcMain.handle(desktopChannels.openLogsFolder, async (event) => {
        assertActionSender(event);
        // openPath answers with the reason it failed, which can name the path.
        if (await shell.openPath(join(dataDir, "logs")))
          throw new Error("The logs folder could not be opened.");
      });
      // AppRun passes --no-sandbox where the system blocks user namespaces (Ubuntu 24.04 and newer).
      ipcMain.handle(desktopChannels.windowSandbox, (event) => {
        assertActionSender(event);
        return !app.commandLine.hasSwitch("no-sandbox");
      });
      ipcMain.handle(desktopChannels.testNotification, async (event) => {
        assertActionSender(event);
        if (!Notification.isSupported())
          throw new Error("This system does not show desktop notifications.");
        // Asked for by hand, so quiet hours and Notify about do not hold it.
        testNotice = new Notification({
          id: "versionstead-test",
          groupId: "monitoring",
          title: "Versionstead test notification",
          body: "New findings are announced like this.",
          icon: trayIcon(),
          silent: true,
        });
        await notificationShown(testNotice);
      });
      ipcMain.handle(desktopChannels.commandItemSet, async (event, input: unknown) => {
        assertActionSender(event);
        const install = decodeCommandItemChange(input);
        if (!commandAvailable()) throw new Error("The versionstead command is not available here.");
        try {
          await saveCommandWanted(app.getPath("userData"), install);
          if (install) await installCommand(commandContext());
          else if ((await launcherStatus(commandContext())) === "this")
            await uninstallCommand(commandContext());
        } catch {
          throw new Error("The versionstead command could not be changed.");
        }
        return commandState();
      });
      const appUpdates = new AppUpdateController({
        updater: await createUpdater().catch(() => {
          console.error("The app updater could not be loaded.");
          return null;
        }),
        userDataDir: app.getPath("userData"),
        currentVersion: app.getVersion(),
        toolUpdateActive: () => globalToolUpdateRunner.active,
        commandActive: () => projectActionRunner.active,
        closeActions,
        // The closing work has already run, so this quit goes straight through before-quit.
        restart: () => {
          const appImage = ownAppImage();
          if (appImage) relaunchAppImage(appImage);
          else app.relaunch();
          app.quit();
        },
        publish: (state) => {
          if (window && !window.isDestroyed() && trustedLocation(window.webContents.getURL()))
            window.webContents.send(desktopChannels.appUpdateState, state);
        },
      });
      const updated = await appUpdates.checkInstallRecord();
      app.once("will-quit", () => appUpdates.dispose());
      ipcMain.handle(desktopChannels.appUpdate, (event) => {
        assertActionSender(event);
        return decodeAppUpdateState(appUpdates.read());
      });
      ipcMain.handle(desktopChannels.appUpdateDownload, async (event) => {
        assertActionSender(event);
        return decodeAppUpdateState(await appUpdates.download());
      });
      ipcMain.handle(desktopChannels.appUpdateCancel, (event) => {
        assertActionSender(event);
        return decodeAppUpdateState(appUpdates.cancel());
      });
      ipcMain.handle(desktopChannels.appUpdateInstall, async (event) => {
        assertActionSender(event);
        return decodeAppUpdateInstallResult(await appUpdates.install());
      });
      for (const [operation, channel] of [
        ["start", desktopChannels.globalToolUpdateStart],
        ["command", desktopChannels.globalToolUpdateCommand],
      ] as const)
        ipcMain.handle(channel, async (event, input: unknown) => {
          assertActionSender(event);
          const request = decodeGlobalToolUpdateRequest(input);
          const item = currentUpdateItems((await readyCoordinator())?.snapshot ?? null, [
            request,
          ])[0]!;
          return operation === "command"
            ? (await globalToolUpdateDependencies.resolve(item)).command
            : decodeGlobalToolUpdateRun(globalToolUpdateRunner.start(item));
        });
      ipcMain.handle(desktopChannels.globalToolUpdateAll, async (event, input: unknown) => {
        assertActionSender(event);
        const { items } = decodeGlobalToolUpdateBatchRequest(input);
        // Every package is checked against the current evidence before any of them starts.
        return decodeGlobalToolUpdateBatch(
          globalToolUpdateRunner.startAll(
            currentUpdateItems((await readyCoordinator())?.snapshot ?? null, items),
          ),
        );
      });
      for (const [operation, channel] of [
        ["stop", desktopChannels.globalToolUpdateStop],
        ["batch", desktopChannels.globalToolUpdateBatch],
      ] as const)
        ipcMain.handle(channel, (event) => {
          assertActionSender(event);
          return decodeGlobalToolUpdateBatchStatus(
            operation === "stop"
              ? globalToolUpdateRunner.stopAll()
              : globalToolUpdateRunner.readBatch(),
          );
        });
      ipcMain.handle(desktopChannels.globalToolUpdateStatus, (event) => {
        assertActionSender(event);
        return decodeGlobalToolUpdateRuns(globalToolUpdateRunner.read());
      });
      ipcMain.handle(desktopChannels.globalToolUpdateOutput, (event, input: unknown) => {
        assertActionSender(event);
        return decodeGlobalToolUpdateOutput(
          typeof input === "string" ? globalToolUpdateRunner.readOutput(input) : null,
        );
      });
      ipcMain.handle(desktopChannels.globalToolUpdateHistory, async (event) => {
        assertActionSender(event);
        return decodeGlobalToolUpdateHistory(await readUpdateHistory(app.getPath("userData")));
      });
      ipcMain.handle(desktopChannels.globalToolUpdateBack, async (event, input: unknown) => {
        assertActionSender(event);
        const request = decodeGlobalToolUpdateRequest(input);
        // The version asked for must be the one this app's own record says the last update replaced.
        return decodeGlobalToolUpdateRun(
          globalToolUpdateRunner.start(
            previousVersionItem(
              (await readyCoordinator())?.snapshot ?? null,
              request,
              await readUpdateHistory(app.getPath("userData")),
            ),
            true,
          ),
        );
      });
      ipcMain.handle(desktopChannels.runProjectAction, async (event, input: unknown) => {
        assertActionSender(event);
        let request;
        try {
          request = decodeRunActionRequest(input);
        } catch {
          throw new Error("Invalid project action request.");
        }
        const { projectId, actionId, expectedCommand } = request;
        const connected = await readyCoordinator();
        const project = connected?.snapshot.projects.find((p) => p.id === projectId);
        if (!project) throw new Error("This selected project is unavailable. Refresh and retry.");
        if (project.actions?.find((a) => a.id === actionId)?.command !== expectedCommand)
          throw new Error("This command changed. Refresh and review it before running.");
        return decodeActionRun(await projectActionRunner.start(project, actionId));
      });
      ipcMain.handle(desktopChannels.openProject, async (event, input: unknown) => {
        assertActionSender(event);
        const { projectId, target, app: chosen } = decodeOpenProjectRequest(input);
        const connected = await readyCoordinator();
        const project = connected?.snapshot.projects.find((p) => p.id === projectId);
        if (!project) throw new Error("This selected project is unavailable. Refresh and retry.");
        await openProject(project, target, shell, process.platform, chosen);
      });
      ipcMain.handle(desktopChannels.projectActionShell, async (event) => {
        assertActionSender(event);
        return decodeActionShell(await projectActionShell());
      });
      for (const [operation, channel] of [
        ["status", desktopChannels.projectActionStatus],
        ["stop", desktopChannels.projectActionStop],
      ] as const)
        ipcMain.handle(channel, async (event, id: unknown) => {
          assertActionSender(event);
          if (operation === "status" && typeof id === "object" && id !== null) {
            let request;
            try {
              request = decodeActionRequest(id);
            } catch {
              throw new Error("Invalid project action status request.");
            }
            const latest = projectActionRunner.latest(request.projectId, request.actionId);
            return latest ? decodeActionRun(latest) : null;
          }
          if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
            throw new Error("Invalid command identifier.");
          return decodeActionRun(
            operation === "stop"
              ? await projectActionRunner.stop(id)
              : projectActionRunner.read(id),
          );
        });
      const appImage = ownAppImage();
      // A package upgrade (a new .deb, or an installer run by hand) leaves the old monitor running too.
      const older =
        app.isPackaged &&
        monitorIsOlder((await readyCoordinator())?.version ?? "", app.getVersion());
      if ((updated && appImage) || older)
        await restartUpdatedCoordinator(appImage).catch(async () => {
          const body = staleMonitoringAdvice((await readyCoordinator())?.runtime ?? null);
          if (body)
            new Notification({
              title: "Background monitoring still runs the previous version",
              body,
            }).show();
        });
      // Monitoring that cannot be reached must not close the app: the window opens and says why, the
      // tray offers Start monitoring, and the next poll connects once the coordinator answers.
      try {
        runtime = (await ensureCoordinator()).runtime;
      } catch (error) {
        if (smoke) throw error;
        startupProblem = startupFailureMessage(error);
        console.error(startupProblem);
      }
      if (smoke) console.log("Desktop smoke: coordinator ready");
      protocol.handle("versionstead", async (request) => {
        const url = new URL(request.url);
        const api = url.pathname.startsWith("/api/");
        if (
          !trustedLocation(request.url) ||
          !(api ? ["GET", "HEAD", "POST", "PATCH", "DELETE"] : ["GET", "HEAD"]).includes(
            request.method,
          )
        )
          return new Response("Forbidden", { status: 403 });
        // Pages and assets are this app's own build, read with the coordinator's allowlist and headers,
        // so a stopped coordinator never strands the window on an error page; only API calls go to it.
        if (!api) {
          if (smoke) requestedFiles.add(url.pathname);
          const found = await readWebFile(webRoot, url.pathname).catch(() => null);
          return new Response(found && request.method === "GET" ? found.content : null, {
            status: found ? 200 : 404,
            headers: {
              ...responseHeaders,
              ...(found ? { "Content-Type": found.contentType } : {}),
            },
          });
        }
        if (!runtime) runtime = (await readyCoordinator())?.runtime ?? null;
        if (!runtime) return disconnectedResponse(startupProblem);
        const removingProject =
          request.method === "DELETE"
            ? /^\/api\/projects\/([a-zA-Z0-9-]{1,100})$/.exec(url.pathname)?.[1]
            : undefined;
        if (removingProject) await projectActionRunner.stopProject(removingProject);
        const body =
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer();
        if (body && body.byteLength > 64 * 1024)
          return new Response("Request too large", { status: 413 });
        // Only the renderer's revision tag is forwarded; 304 and ETag pass back unchanged.
        const ifNoneMatch = request.headers.get("If-None-Match");
        const isEventStream = request.method === "GET" && url.pathname === "/api/events";
        const response = await forwardRequest(
          (target, init) => net.fetch(target, init),
          `${runtime.origin}${url.pathname}${url.search}`,
          {
            method: request.method,
            headers: {
              Authorization: `Bearer ${runtime.token}`,
              ...(body ? { "Content-Type": "application/json" } : {}),
              ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}),
              ...(isEventStream ? { Accept: "text/event-stream" } : {}),
            },
            ...(body ? { body } : {}),
          },
          request.signal,
          isEventStream ? null : 120_000,
        );
        if (!response) {
          runtime = null;
          return disconnectedResponse(null);
        }
        if (
          response.ok &&
          request.method === "PATCH" &&
          /^\/api\/projects\/[a-zA-Z0-9-]{1,100}$/.test(url.pathname)
        )
          await updateTray();
        return response;
      });
      tray = new Tray(trayIcon());
      lastTraySignature = null;
      tray.on("click", () => {
        void showWindow().catch(reopenFailed);
      });
      tray.on("double-click", () => {
        void showWindow().catch(reopenFailed);
      });
      await updateTray();
      // A failed start is shown even on a hidden launch, which has no other way to say so.
      // A launch with an address opens at its page, and shows the window even on a hidden start.
      const launchPath = launchAddressPath(process.argv);
      await createWindow(
        !smoke && (!startHidden || startupProblem !== null || launchPath !== null),
        launchPath ?? "/",
      );
      started = true;
      if (pendingPath) {
        const path = pendingPath;
        pendingPath = null;
        pendingSecondInstance = null;
        void showWindow(path, true).catch(reopenFailed);
      } else if (pendingSecondInstance === "show") {
        pendingSecondInstance = null;
        void showWindow().catch(reopenFailed);
      }
      if (smoke) console.log("Desktop smoke: renderer loaded");
      // Loaded only for smoke runs, so a normal launch never parses it.
      if (smoke) await (await import("./smoke.js")).runSmoke();
      else {
        powerMonitor.on("resume", () => {
          void pollNotifications();
        });
        await pollNotifications();
        notificationTimer = setInterval(() => {
          void pollNotifications();
        }, 30_000);
        void runRemoteUpdates({
          request: async (path, init) => {
            // Only the runtime: a full snapshot read on every poll and progress report is wasted work.
            const current = await readRuntime(dataDir);
            if (!current) throw new Error("Monitoring is unavailable.");
            return coordinatorRequest(current, path, init);
          },
          runner: globalToolUpdateRunner,
          app: appUpdates,
          commandActive: () => projectActionRunner.active,
          snapshot: async () => (await readyCoordinator())?.snapshot ?? null,
          notify: (clientLabel, kind) => {
            if (!Notification.isSupported()) return;
            new Notification({
              title: "Versionstead",
              body:
                kind === "app"
                  ? `Versionstead is updating, started from ${clientLabel}`
                  : `Updates started from ${clientLabel}`,
              icon: trayIcon(),
            }).show();
          },
          signal: remoteUpdates.signal,
        });
      }
    })
    .catch(fail);
}
