import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  applicationMenu,
  defaultWindowPreferences,
  initialWindowBounds,
  loadWindowPreferences,
  maximizedToSave,
  rendererRecovery,
  restoreMaximized,
  roundWindowBounds,
  saveWindowPreferences,
  secondInstanceAction,
  titleBarOptions,
  windowBoundsFit,
} from "../dist/window.js";
import { decodeWindowPreferences, decodeWindowTheme } from "@versionstead/contracts/desktop";

test("a crashed renderer reloads, but not after a clean exit or past 3 crashes in a minute", () => {
  assert.equal(rendererRecovery("clean-exit", [], 0), "ignore");
  assert.equal(rendererRecovery("crashed", [], 100_000), "reload");
  assert.equal(rendererRecovery("oom", [50_000, 60_000], 100_000), "reload");
  assert.equal(rendererRecovery("crashed", [50_000, 60_000, 90_000], 100_000), "recreate");
  // Crashes older than 60 s no longer count.
  assert.equal(rendererRecovery("crashed", [1_000, 2_000, 3_000], 100_000), "reload");
});

test("native caption controls follow the theme and leave macOS traffic lights native", () => {
  assert.equal(titleBarOptions(true, "win32").titleBarStyle, "hidden");
  const overlay = (dark) =>
    titleBarOptions(dark, "win32").titleBarOverlay as import("electron").TitleBarOverlay;
  assert.equal(overlay(true).height, 40);
  assert.equal(overlay(true).symbolColor, "#f8fafc");
  assert.equal(overlay(false).symbolColor, "#1f2937");
  assert.equal(titleBarOptions(false, "darwin").titleBarStyle, "hiddenInset");
  assert.equal(titleBarOptions(false, "darwin").titleBarOverlay, undefined);
  assert.equal(decodeWindowTheme("system"), "system");
  for (const invalid of [null, {}, "Dark", "javascript:alert(1)"])
    assert.throws(() => decodeWindowTheme(invalid));
});

test("the application menu keeps editing, zoom and close shortcuts without reload or devtools", () => {
  const shape = (menu) =>
    menu.map(
      (item) =>
        item.role ??
        `${item.label}: ${item.submenu.map((child) => child.role ?? child.type).join(" ")}`,
    );
  // The standard View menu without Reload, Force Reload or Toggle Developer Tools.
  const view = "View: resetZoom zoomIn zoomOut separator togglefullscreen";
  // Window (Windows/Linux) and File (macOS) carry Close, the Ctrl/Cmd+W hide-to-tray shortcut.
  for (const platform of ["win32", "linux"] as const) {
    assert.deepEqual(shape(applicationMenu(platform, false)), ["editMenu", view, "windowMenu"]);
    assert.deepEqual(shape(applicationMenu(platform, true)), [
      "editMenu",
      "viewMenu",
      "windowMenu",
    ]);
  }
  assert.deepEqual(shape(applicationMenu("darwin", false)), [
    "appMenu",
    "fileMenu",
    "editMenu",
    view,
    "windowMenu",
  ]);
  assert.deepEqual(shape(applicationMenu("darwin", true)), [
    "appMenu",
    "fileMenu",
    "editMenu",
    "viewMenu",
    "windowMenu",
  ]);
  const previous = process.env.VERSIONSTEAD_DEVTOOLS;
  try {
    process.env.VERSIONSTEAD_DEVTOOLS = "1";
    assert.deepEqual(shape(applicationMenu("win32")), ["editMenu", "viewMenu", "windowMenu"]);
    process.env.VERSIONSTEAD_DEVTOOLS = "true";
    assert.deepEqual(shape(applicationMenu("win32")), ["editMenu", view, "windowMenu"]);
  } finally {
    if (previous === undefined) delete process.env.VERSIONSTEAD_DEVTOOLS;
    else process.env.VERSIONSTEAD_DEVTOOLS = previous;
  }
});

test("restore saved windows only when the entire normal bounds fit a connected display", () => {
  const displays = [
    { x: 0, y: 0, width: 1920, height: 1040 },
    { x: -1920, y: 0, width: 1920, height: 1040 },
  ];
  const bounds = { x: -1600, y: 80, width: 1280, height: 860 };
  const saved = { ...defaultWindowPreferences, bounds, maximized: true };
  assert.deepEqual(initialWindowBounds(saved, displays), bounds);
  assert.equal(windowBoundsFit(bounds, displays), true);
  assert.equal(windowBoundsFit(bounds, [displays[0]]), false);
  assert.deepEqual(initialWindowBounds(saved, [displays[0]]), { width: 1280, height: 860 });
  assert.deepEqual(initialWindowBounds({ ...saved, bounds: { ...bounds, y: 300 } }, displays), {
    width: 1280,
    height: 860,
  });
  // Windows 10/11 snapped windows extend ~7px past workArea for their invisible DWM resize frame.
  const snapped = { x: -7, y: 0, width: 974, height: 1047 };
  assert.deepEqual(initialWindowBounds({ ...saved, bounds: snapped }, [displays[0]]), snapped);
  // Fractional DPI coordinates round to integers before Schema.Int validation.
  const rounded = roundWindowBounds({ x: 12.6, y: 24.4, width: 1279.8, height: 859.2 });
  assert.deepEqual(rounded, { x: 13, y: 24, width: 1280, height: 859 });
  assert.deepEqual(
    decodeWindowPreferences({ ...defaultWindowPreferences, bounds: rounded }).bounds,
    rounded,
  );
});

test("a window that starts hidden is maximized by its first show, never at creation", () => {
  const maximized = [];
  // An EventEmitter standing in for a BrowserWindow.
  const fake = (name: string): any =>
    Object.assign(new EventEmitter(), { maximize: () => maximized.push(name) });
  // BrowserWindow.maximize() also shows a hidden window, so a hidden login start must wait.
  const hidden = fake("hidden");
  restoreMaximized(hidden, true, false);
  assert.deepEqual(maximized, []);
  // A window shown at once is maximized at once; a later window must not take over the pending one.
  const shown = fake("shown");
  restoreMaximized(shown, true, true);
  assert.deepEqual(maximized, ["shown"]);
  hidden.emit("show");
  hidden.emit("show");
  assert.deepEqual(maximized, ["shown", "hidden"], "Only the waiting window, only once");
  // Nothing to restore: no maximize now or later, and no listener left behind.
  const plain = fake("plain");
  restoreMaximized(plain, false, true);
  restoreMaximized(plain, false, false);
  plain.emit("show");
  assert.equal(plain.listenerCount("show"), 0);
  assert.deepEqual(maximized, ["shown", "hidden"]);
});

test("a hidden start that is never shown keeps the saved maximized choice", () => {
  const window = (isMaximized, isVisible, isMinimized = false) => ({
    isMaximized: () => isMaximized,
    isVisible: () => isVisible,
    isMinimized: () => isMinimized,
  });
  assert.equal(maximizedToSave(window(true, true), false), true, "Maximized while shown");
  assert.equal(maximizedToSave(window(false, true), true), false, "Restored by the owner");
  assert.equal(maximizedToSave(window(true, false), false), true, "Closed to the tray maximized");
  assert.equal(maximizedToSave(window(false, false), true), true, "Hidden start, not yet shown");
  assert.equal(
    maximizedToSave(window(false, true, true), true),
    true,
    "Minimized on Windows keeps saved maximized choice",
  );
  assert.equal(maximizedToSave(window(false, false), false), false);
});

test("native device settings survive restart and safely ignore malformed or oversized files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "versionstead-window-test-"));
  try {
    assert.deepEqual(await loadWindowPreferences(directory), defaultWindowPreferences);
    const saved = {
      theme: "dark",
      bounds: { x: 40, y: 40, width: 1000, height: 700 },
      maximized: true,
    } as const;
    await saveWindowPreferences(directory, saved);
    assert.deepEqual(await loadWindowPreferences(directory), saved);
    await saveWindowPreferences(directory, { ...saved, theme: "light" });
    assert.equal((await loadWindowPreferences(directory)).theme, "light");
    for (const contents of [
      "{",
      JSON.stringify({ ...saved, bounds: { ...saved.bounds, width: 400 } }),
      " ".repeat(4097),
    ]) {
      await writeFile(join(directory, "window-settings.json"), contents);
      assert.deepEqual(await loadWindowPreferences(directory), defaultWindowPreferences);
    }
    await assert.rejects(saveWindowPreferences(directory, { ...saved, theme: "invalid" as any }));
  } finally {
    assert.equal(directory.startsWith(join(tmpdir(), "versionstead-window-test-")), true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a second launch with --quit quits the tray app", () => {
  assert.equal(secondInstanceAction(["exe", "--quit"]), "quit");
  assert.equal(secondInstanceAction(["exe", "--hidden"]), "none");
  assert.equal(secondInstanceAction(["exe"]), "show");
});
