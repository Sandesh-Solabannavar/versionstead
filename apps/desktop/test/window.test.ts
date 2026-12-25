import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SHOW_SHORTCUT,
  applyShowShortcut,
  dockMenu,
  showShortcutAvailable,
  taskbarTasks,
  windowRoute,
  applicationMenu,
  buildContextMenuTemplate,
  defaultWindowPreferences,
  initialWindowBounds,
  keypadZoomAction,
  loadWindowPreferences,
  makeAltMenuTap,
  maximizedToSave,
  rendererRecovery,
  restoreMaximized,
  roundWindowBounds,
  saveWindowPreferences,
  secondInstanceAction,
  titleBarOptions,
  quitWarning,
  showError,
  trayIconPixels,
  trayScan,
  traySignature,
  trayState,
  monitorIsOlder,
  notificationShown,
  staleMonitoringAdvice,
  trayCanRestart,
  trayTooltip,
  windowBoundsFit,
  wireWindowReveal,
} from "../dist/window.js";
import {
  decodeShowShortcutState,
  decodeWindowPreferences,
  decodeWindowTheme,
  openAddressPath,
} from "@versionstead/contracts/desktop";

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
        `${item.label}: ${item.submenu.map((child) => child.role ?? child.type ?? child.label).join(" ")}`,
    );
  // The standard View menu without Reload, Force Reload or Toggle Developer Tools.
  const view = "View: resetZoom zoomIn zoomOut separator togglefullscreen";
  // Window (Windows/Linux) and File (macOS) carry Close, the Ctrl/Cmd+W hide-to-tray shortcut.
  // File (Windows/Linux) carries Quit: a desktop with no tray area has no other way to quit.
  const file = "File: Quit Versionstead UI";
  for (const platform of ["win32", "linux"] as const) {
    assert.deepEqual(shape(applicationMenu(platform, false)), [
      file,
      "editMenu",
      view,
      "windowMenu",
    ]);
    assert.deepEqual(shape(applicationMenu(platform, true)), [
      file,
      "editMenu",
      "viewMenu",
      "windowMenu",
    ]);
    let quits = 0;
    const quit = applicationMenu(platform, false, () => quits++)[0].submenu[0];
    assert.equal(quit.accelerator, "Ctrl+Q");
    quit.click();
    assert.equal(quits, 1, "It is the same Quit as the tray's, which asks first while work runs");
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
    assert.deepEqual(shape(applicationMenu("win32")), [file, "editMenu", "viewMenu", "windowMenu"]);
    process.env.VERSIONSTEAD_DEVTOOLS = "true";
    assert.deepEqual(shape(applicationMenu("win32")), [file, "editMenu", view, "windowMenu"]);
  } finally {
    if (previous === undefined) delete process.env.VERSIONSTEAD_DEVTOOLS;
    else process.env.VERSIONSTEAD_DEVTOOLS = previous;
  }
});

test("restore saved windows only when the entire normal bounds show on the connected displays", () => {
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

test("a window that spans two monitors keeps its place, and one hanging off every monitor does not", () => {
  const left = { x: 0, y: 0, width: 1920, height: 1040 };
  const right = { x: 1920, y: 0, width: 1920, height: 1040 };
  const spanning = { x: 1200, y: 100, width: 1400, height: 800 };
  assert.equal(windowBoundsFit(spanning, [left, right]), true);
  assert.deepEqual(
    initialWindowBounds({ ...defaultWindowPreferences, bounds: spanning }, [left, right]),
    spanning,
  );
  // With the second monitor unplugged, part of it would be off screen.
  assert.equal(windowBoundsFit(spanning, [left]), false);
  // A shorter monitor beside a tall one: the part below the short one's edge shows nowhere.
  const short = { x: 1920, y: 0, width: 1920, height: 600 };
  assert.equal(windowBoundsFit(spanning, [left, short]), false);
  assert.equal(windowBoundsFit({ ...spanning, height: 400 }, [left, short]), true);
  // A gap between the monitors' areas (a taskbar on the inner edge) is not a place to show.
  const apart = { x: 2000, y: 0, width: 1840, height: 1040 };
  assert.equal(windowBoundsFit(spanning, [left, apart]), false);
  // Two mirrored monitors do not count twice for a window that hangs off both.
  assert.equal(windowBoundsFit({ ...spanning, x: 1000 }, [left, left]), false);
  assert.equal(windowBoundsFit(null, [left]), false);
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

test("AltMenuTap opens the menu on a lone Alt tap and ignores Alt chords", () => {
  let opens = 0;
  const tap = makeAltMenuTap(() => {
    opens++;
  });
  const base = { control: false, shift: false, meta: false, isAutoRepeat: false };
  // Lone Alt press + release opens menu.
  tap.onKey({ ...base, type: "keyDown", key: "Alt", code: "AltLeft" });
  tap.onKey({ ...base, type: "keyUp", key: "Alt", code: "AltLeft" });
  assert.equal(opens, 1);
  // Alt + F chord does not open menu.
  tap.onKey({ ...base, type: "keyDown", key: "Alt", code: "AltLeft" });
  tap.onKey({ ...base, type: "keyDown", key: "f", code: "KeyF" });
  tap.onKey({ ...base, type: "keyUp", key: "f", code: "KeyF" });
  tap.onKey({ ...base, type: "keyUp", key: "Alt", code: "AltLeft" });
  assert.equal(opens, 1);
  // Disarm / reset cancels an armed Alt press.
  tap.onKey({ ...base, type: "keyDown", key: "Alt", code: "AltLeft" });
  tap.disarm();
  tap.onKey({ ...base, type: "keyUp", key: "Alt", code: "AltLeft" });
  assert.equal(opens, 1);
});

test("keypadZoomAction maps primary modifier + numpad zoom keys per platform", () => {
  const base = { type: "keyDown", key: "+", shift: false, alt: false, isAutoRepeat: false };
  assert.equal(
    keypadZoomAction({ ...base, code: "NumpadAdd", control: true, meta: false }, "win32"),
    "zoomIn",
  );
  assert.equal(
    keypadZoomAction(
      { ...base, key: "-", code: "NumpadSubtract", control: true, meta: false },
      "linux",
    ),
    "zoomOut",
  );
  assert.equal(
    keypadZoomAction({ ...base, key: "0", code: "Numpad0", control: false, meta: true }, "darwin"),
    "resetZoom",
  );
  // NumLock off turns Numpad0 into Insert (Ctrl+Insert = Copy on Windows/Linux) and must not reset zoom.
  assert.equal(
    keypadZoomAction(
      { ...base, key: "Insert", code: "Numpad0", control: true, meta: false },
      "win32",
    ),
    null,
  );
  assert.equal(
    keypadZoomAction({ ...base, code: "NumpadAdd", control: true, meta: false }, "darwin"),
    null,
  );
});

test("buildContextMenuTemplate includes spellcheck suggestions, safe Copy Link, and Edit roles", () => {
  const replaced: string[] = [];
  const copied: string[] = [];
  const menu = buildContextMenuTemplate(
    {
      misspelledWord: "versoin",
      dictionarySuggestions: ["version", "versions", "a", "b", "c", "d"],
      linkURL: "https://github.com/owner/repo",
      editFlags: { canCut: true, canCopy: true, canPaste: false, canSelectAll: true },
    },
    {
      replaceMisspelling: (s) => replaced.push(s),
      copyText: (t) => copied.push(t),
    },
  );
  assert.equal(menu[0]?.label, "version");
  // Suggestions are capped at 5.
  assert.equal(menu.filter((item) => item.label === "d").length, 0);
  (menu[0]?.click as (() => void) | undefined)?.();
  assert.deepEqual(replaced, ["version"]);
  const copyLink = menu.find((item) => item.label === "Copy Link");
  assert.ok(copyLink);
  (copyLink.click as (() => void) | undefined)?.();
  assert.deepEqual(copied, ["https://github.com/owner/repo"]);
  // Unsafe javascript: links are omitted.
  const unsafe = buildContextMenuTemplate(
    {
      misspelledWord: "",
      dictionarySuggestions: [],
      linkURL: "javascript:alert(1)",
      editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false },
    },
    { replaceMisspelling: () => {}, copyText: () => {} },
  );
  assert.equal(
    unsafe.some((item) => item.label === "Copy Link"),
    false,
  );
});

test("traySignature changes only when tray-visible coordinator state changes", () => {
  assert.equal(traySignature(null, false), "disconnected");
  // A release on offer changes the menu, so it is part of what is compared.
  const running = { host: "session", mode: "interactive" };
  assert.notEqual(
    traySignature(running, false, null, "0.5.0"),
    traySignature(running, false, null, null),
  );
  assert.equal(traySignature(running, false, null, null), traySignature(running, false));
  assert.equal(
    traySignature({ host: "session", mode: "interactive" }, false),
    "connected:active:session:interactive",
  );
  assert.equal(
    traySignature({ host: "session", mode: "interactive" }, true),
    "connected:paused:session:interactive",
  );
  const session = { host: "session", mode: "interactive" };
  const counts = [
    { fixable: 0, incomplete: 0 },
    { fixable: 1, incomplete: 0 },
    { fixable: 0, incomplete: 1 },
    { fixable: 1, incomplete: 1 },
  ];
  assert.equal(new Set(counts.map((item) => traySignature(session, false, item))).size, 4);
});

test("the tray says what is being scanned, how many wait, and when the last scan saved its results", () => {
  const now = new Date(2026, 11, 27, 15, 0);
  const active = {
    scanId: "scan-1",
    targetId: "p1",
    targetLabel: "shop",
    kind: "project",
    stage: "advisories",
    completed: 3,
    total: 10,
    startedAt: now.toISOString(),
    updatedAt: now.toISOString(),
  } as const;
  const waiting = { targetId: "p2", targetLabel: "site", kind: "project" } as const;
  assert.deepEqual(trayScan({ active, queued: [] }, null, now), {
    line: "Scanning shop",
    cancel: "scan-1",
  });
  assert.equal(
    trayScan({ active, queued: [waiting, waiting] }, null, now).line,
    "Scanning shop · 2 waiting",
  );
  // Once the scan writes its evidence it cannot be stopped, so no Cancel is offered.
  assert.equal(
    trayScan({ active: { ...active, writing: true }, queued: [] }, null, now).cancel,
    null,
  );
  // Idle: the time today, the date before today.
  const time = (date: Date) => date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const earlier = new Date(2026, 11, 27, 9, 5);
  assert.deepEqual(trayScan({ active: null, queued: [] }, earlier.toISOString(), now), {
    line: `Last scan ${time(earlier)}`,
    cancel: null,
  });
  const yesterday = new Date(2026, 11, 26, 23, 55);
  assert.equal(
    trayScan({ active: null, queued: [] }, yesterday.toISOString(), now).line,
    `Last scan ${yesterday.toLocaleDateString([], { month: "short", day: "numeric" })}`,
  );
  // Nothing scanned yet, an older monitor that sends no time, or a time that is not one: no line.
  for (const last of [null, "not a time"])
    assert.deepEqual(trayScan({ active: null, queued: [] }, last, now), {
      line: null,
      cancel: null,
    });
  assert.deepEqual(trayScan(null, null, now), { line: null, cancel: null });

  // The menu is rebuilt when the line or what Cancel would stop changes, and the tooltip says scanning.
  const session = { host: "session", mode: "interactive" };
  const signatures = [
    null,
    trayScan({ active, queued: [] }, null, now),
    trayScan({ active, queued: [waiting] }, null, now),
    trayScan({ active: { ...active, writing: true }, queued: [] }, null, now),
    trayScan({ active: null, queued: [] }, earlier.toISOString(), now),
  ].map((scan) => traySignature(session, false, null, null, scan));
  assert.equal(new Set(signatures).size, 5);
  assert.equal(signatures[0], traySignature(session, false));
  assert.equal(
    trayTooltip(true, false, { fixable: 3, incomplete: 0 }, true),
    "Versionstead — scanning · 3 to fix",
  );
});

test("the tray icon changes with the state: a dot when something is to fix or scans are paused, grey when disconnected", () => {
  assert.equal(trayState(false, false, { fixable: 3, incomplete: 0 }), "disconnected");
  assert.equal(trayState(true, true, { fixable: 3, incomplete: 0 }), "attention");
  assert.equal(trayState(true, true, { fixable: 0, incomplete: 2 }), "paused");
  // Targets that are not fully checked are common and are said in words; they add no dot.
  assert.equal(trayState(true, false, { fixable: 0, incomplete: 2 }), "ok");
  assert.equal(trayState(true, false, null), "ok");

  // Bytes are blue, green, red, alpha, as Electron's bitmap wants them.
  const pixel = (state: Parameters<typeof trayIconPixels>[0], x: number, y: number) => [
    ...trayIconPixels(state).subarray((y * 32 + x) * 4, (y * 32 + x) * 4 + 4),
  ];
  const blue = [245, 104, 48, 255];
  const white = [255, 255, 255, 255];
  assert.deepEqual(pixel("ok", 16, 5), blue);
  assert.deepEqual(pixel("ok", 24, 24), blue, "No dot when all is well");
  assert.deepEqual(pixel("ok", 0, 0), [0, 0, 0, 0], "Outside the rounded square is clear");
  assert.deepEqual(pixel(undefined, 16, 5), blue, "The icon used elsewhere is the plain one");
  assert.deepEqual(pixel("attention", 24, 24), [12, 89, 232, 255]);
  assert.deepEqual(pixel("paused", 24, 24), [130, 130, 130, 255]);
  // A white ring keeps the dot apart from the square, and the dot hangs over its corner.
  assert.deepEqual(pixel("attention", 25, 17), white);
  assert.deepEqual(pixel("attention", 30, 30)[3], 255);
  assert.deepEqual(pixel("disconnected", 16, 5), [150, 150, 150, 255]);
  assert.deepEqual(pixel("disconnected", 24, 24), [150, 150, 150, 255], "No dot: nothing is known");
  for (const state of ["ok", "attention", "paused", "disconnected"] as const)
    assert.deepEqual(pixel(state, 9, 9), white, `${state}: the letter stays`);
});

test("Quit asks first only while a tool update or a project command runs, and says what stopping it does", () => {
  assert.equal(quitWarning(false, false), null);
  const update = quitWarning(true, false)!;
  assert.equal(update.message, "A tool update is still running.");
  assert.match(
    update.detail,
    /Quitting stops it\. .*can leave the tool broken.*run the update again/,
  );
  const command = quitWarning(false, true)!;
  assert.equal(command.message, "A project command is still running.");
  assert.match(command.detail, /What it has already changed in the project stays/);
  const both = quitWarning(true, true)!;
  assert.equal(both.message, "A tool update and a project command are still running.");
  assert.match(both.detail, /can leave the tool broken/);
  assert.match(both.detail, /already changed in the project stays/);
});

test("an error box does not stop the app while it is open, and a box that cannot open is not a crash", async () => {
  const shown: unknown[] = [];
  // A box nobody closes: the call must still come back, or the tray and the poll stop with it.
  showError({ showMessageBox: (options) => (shown.push(options), new Promise(() => {})) }, "No.");
  assert.deepEqual(shown, [{ type: "error", title: "Versionstead", message: "No." }]);
  let unhandled = 0;
  const count = () => unhandled++;
  process.on("unhandledRejection", count);
  showError({ showMessageBox: () => Promise.reject(new Error("no display")) }, "No.");
  await new Promise((resolve) => setTimeout(resolve, 10));
  process.off("unhandledRejection", count);
  assert.equal(unhandled, 0);
});

test("the tray says what needs attention, and never that nothing does", () => {
  const tooltip = (paused: boolean, fixable: number, incomplete: number) =>
    trayTooltip(true, paused, { fixable, incomplete });
  assert.equal(tooltip(false, 3, 1), "Versionstead — 3 to fix · 1 not checked");
  assert.equal(tooltip(false, 0, 2), "Versionstead — 2 not checked");
  assert.equal(tooltip(true, 3, 0), "Versionstead — scans paused · 3 to fix");
  assert.equal(tooltip(false, 0, 0), "Versionstead — monitoring");
  assert.equal(tooltip(true, 0, 0), "Versionstead — scans paused");
  // A coordinator from before the counts sends none.
  assert.equal(trayTooltip(true, false, null), "Versionstead — monitoring");
  assert.equal(
    trayTooltip(false, false, { fixable: 3, incomplete: 1 }),
    "Versionstead — coordinator disconnected",
  );
});

test("wireWindowReveal reveals once on ready-to-show, did-finish-load fallback, and respects show=false", () => {
  const makeWindow = () => {
    const calls: string[] = [];
    const win = Object.assign(new EventEmitter(), {
      show: () => calls.push("show"),
      maximize: () => calls.push("maximize"),
      isDestroyed: () => false,
      webContents: new EventEmitter(),
    });
    return { win, calls };
  };

  // Case 1: ready-to-show fires first; later did-finish-load is ignored.
  const first = makeWindow();
  wireWindowReveal(first.win as any, true, true, () => first.calls.push("ready"));
  assert.deepEqual(first.calls, []);
  first.win.emit("ready-to-show");
  first.win.webContents.emit("did-finish-load");
  assert.deepEqual(first.calls, ["maximize", "show", "ready"]);

  // Case 2: did-finish-load fires first (Linux/headless fallback); later ready-to-show is ignored.
  const fallback = makeWindow();
  wireWindowReveal(fallback.win as any, false, true, () => fallback.calls.push("ready"));
  fallback.win.webContents.emit("did-finish-load");
  fallback.win.emit("ready-to-show");
  assert.deepEqual(fallback.calls, ["show", "ready"]);

  // Case 3: show=false (hidden login start) never shows immediately and maximizes only on first show.
  const hidden = makeWindow();
  wireWindowReveal(hidden.win as any, true, false, () => hidden.calls.push("ready"));
  hidden.win.emit("ready-to-show");
  hidden.win.webContents.emit("did-finish-load");
  assert.deepEqual(hidden.calls, ["ready"]);
  hidden.win.emit("show");
  assert.deepEqual(hidden.calls, ["ready", "maximize"]);
});

test("the advice for monitoring left on the previous version names the tray item only where it is enabled", () => {
  const session = { host: "session", mode: "interactive" };
  const service = { host: "boot-task", mode: "background" };
  assert.equal(trayCanRestart(session), true);
  assert.equal(trayCanRestart(service), false);
  assert.equal(trayCanRestart(null), false);
  assert.equal(staleMonitoringAdvice(session), "Choose Restart monitoring in the tray menu.");
  assert.equal(staleMonitoringAdvice(service), "Run versionstead service restart.");
  // Monitoring that is not running does not run the previous version: nothing to say.
  assert.equal(staleMonitoringAdvice(null), null);
});

test("a monitor is older only when both versions are read and the app's is the newer", () => {
  // After a package upgrade the old monitor keeps running under the new window.
  assert.equal(monitorIsOlder("0.4.21", "0.4.22"), true);
  assert.equal(monitorIsOlder("0.4.9", "0.4.10"), true);
  assert.equal(monitorIsOlder("0.4.22", "0.4.22"), false);
  // An app older than its monitor is left alone: restarting would not make them match.
  assert.equal(monitorIsOlder("0.5.0", "0.4.22"), false);
  // A version that cannot be read is no reason to restart monitoring.
  assert.equal(monitorIsOlder("", "0.4.22"), false);
  assert.equal(monitorIsOlder("0.4.21", "dev"), false);
});

test("a test notification is confirmed only when the system shows it", async () => {
  const notice = () => {
    const events = new EventEmitter();
    let shows = 0;
    return Object.assign(events, { show: () => void shows++, shows: () => shows });
  };
  const shown = notice();
  const confirmed = notificationShown(shown, 1_000);
  assert.equal(shown.shows(), 1, "it is asked to appear");
  shown.emit("show");
  await confirmed;
  const refused = notice();
  const failing = notificationShown(refused, 1_000);
  refused.emit("failed", {}, "access denied for C:\\Users\\me");
  // The system's own reason can name a path; the page gets a plain sentence.
  await assert.rejects(failing, { message: "The system refused the notification." });
  // A system that neither shows nor refuses must not leave the button waiting.
  await assert.rejects(notificationShown(notice(), 10), {
    message: "The system did not confirm the notification.",
  });
});

test("an open window is told where to go, and its page is loaded again only when its app is not running", () => {
  // A plain show keeps the page that is open.
  assert.equal(windowRoute("/", false, true), "keep");
  assert.equal(windowRoute("/", false, false), "keep");
  // A notification, a tray count or a link: the running app changes its page and keeps its state.
  assert.equal(windowRoute("/?filter=all", false, true), "send");
  assert.equal(windowRoute("/", true, true), "send");
  // A page still loading, or one that is not the app (an error page), hears nothing: load it.
  assert.equal(windowRoute("/?filter=all", false, false), "load");
  assert.equal(windowRoute("/", true, false), "load");
});

test("the shortcut that shows the window from any app is taken only when asked, and says when another app holds it", () => {
  const held = new Map<string, () => void>();
  let taken = false;
  const shortcuts = {
    register: (keys: string, show: () => void) => (taken ? false : (held.set(keys, show), true)),
    unregister: (keys: string) => void held.delete(keys),
    isRegistered: (keys: string) => held.has(keys),
  };
  let shown = 0;
  const apply = (wanted: boolean, available = true) =>
    decodeShowShortcutState(applyShowShortcut(shortcuts, wanted, available, () => shown++));
  assert.deepEqual(apply(false), { available: true, enabled: false, registered: false });
  assert.equal(held.size, 0);
  assert.deepEqual(apply(true), { available: true, enabled: true, registered: true });
  held.get(SHOW_SHORTCUT)!();
  assert.equal(shown, 1);
  // Asked again (each read of the setting does): still one registration.
  assert.deepEqual(apply(true), { available: true, enabled: true, registered: true });
  assert.equal(held.size, 1);
  assert.deepEqual(apply(false), { available: true, enabled: false, registered: false });
  assert.equal(held.size, 0);
  // Another application has the keys: the choice is kept and the state says it does not work.
  taken = true;
  assert.deepEqual(apply(true), { available: true, enabled: true, registered: false });
  // Where it cannot be offered nothing is registered, whatever was saved.
  taken = false;
  assert.deepEqual(apply(true, false), { available: false, enabled: false, registered: false });
  assert.equal(held.size, 0);
});

test("the shortcut is offered on Windows, macOS and X11, not in a Wayland session", () => {
  assert.equal(showShortcutAvailable("win32", {}), true);
  assert.equal(showShortcutAvailable("darwin", {}), true);
  assert.equal(showShortcutAvailable("linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }), true);
  assert.equal(showShortcutAvailable("linux", { XDG_SESSION_TYPE: "wayland" }), false);
  assert.equal(showShortcutAvailable("linux", { WAYLAND_DISPLAY: "wayland-1" }), false);
});

test("the taskbar and Dock entries open the pages an outside address may name", () => {
  const program = "C:\\Program Files\\Versionstead\\Versionstead.exe";
  const tasks = taskbarTasks(program);
  const opened: string[] = [];
  const menu = dockMenu((path) => opened.push(path));
  assert.deepEqual(
    tasks.map((task) => task.title),
    ["Needs attention", "This PC", "Projects", "Find a package"],
  );
  assert.deepEqual(
    menu.map((item) => item.label),
    tasks.map((task) => task.title),
  );
  for (const item of menu) (item.click as () => void)();
  // Each task starts this program with an address the app accepts, for the page the Dock opens.
  assert.deepEqual(
    tasks.map((task) => openAddressPath(task.arguments)),
    opened,
  );
  assert.deepEqual(opened, ["/", "/pc", "/projects", "/find"]);
  for (const task of tasks) {
    assert.equal(task.program, program);
    assert.equal(task.iconPath, program);
    assert.equal(task.iconIndex, 0);
    assert.match(task.description, /^Open .+ in Versionstead$/);
  }
});

test("older window settings without the shortcut choice still load, and the choice is kept", () => {
  const saved = { theme: "system", bounds: null, maximized: false };
  assert.deepEqual(decodeWindowPreferences(saved), saved);
  assert.equal(decodeWindowPreferences({ ...saved, showShortcut: true }).showShortcut, true);
  assert.throws(() => decodeWindowPreferences({ ...saved, showShortcut: "yes" }));
});
