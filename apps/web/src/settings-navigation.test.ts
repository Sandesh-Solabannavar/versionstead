import assert from "node:assert/strict";
import test from "node:test";
import {
  desktopSettingRows,
  searchSettings,
  settingTargetId,
  workspaceHref,
} from "./settings-navigation.ts";

test("settings search finds actual controls across sections, ignores case, and matches every word", () => {
  assert.deepEqual(searchSettings("  "), []);
  assert.equal(searchSettings("CONTRAST")[0]?.target, "setting-contrast");
  assert.equal(searchSettings("appearance font").length, 2);
  assert.deepEqual(searchSettings("connections scan"), []);
  assert.equal(
    searchSettings("scanning automatically")[0]?.target,
    "setting-scan-selected-repositories-automatically",
  );
  assert.equal(searchSettings("tailscale")[0]?.path, "/settings/connections");
  assert.equal(searchSettings("quiet")[0]?.path, "/settings/notifications");
  assert.equal(searchSettings("end of life")[0]?.path, "/settings/notifications");
  assert.equal(searchSettings("version")[0]?.path, "/settings/general");
  assert.equal(searchSettings("github")[0]?.path, "/settings/source-control");
  assert.equal(searchSettings("ssh")[0]?.path, "/settings/connections");
  assert.equal(searchSettings("shortcuts")[0]?.path, "/settings/keybindings");
  assert.equal(settingTargetId("Glass opacity"), "setting-glass-opacity");
  assert.equal(searchSettings("cooldown")[0]?.target, "setting-release-cooldown");
  assert.equal(
    searchSettings("deps.dev")[0]?.target,
    "setting-use-deps-dev-for-release-age-license-and-provenance",
  );
  assert.equal(searchSettings("watch-only")[0]?.target, "setting-notify-about-watch-only-projects");
  assert.ok(searchSettings("notify about").some((item) => item.target === "setting-notify-about"));
  assert.equal(searchSettings("quiet")[0]?.target, "setting-quiet-hours");
  assert.equal(searchSettings("delivery")[0]?.target, "setting-notification-delivery");
  assert.equal(searchSettings("digest")[0]?.target, "setting-notification-delivery");
  assert.equal(searchSettings("daily digest")[0]?.target, "setting-notification-delivery");
  assert.equal(searchSettings("diagnostics")[0]?.target, "setting-health-checks");
  assert.equal(searchSettings("database")[0]?.target, "setting-health-checks");
  assert.equal(searchSettings("checklist")[0]?.target, "setting-setup-checklist");
});

test("desktop-only settings are found only where the desktop app shows them", () => {
  const login = "Open Versionstead at login";
  assert.equal(searchSettings("startup", [login])[0]?.target, "setting-open-versionstead-at-login");
  assert.equal(
    searchSettings("open at login", [login])[0]?.target,
    "setting-open-versionstead-at-login",
  );
  assert.equal(searchSettings("logs folder", ["Logs folder"])[0]?.target, "setting-logs-folder");
  assert.deepEqual(
    searchSettings("logs folder", [login]),
    [],
    "an older desktop app has no such row",
  );
  assert.deepEqual(searchSettings("logs folder"), []);
  assert.deepEqual(searchSettings("startup"), [], "a browser has no login setting to land on");
});

test("the desktop rows follow the bridge methods they need", (t) => {
  const bridge = (methods: object) =>
    Object.assign(globalThis, { window: { versionstead: methods } });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  assert.deepEqual(desktopSettingRows(), []);
  const login = { loginItem: () => {}, setLoginItem: () => {} };
  bridge(login);
  assert.deepEqual(desktopSettingRows(), ["Open Versionstead at login"]);
  bridge({ ...login, openLogsFolder: () => {} });
  assert.deepEqual(desktopSettingRows(), ["Open Versionstead at login", "Logs folder"]);
  bridge({ sendTestNotification: () => {} });
  assert.deepEqual(desktopSettingRows(), ["Test notification"]);
  bridge({ openProject: () => {}, platform: "linux" });
  assert.deepEqual(desktopSettingRows(), ["Editor for projects", "Terminal for projects"]);
  assert.equal(searchSettings("vs code", desktopSettingRows())[0]?.label, "Editor for projects");
  bridge({ showShortcut: () => {}, setShowShortcut: () => {} });
  assert.deepEqual(desktopSettingRows(), ["Show Versionstead from any app"]);
  assert.equal(
    searchSettings("global hotkey", desktopSettingRows())[0]?.label,
    "Show Versionstead from any app",
  );
  bridge({ openProject: () => {}, platform: "win32" });
  assert.deepEqual(desktopSettingRows(), [], "Windows has no choice of either yet");
  bridge({ sendTestNotification: () => {} });
  assert.equal(
    searchSettings("test notification", desktopSettingRows())[0]?.path,
    "/settings/notifications",
  );
  assert.deepEqual(searchSettings("test notification"), [], "a browser has no such row");
});

test("Back keeps the last workspace filter and remote PC while rejecting utility and external URLs", () => {
  for (const href of [
    "/",
    "/pc",
    "/projects",
    "/service",
    "/?status=updates#findings",
    "/computers/pc-123",
  ])
    assert.equal(workspaceHref(href), href);
  for (const href of [
    "/settings/general",
    "/unknown",
    "//example.com/pc",
    "https://example.com/pc",
    "/\\example.com/pc",
    "/computers/",
    "/computers/pc/extra",
  ])
    assert.equal(workspaceHref(href), null);
});
