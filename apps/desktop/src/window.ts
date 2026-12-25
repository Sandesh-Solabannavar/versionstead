import { readFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  GlobalShortcut,
  MenuItemConstructorOptions,
  MessageBoxOptions,
  Task,
} from "electron";
import {
  decodeWindowPreferences,
  openAddressPath,
  type WindowBounds,
  type WindowPreferences,
} from "@versionstead/contracts/desktop";
import { versionAtLeast } from "@versionstead/contracts/attention";
import type { AttentionCounts, ScanProgress } from "@versionstead/contracts/monitoring";
import { writeFileAtomically } from "@versionstead/server/atomic-write";
import { externalApplicationUrl } from "./navigation.js";

export const defaultWindowPreferences: WindowPreferences = {
  theme: "system",
  bounds: null,
  maximized: false,
};
export const titleBarHeight = 40;
export function titleBarOptions(
  dark: boolean,
  platform = process.platform,
): BrowserWindowConstructorOptions {
  return platform === "darwin"
    ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 19 } }
    : {
        titleBarStyle: "hidden",
        titleBarOverlay: {
          color: "#01000000",
          height: titleBarHeight,
          symbolColor: dark ? "#f8fafc" : "#1f2937",
        },
      };
}
/** Role menus keep native editing, zoom, full-screen and close-window (hide to tray) shortcuts.
 * Reload and developer tools accelerators would override app shortcuts, so the full View menu
 * exists only with VERSIONSTEAD_DEVTOOLS=1. */
export function applicationMenu(
  platform = process.platform,
  devtools = process.env.VERSIONSTEAD_DEVTOOLS === "1",
  quit: () => void = () => {},
): MenuItemConstructorOptions[] {
  const view: MenuItemConstructorOptions = devtools
    ? { role: "viewMenu" }
    : {
        label: "View",
        submenu: [
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      };
  return platform === "darwin"
    ? [
        { role: "appMenu" },
        { role: "fileMenu" },
        { role: "editMenu" },
        view,
        { role: "windowMenu" },
      ]
    : [
        // The tray's Quit, for a desktop that shows no tray area. The menu bar is hidden until Alt,
        // so the shortcut is the part that is always there. macOS has Quit in its app menu.
        {
          label: "File",
          submenu: [{ label: "Quit Versionstead UI", accelerator: "Ctrl+Q", click: quit }],
        },
        { role: "editMenu" },
        view,
        { role: "windowMenu" },
      ];
}
/** Rounds fractional DPI coordinates returned by Electron so WindowBounds integer validation succeeds. */
export function roundWindowBounds(bounds: WindowBounds): WindowBounds {
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
}
// Windows 10/11 snapped windows extend ~7px past workArea for their invisible DWM resize frame.
const SNAP_EDGE_TOLERANCE = 16;
// shortcut: the displays are work areas, so a taskbar or dock on the edge between two monitors is a
// gap and a window across it still resets; pass full display bounds for that edge if owners ask.
export function windowBoundsFit(
  bounds: WindowBounds | null,
  displays: readonly WindowBounds[],
): boolean {
  if (!bounds) return false;
  // The window without the edge that may hang over must show in full, on one display or across
  // several: every cell of the grid that the displays' edges cut it into lies on one of them.
  const cuts = (from: number, to: number, edges: number[]) => [
    from,
    ...edges.filter((edge) => edge > from && edge < to).sort((a, b) => a - b),
    to,
  ];
  const xs = cuts(
    bounds.x + SNAP_EDGE_TOLERANCE,
    bounds.x + bounds.width - SNAP_EDGE_TOLERANCE,
    displays.flatMap((d) => [d.x, d.x + d.width]),
  );
  const ys = cuts(
    bounds.y + SNAP_EDGE_TOLERANCE,
    bounds.y + bounds.height - SNAP_EDGE_TOLERANCE,
    displays.flatMap((d) => [d.y, d.y + d.height]),
  );
  return xs.slice(1).every((right, i) =>
    ys.slice(1).every((bottom, j) => {
      const x = (xs[i]! + right) / 2;
      const y = (ys[j]! + bottom) / 2;
      return displays.some((d) => x >= d.x && x < d.x + d.width && y >= d.y && y < d.y + d.height);
    }),
  );
}
export function initialWindowBounds(
  preferences: WindowPreferences,
  displays: readonly WindowBounds[],
) {
  const b = preferences.bounds;
  return b && windowBoundsFit(b, displays) ? b : { width: 1280, height: 860 };
}
/** The page a launch asks for with a `versionstead://open/...` argument, wherever it sits among the others. */
export const launchAddressPath = (argv: readonly string[]): string | null =>
  argv.reduce<string | null>((found, word) => openAddressPath(word) ?? found, null);
/** A second launch: the installer's --quit closes the tray app, --hidden (a login start) shows nothing. */
export const secondInstanceAction = (argv: readonly string[]): "quit" | "show" | "none" =>
  argv.includes("--quit") ? "quit" : argv.includes("--hidden") ? "none" : "show";
/** BrowserWindow.maximize() also shows a hidden window, so a window that starts hidden (a login start)
 * is maximized by its own first show instead. */
export function restoreMaximized(
  window: Pick<BrowserWindow, "maximize" | "once">,
  maximized: boolean,
  show: boolean,
) {
  if (!maximized) return;
  if (show) window.maximize();
  else window.once("show", () => window.maximize());
}
/** The maximized choice to save. A hidden start that was never shown, or a minimized window
 * (whose isVisible() stays true on Windows while isMaximized() turns false), keeps the saved choice
 * instead of overwriting it with false. */
export const maximizedToSave = (
  window: Pick<BrowserWindow, "isMaximized" | "isVisible"> & { isMinimized?: () => boolean },
  saved: boolean,
) => window.isMaximized() || ((!window.isVisible() || window.isMinimized?.() === true) && saved);
export async function loadWindowPreferences(directory: string): Promise<WindowPreferences> {
  try {
    const file = join(directory, "window-settings.json");
    if ((await stat(file)).size > 4096) return defaultWindowPreferences;
    return decodeWindowPreferences(JSON.parse(await readFile(file, "utf8")));
  } catch {
    return defaultWindowPreferences;
  }
}
export async function saveWindowPreferences(directory: string, preferences: WindowPreferences) {
  const value = decodeWindowPreferences(preferences);
  await mkdir(directory, { recursive: true });
  await writeFileAtomically(join(directory, "window-settings.json"), JSON.stringify(value), {
    mode: 0o600,
  });
}

/** What to do when the window's renderer process ends: reload it, unless it ended cleanly or has
 * crashed 3 times in the last minute, when a fresh window (opened from the tray) is the next try. */
export function rendererRecovery(
  reason: string,
  recentCrashes: readonly number[],
  now: number,
): "ignore" | "reload" | "recreate" {
  if (reason === "clean-exit") return "ignore";
  return recentCrashes.filter((time) => now - time < 60_000).length < 3 ? "reload" : "recreate";
}

export interface KeyInputLike {
  readonly type: string;
  readonly key: string;
  readonly code: string;
  readonly control: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  readonly alt?: boolean;
  readonly isAutoRepeat: boolean;
}

/** A hidden title bar also hides the menu bar Alt would reveal off macOS, so a lone Alt tap opens
 * the application menu instead. Any other key held with Alt, before or during, is a chord. */
export function makeAltMenuTap(open: () => void) {
  const held = new Set<string>();
  let armedCode: string | null = null;
  return {
    onKey(input: KeyInputLike) {
      if (input.type === "keyDown") {
        if (input.isAutoRepeat) {
          held.add(input.code);
          if (input.code !== armedCode) armedCode = null;
          return;
        }
        const loneAlt =
          input.key === "Alt" && held.size === 0 && !input.control && !input.shift && !input.meta;
        armedCode = loneAlt ? input.code : null;
        held.add(input.code);
        return;
      }
      if (input.type !== "keyUp") return;
      held.delete(input.code);
      if (input.code === armedCode) {
        armedCode = null;
        open();
      }
    },
    disarm() {
      armedCode = null;
    },
    reset() {
      armedCode = null;
      held.clear();
    },
  };
}

/** Maps numeric-keypad zoom shortcuts (Ctrl/Cmd + NumpadAdd/Subtract/0) that Electron's built-in
 * View role accelerators omit on some platforms. */
export function keypadZoomAction(
  input: KeyInputLike,
  platform: NodeJS.Platform = process.platform,
): "zoomIn" | "zoomOut" | "resetZoom" | null {
  if (input.type !== "keyDown") return null;
  const primary =
    platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  if (!primary || input.alt || input.shift) return null;
  if (input.code === "NumpadAdd") return "zoomIn";
  if (input.code === "NumpadSubtract") return "zoomOut";
  // With NumLock off, Numpad0 reports key "Insert" (Windows Ctrl+Insert Copy) — never hijack it.
  if (input.code === "Numpad0" && input.key === "0") return "resetZoom";
  return null;
}

export interface ContextMenuParamsLike {
  readonly misspelledWord: string;
  readonly dictionarySuggestions: readonly string[];
  readonly linkURL: string;
  readonly editFlags: {
    readonly canCut: boolean;
    readonly canCopy: boolean;
    readonly canPaste: boolean;
    readonly canSelectAll: boolean;
  };
}

/** Builds a native context menu template with spellcheck suggestions, safe Copy Link, and Edit roles. */
export function buildContextMenuTemplate(
  params: ContextMenuParamsLike,
  actions: {
    replaceMisspelling: (suggestion: string) => void;
    copyText: (text: string) => void;
  },
): MenuItemConstructorOptions[] {
  const template: MenuItemConstructorOptions[] = [];
  if (params.misspelledWord) {
    const suggestions = params.dictionarySuggestions.slice(0, 5);
    if (suggestions.length === 0) {
      template.push({ label: "No suggestions", enabled: false });
    } else {
      for (const suggestion of suggestions) {
        template.push({
          label: suggestion,
          click: () => actions.replaceMisspelling(suggestion),
        });
      }
    }
    template.push({ type: "separator" });
  }
  const safeLink = params.linkURL ? externalApplicationUrl(params.linkURL) : null;
  if (safeLink) {
    template.push(
      {
        label: "Copy Link",
        click: () => actions.copyText(safeLink),
      },
      { type: "separator" },
    );
  }
  template.push(
    { role: "cut", enabled: params.editFlags.canCut },
    { role: "copy", enabled: params.editFlags.canCopy },
    { role: "paste", enabled: params.editFlags.canPaste },
    { role: "selectAll", enabled: params.editFlags.canSelectAll },
  );
  return template;
}

/** Compact signature for the tray tooltip & menu so periodic polls skip rebuilding native menus when unchanged. */
export function traySignature(
  runtime: { host: string; mode: string } | null,
  paused: boolean,
  attention: AttentionCounts | null = null,
  release: string | null = null,
  scan: ReturnType<typeof trayScan> | null = null,
): string {
  if (!runtime) return "disconnected";
  const counts = trayAttention(attention);
  return `connected:${paused ? "paused" : "active"}:${runtime.host}:${runtime.mode}${counts ? `:${counts}` : ""}${release ? `:release ${release}` : ""}${scan?.line ? `:${scan.line}:${scan.cancel ?? ""}` : ""}`;
}

/**
 * Shows an error the owner must see without stopping the main process. Electron's error box waits
 * for its button, and with it wait the tray, the notification poll and every window.
 */
export function showError(
  dialog: { showMessageBox(options: MessageBoxOptions): Promise<unknown> },
  message: string,
) {
  void dialog
    .showMessageBox({ type: "error", title: "Versionstead", message })
    // A box that cannot be shown has nowhere to say so.
    .catch(() => {});
}

/**
 * What to ask before the owner's Quit stops work in progress; null when nothing runs. Quitting ends
 * a tool update and a project command part-way, and an install stopped there can leave the tool
 * broken.
 */
export function quitWarning(
  toolUpdate: boolean,
  command: boolean,
): { message: string; detail: string } | null {
  if (!toolUpdate && !command) return null;
  const subject = [toolUpdate && "tool update", command && "project command"]
    .filter(Boolean)
    .join(" and a ");
  return {
    message: `A ${subject} ${toolUpdate && command ? "are" : "is"} still running.`,
    detail: [
      toolUpdate && command ? "Quitting stops them." : "Quitting stops it.",
      toolUpdate &&
        "An install stopped part-way can leave the tool broken; if that happens, run the update again.",
      command && "What it has already changed in the project stays.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export type TrayState = "ok" | "attention" | "paused" | "disconnected";

/** What the tray icon shows; the tooltip and the menu say the same in words. */
export const trayState = (
  connected: boolean,
  paused: boolean,
  attention: AttentionCounts | null,
): TrayState =>
  !connected ? "disconnected" : attention?.fixable ? "attention" : paused ? "paused" : "ok";

/**
 * The 32 px icon as Electron's bitmap bytes (blue, green, red, alpha): a rounded square with a V.
 * Something to fix adds an orange dot and paused scans a grey one, each in a white ring over the
 * lower right corner; a monitor that cannot be reached turns the square grey, with no dot, because
 * nothing is known. A small bitmap drawn here avoids an asset pipeline.
 */
export function trayIconPixels(state: TrayState = "ok"): Buffer {
  const pixels = Buffer.alloc(32 * 32 * 4);
  const paint = (x: number, y: number, [red, green, blue]: readonly [number, number, number]) =>
    pixels.set([blue, green, red, 255], (y * 32 + x) * 4);
  const square = state === "disconnected" ? ([150, 150, 150] as const) : ([48, 104, 245] as const);
  const white = [255, 255, 255] as const;
  for (let y = 3; y < 29; y++) {
    for (let x = 3; x < 29; x++) {
      const letter =
        y >= 9 &&
        y <= 23 &&
        (Math.abs(x - (9 + (y - 9) * 0.5)) < 2 || Math.abs(x - (23 - (y - 9) * 0.5)) < 2);
      const cornerX = x < 9 ? 9 - x : x > 22 ? x - 22 : 0;
      const cornerY = y < 9 ? 9 - y : y > 22 ? y - 22 : 0;
      if (cornerX * cornerX + cornerY * cornerY > 36) continue;
      paint(x, y, letter ? white : square);
    }
  }
  const dot =
    state === "attention"
      ? ([232, 89, 12] as const)
      : state === "paused"
        ? ([130, 130, 130] as const)
        : null;
  if (dot)
    for (let y = 17; y < 32; y++)
      for (let x = 17; x < 32; x++) {
        const distance = (x - 25) ** 2 + (y - 25) ** 2;
        if (distance <= 64) paint(x, y, distance <= 36 ? dot : white);
      }
  return pixels;
}

/**
 * The tray's line about scanning: the scan that runs and how many wait, else when a scan last saved
 * its results (the time today, the date before). `cancel` is the scan Cancel would stop, null once
 * it writes its evidence and cannot be stopped. No line when nothing is known: it never says "idle"
 * about a monitor that told it nothing.
 */
export function trayScan(
  progress: ScanProgress | null,
  lastScanAt: string | null,
  now = new Date(),
): { line: string | null; cancel: string | null } {
  const active = progress?.active;
  if (active)
    return {
      line: `Scanning ${active.targetLabel}${progress.queued.length ? ` · ${progress.queued.length} waiting` : ""}`,
      cancel: active.writing ? null : active.scanId,
    };
  const last = new Date(lastScanAt ?? Number.NaN);
  if (Number.isNaN(last.getTime())) return { line: null, cancel: null };
  return {
    line: `Last scan ${
      last.toDateString() === now.toDateString()
        ? last.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : last.toLocaleDateString([], { month: "short", day: "numeric" })
    }`,
    cancel: null,
  };
}

type RunningAs = { host: string; mode: string } | null;

/** Shows the window from any application, when the owner turned it on. */
export const SHOW_SHORTCUT = "CommandOrControl+Alt+Shift+V";
/**
 * Whether that shortcut can be offered. A Wayland compositor does not let an application take a key;
 * the owner binds one to `versionstead open` in the desktop's own settings instead.
 */
// shortcut: Electron can ask the Wayland GlobalShortcuts portal, which needs the installed .desktop
// identity and a desktop that has the portal; offer it there once it can be tried on such a desktop.
export const showShortcutAvailable = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv) =>
  platform !== "linux" || !(env.XDG_SESSION_TYPE === "wayland" || env.WAYLAND_DISPLAY);
/**
 * Takes or releases the shortcut and says what holds now. Registering keys that another application
 * holds fails silently, so `registered` is read back and can be false while `enabled` is true.
 */
export function applyShowShortcut(
  shortcuts: Pick<GlobalShortcut, "register" | "unregister" | "isRegistered">,
  wanted: boolean,
  available: boolean,
  show: () => void,
) {
  if (!available) return { available, enabled: false, registered: false };
  shortcuts.unregister(SHOW_SHORTCUT);
  if (wanted) shortcuts.register(SHOW_SHORTCUT, show);
  return {
    available,
    enabled: wanted,
    registered: wanted && shortcuts.isRegistered(SHOW_SHORTCUT),
  };
}

// The pages the Windows taskbar and the macOS Dock offer: an outside address and the page it names.
const quickPages = [
  ["Needs attention", "versionstead://open/", "/"],
  ["This PC", "versionstead://open/pc", "/pc"],
  ["Projects", "versionstead://open/projects", "/projects"],
  ["Find a package", "versionstead://open/find", "/find"],
] as const;
/** Windows Jump List tasks: each starts this program with an address, which the running app opens. */
export const taskbarTasks = (program: string): Task[] =>
  quickPages.map(([title, address]) => ({
    program,
    arguments: address,
    title,
    description: `Open ${title} in Versionstead`,
    iconPath: program,
    iconIndex: 0,
  }));
/** The macOS Dock menu's entries for the same pages. */
export const dockMenu = (open: (path: string) => void): MenuItemConstructorOptions[] =>
  quickPages.map(([label, , path]) => ({ label, click: () => open(path) }));

/**
 * How an open window reaches a page: kept as it is, told to go there (`ready`: its app is loaded and
 * can hear), or loaded afresh. Telling it keeps an open dialog or a half-typed form.
 */
export function windowRoute(path: string, always: boolean, ready: boolean) {
  if (!always && path === "/") return "keep";
  return ready ? "send" : "load";
}

/** Whether the tray's Restart monitoring can act: only on a coordinator this desktop session runs. */
export const trayCanRestart = (runtime: RunningAs): boolean =>
  runtime?.host === "session" && runtime.mode === "interactive";

/**
 * Shows `notification` and resolves once the system reports it shown. Rejects with a plain sentence
 * when the system refuses it (its own reason can name a path) or says nothing within `timeoutMs`.
 */
export function notificationShown(
  notification: { once(event: "show" | "failed", listener: () => void): unknown; show(): void },
  timeoutMs = 5_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const silent = setTimeout(
      () => reject(new Error("The system did not confirm the notification.")),
      timeoutMs,
    );
    notification.once("show", () => (clearTimeout(silent), resolve()));
    notification.once(
      "failed",
      () => (clearTimeout(silent), reject(new Error("The system refused the notification."))),
    );
    notification.show();
  });
}

/**
 * Whether the running monitor is an older Versionstead than this app, as after a package upgrade:
 * the old monitor keeps running under the new window. False when either version cannot be read.
 */
export const monitorIsOlder = (monitor: string, app: string): boolean =>
  versionAtLeast(app, monitor) && !versionAtLeast(monitor, app);

/**
 * What to do when monitoring still runs the version before an app update. The tray item is named
 * only where it is enabled; null when monitoring is not running, so there is nothing stale.
 */
export const staleMonitoringAdvice = (runtime: RunningAs): string | null =>
  !runtime
    ? null
    : trayCanRestart(runtime)
      ? "Choose Restart monitoring in the tray menu."
      : "Run versionstead service restart.";

/** "3 to fix · 1 not checked", or null when there is neither: that is not a claim that all is well. */
export function trayAttention(attention: AttentionCounts | null): string | null {
  return (
    [
      attention?.fixable && `${attention.fixable} to fix`,
      attention?.incomplete && `${attention.incomplete} not checked`,
    ]
      .filter(Boolean)
      .join(" · ") || null
  );
}

export function trayTooltip(
  connected: boolean,
  paused: boolean,
  attention: AttentionCounts | null,
  scanning = false,
): string {
  if (!connected) return "Versionstead — coordinator disconnected";
  const state = [scanning && "scanning", paused && "scans paused", trayAttention(attention)]
    .filter(Boolean)
    .join(" · ");
  return `Versionstead — ${state || "monitoring"}`;
}

/** Reveals a `show: false` window on `ready-to-show` (with `did-finish-load` fallback so Linux/headless
 * never stays hidden), restoring maximized state once without an initial blank flash. */
export function wireWindowReveal(
  window: Pick<BrowserWindow, "show" | "maximize" | "once" | "isDestroyed"> & {
    webContents: { once(event: "did-finish-load", listener: () => void): unknown };
  },
  maximized: boolean,
  show: boolean,
  onReady?: () => void,
): void {
  if (!show) {
    restoreMaximized(window, maximized, false);
    if (onReady) window.webContents.once("did-finish-load", onReady);
    return;
  }
  let revealed = false;
  const reveal = () => {
    if (revealed || window.isDestroyed()) return;
    revealed = true;
    restoreMaximized(window, maximized, true);
    window.show();
    onReady?.();
  };
  window.once("ready-to-show", reveal);
  window.webContents.once("did-finish-load", reveal);
}
