import { readFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  MenuItemConstructorOptions,
} from "electron";
import {
  decodeWindowPreferences,
  type WindowBounds,
  type WindowPreferences,
} from "@versionstead/contracts/desktop";
import { writeFileAtomically } from "@versionstead/server/atomic-write";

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
    : [{ role: "editMenu" }, view, { role: "windowMenu" }];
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
export function windowBoundsFit(
  bounds: WindowBounds | null,
  displays: readonly WindowBounds[],
): boolean {
  if (!bounds) return false;
  return displays.some(
    (d) =>
      bounds.x >= d.x - SNAP_EDGE_TOLERANCE &&
      bounds.y >= d.y - SNAP_EDGE_TOLERANCE &&
      bounds.x + bounds.width <= d.x + d.width + SNAP_EDGE_TOLERANCE &&
      bounds.y + bounds.height <= d.y + d.height + SNAP_EDGE_TOLERANCE,
  );
}
export function initialWindowBounds(
  preferences: WindowPreferences,
  displays: readonly WindowBounds[],
) {
  const b = preferences.bounds;
  return b && windowBoundsFit(b, displays) ? b : { width: 1280, height: 860 };
}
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
