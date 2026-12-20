import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearStaleGpuCachesSync,
  decodePortalColorScheme,
  GPU_CACHE_DIRECTORIES,
  GPU_CACHE_MARKER_FILE,
  parseDbusMonitorSignal,
  parseGdbusColorScheme,
  ShutdownStallGuard,
  ThemeSourceController,
  appUserModelId,
} from "../dist/startup.js";

test("clearStaleGpuCachesSync removes GPU cache folders only when the Electron version changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vs-gpu-cache-"));
  try {
    for (const name of GPU_CACHE_DIRECTORIES) {
      await mkdir(join(dir, name), { recursive: true });
      await writeFile(join(dir, name, "entry"), "old");
    }
    await writeFile(join(dir, "window-settings.json"), '{"theme":"dark"}');

    assert.equal(clearStaleGpuCachesSync(dir, "40.0.0"), true);
    for (const name of GPU_CACHE_DIRECTORIES) {
      assert.equal(existsSync(join(dir, name)), false);
    }
    assert.equal(existsSync(join(dir, "window-settings.json")), true);
    assert.equal((await readFile(join(dir, GPU_CACHE_MARKER_FILE), "utf8")).trim(), "40.0.0");

    // Re-running with the same version keeps newly created GPU caches intact.
    await mkdir(join(dir, "GPUCache"), { recursive: true });
    assert.equal(clearStaleGpuCachesSync(dir, "40.0.0"), false);
    assert.equal(existsSync(join(dir, "GPUCache")), true);

    // An Electron upgrade clears them again.
    assert.equal(clearStaleGpuCachesSync(dir, "40.1.0"), true);
    assert.equal(existsSync(join(dir, "GPUCache")), false);
    assert.equal((await readFile(join(dir, GPU_CACHE_MARKER_FILE), "utf8")).trim(), "40.1.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ShutdownStallGuard waits during the grace window and forces exit past the threshold", () => {
  let now = 1_000;
  const guard = new ShutdownStallGuard(10_000, () => now);
  assert.equal(guard.shouldForceExit(), false);
  now = 5_000;
  assert.equal(guard.shouldForceExit(), false);
  now = 10_999;
  assert.equal(guard.shouldForceExit(), false);
  now = 11_000;
  assert.equal(guard.shouldForceExit(), true);
});

test("Linux XDG portal color-scheme parsing handles ReadOne, Read, and SettingChanged signals", () => {
  assert.equal(decodePortalColorScheme(0), "light");
  assert.equal(decodePortalColorScheme(1), "dark");
  assert.equal(decodePortalColorScheme(2), "light");
  assert.equal(decodePortalColorScheme(9), null);

  assert.equal(parseGdbusColorScheme("(<<uint32 1>>,)"), "dark");
  assert.equal(parseGdbusColorScheme("(<uint32 0>,)"), "light");
  assert.equal(parseGdbusColorScheme("(<uint32 2>,)"), "light");
  assert.equal(parseGdbusColorScheme("error"), null);

  const signalDark = `signal time=1.0 sender=:1.2 -> destination=(null destination) serial=3 path=/org/freedesktop/portal/desktop; interface=org.freedesktop.portal.Settings; member=SettingChanged
   string "org.freedesktop.appearance"
   string "color-scheme"
   variant       uint32 1
`;
  const unrelatedSignal = `signal time=1.0 path=/org/freedesktop/portal/desktop; interface=org.freedesktop.portal.Settings; member=SettingChanged
   string "org.freedesktop.appearance"
   string "accent-color"
   variant       uint32 1
`;
  assert.equal(parseDbusMonitorSignal(signalDark), "dark");
  assert.equal(parseDbusMonitorSignal(unrelatedSignal), undefined);
});

test("ThemeSourceController resolves system via Linux portal while preserving explicit light/dark", () => {
  const applied: string[] = [];
  const controller = new ThemeSourceController("system", (effective) => applied.push(effective));
  controller.setSystemScheme("dark");
  assert.equal(controller.effective(), "dark");
  controller.setSource("light");
  assert.equal(controller.effective(), "light");
  // Portal updates do not override an explicit owner choice.
  controller.setSystemScheme("dark");
  assert.equal(controller.effective(), "light");
  // Returning to system picks up the latest portal value immediately.
  controller.setSource("system");
  assert.equal(controller.effective(), "dark");
  // If the Linux portal monitor disconnects and resets to null, system falls back to Electron's default.
  controller.setSystemScheme(null);
  assert.equal(controller.effective(), "system");
  assert.deepEqual(applied, ["dark", "light", "dark", "system"]);
});

test("a source run never takes the installed app's Windows identity", () => {
  const installed = appUserModelId(true);
  assert.notEqual(appUserModelId(false), installed);
  // The installer's shortcuts and its login-entry cleanup name the same ID.
  for (const [file, setting] of [
    ["scripts/dist-win.mjs", "appId: "],
    ["apps/server/src/installer-hooks.ts", "LOGIN_VALUE = "],
  ])
    assert.ok(
      readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8").includes(
        `${setting}"${installed}"`,
      ),
      file,
    );
});
