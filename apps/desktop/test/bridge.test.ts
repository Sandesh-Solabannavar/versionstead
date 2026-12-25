import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { desktopChannels } from "@versionstead/contracts/desktop";

const built = (file) => readFile(new URL(`../dist/${file}`, import.meta.url), "utf8");

test("the preload uses exactly the contract's channels and main names none of its own", async () => {
  // A sandboxed preload cannot load workspace modules, so it keeps the channel strings as literals.
  const preload = new Set((await built("preload.cjs")).match(/"versionstead:[a-z-]+"/g));
  assert.deepEqual(
    [...preload].map((literal) => JSON.parse(literal)).sort(),
    Object.values(desktopChannels).sort(),
  );
  // Protocol checks ("versionstead:") and app URLs ("versionstead://") are not channels.
  assert.doesNotMatch(await built("main.js"), /["'`]versionstead:[a-z]/);
});

test("main registers a handler or sender for every channel", async () => {
  const main = await built("main.js");
  for (const key of Object.keys(desktopChannels))
    assert.match(
      main,
      new RegExp(`desktopChannels\\.${key}\\b`),
      `main.js never uses desktopChannels.${key}`,
    );
});

test("the window's sandbox answer comes from the switch that turns Chromium's sandbox off", async () => {
  const main = await built("main.js");
  assert.match(
    main,
    /desktopChannels\.windowSandbox,[^]{0,200}!app\.commandLine\.hasSwitch\(["']no-sandbox["']\)/,
  );
});

test("main gates --smoke-test behind !app.isPackaged so packaged builds never run the smoke harness", async () => {
  const main = await built("main.js");
  assert.match(main, /!app\.isPackaged\s*&&\s*process\.argv\.includes\(["']--smoke-test["']\)/);
});

test("preload.cjs executes inside a sandboxed VM using only electron and exposes the desktop bridge", async () => {
  const source = await built("preload.cjs");
  assert.doesNotMatch(source, /\bimport\s*\(/, "preload must not use dynamic import()");
  const exposed: Record<string, unknown> = {};
  const required = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const fakeRequire = (id) => {
    required.push(id);
    if (id !== "electron") throw new Error(`Unexpected require in sandboxed preload: ${id}`);
    return {
      contextBridge: {
        exposeInMainWorld(name, api) {
          exposed[name] = api;
        },
      },
      ipcRenderer: {
        invoke: async () => null,
        on: (channel: string, listener: (...args: unknown[]) => void) => {
          let set = listeners.get(channel);
          if (!set) {
            set = new Set();
            listeners.set(channel, set);
          }
          set.add(listener);
        },
        removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
          listeners.get(channel)?.delete(listener);
        },
      },
      webUtils: { getPathForFile: (file: { dropped: string }) => file.dropped },
    };
  };
  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  vm.runInNewContext(
    `(function(exports, require, module) { ${source}\n })`,
    { process: { platform: process.platform } },
    { filename: "preload.cjs" },
  )(exportsObj, fakeRequire, moduleObj);
  assert.deepEqual(required, ["electron"]);
  const bridge = exposed.versionstead as Record<string, unknown>;
  assert.ok(bridge && typeof bridge === "object", "preload must expose window.versionstead");
  assert.equal(bridge.platform, process.platform);
  assert.equal("ipcRenderer" in bridge, false, "preload must never leak raw ipcRenderer");
  // A dropped folder's path comes from Electron's own webUtils, the only way since File.path went.
  assert.equal(
    (bridge.pathForFile as (file: unknown) => string)({ dropped: "/home/me/app" }),
    "/home/me/app",
  );
  for (const method of [
    "selectProjectDirectory",
    "setWindowTheme",
    "onNotificationSummary",
    "runProjectAction",
    "projectActionStatus",
    "stopProjectAction",
    "projectActionShell",
    "commandItem",
    "setCommandItem",
    "updateGlobalTool",
    "globalToolUpdateCommand",
    "globalToolUpdateStatus",
    "updateAllGlobalTools",
    "stopGlobalToolUpdates",
    "globalToolUpdateBatch",
    "globalToolUpdateOutput",
    "globalToolUpdateHistory",
    "restoreGlobalTool",
    "appUpdate",
    "downloadAppUpdate",
    "cancelAppUpdate",
    "installAppUpdate",
    "onAppUpdate",
    "loginItem",
    "setLoginItem",
    "openLogsFolder",
    "sendTestNotification",
    "openProject",
  ]) {
    assert.equal(
      typeof bridge[method],
      "function",
      `window.versionstead.${method} must be exposed`,
    );
  }
  // Event subscriptions must register and cleanly unregister their IPC listener.
  const received: unknown[] = [];
  const offSummary = (bridge.onNotificationSummary as (fn: (v: unknown) => void) => () => void)(
    (v) => received.push(v),
  );
  assert.equal(listeners.get(desktopChannels.notificationSummary)?.size, 1);
  for (const fn of listeners.get(desktopChannels.notificationSummary) ?? []) fn({}, { id: "s1" });
  assert.deepEqual(received, [{ id: "s1" }]);
  offSummary();
  assert.equal(listeners.get(desktopChannels.notificationSummary)?.size, 0);
  const paths: unknown[] = [];
  const offNavigate = (bridge.onNavigate as (fn: (v: unknown) => void) => () => void)((v) =>
    paths.push(v),
  );
  for (const fn of listeners.get(desktopChannels.navigate) ?? []) fn({}, "/?filter=all");
  assert.deepEqual(paths, ["/?filter=all"]);
  offNavigate();
  assert.equal(listeners.get(desktopChannels.navigate)?.size, 0);
});
