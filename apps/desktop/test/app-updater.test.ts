import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  APP_UPDATE_ERROR,
  DOWNLOAD_FIRST,
  WAIT_FOR_COMMAND,
  WAIT_FOR_TOOL_UPDATE,
} from "@versionstead/contracts/desktop";
import {
  AppUpdateController,
  INSTALL_RECORD_FILE,
  relaunchAppImage,
  replaceAppImage,
  summarizeUpdaterLog,
} from "../dist/app-updater.js";

const leak = () => new Error("ENOENT C:\\Users\\x\\AppData\\Local\\versionstead-updater");

/** A stand-in for electron-updater's `autoUpdater`; each test sets what its calls do. */
function fakeUpdater() {
  const calls: string[] = [];
  const fake = Object.assign(new EventEmitter(), {
    calls,
    /** @type {unknown[]} */
    installArgs: [],
    /** @type {() => Promise<{ isUpdateAvailable: boolean } | null>} */
    check: async () => ({ isUpdateAvailable: true }),
    /** @type {() => Promise<unknown>} */
    download: async () => {
      fake.emit("update-available", { version: "0.5.0" });
      fake.emit("download-progress", { transferred: 50, total: 100, percent: 50 });
      fake.emit("update-downloaded", { version: "0.5.0" });
    },
    checkForUpdates() {
      calls.push("checkForUpdates");
      return fake.check();
    },
    downloadUpdate() {
      calls.push("downloadUpdate");
      return fake.download();
    },
    /** @param {boolean} isSilent @param {boolean} isForceRunAfter */
    quitAndInstall(isSilent, isForceRunAfter) {
      calls.push("quitAndInstall");
      fake.installArgs.push([isSilent, isForceRunAfter]);
    },
  });
  return fake;
}

/** @param {ReturnType<typeof fakeUpdater> | null} updater @param {Partial<ConstructorParameters<typeof AppUpdateController>[0]>} [deps] */
function controllerFor(updater, deps = {}) {
  const published: unknown[] = [];
  const restarts = { count: 0 };
  const controller = new AppUpdateController({
    updater,
    toolUpdateActive: () => false,
    closeActions: async () => {
      updater?.calls.push("closeActions");
    },
    publish: (state) => published.push(state),
    restart: () => {
      restarts.count++;
    },
    ...deps,
  });
  return { controller, published, restarts };
}

test("a download checks once, follows progress and ends downloaded", async () => {
  const updater = fakeUpdater();
  const { controller, published } = controllerFor(updater);
  assert.deepEqual(controller.read(), { status: "idle" });
  assert.deepEqual(await controller.download(), { status: "downloaded", version: "0.5.0" });
  assert.deepEqual(published.at(-1), { status: "downloaded", version: "0.5.0" });
  assert.ok(published.some((state) => (state as any).percent === 50));
  assert.deepEqual(updater.calls, ["checkForUpdates", "downloadUpdate"]);
});

test("a second click while downloading starts nothing", async () => {
  const updater = fakeUpdater();
  updater.download = () => {
    updater.emit("update-available", { version: "0.5.0" });
    return new Promise(() => {});
  };
  const { controller } = controllerFor(updater);
  void controller.download();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.read().status, "downloading");
  await controller.download();
  assert.deepEqual(updater.calls, ["checkForUpdates", "downloadUpdate"]);
});

/** A download that never ends by itself; the library's token ends it with a rejection, as a cancel does. */
function hungDownload(updater: ReturnType<typeof fakeUpdater>, progress = false) {
  const token = { cancelled: 0, cancel: () => {} };
  updater.check = async () => ({ isUpdateAvailable: true, cancellationToken: token }) as any;
  updater.download = () => {
    updater.emit("update-available", { version: "0.5.0" });
    if (progress) updater.emit("download-progress", { transferred: 50, total: 100 });
    return new Promise((_resolve, reject) => {
      token.cancel = () => {
        token.cancelled++;
        reject(new Error("cancelled"));
      };
    });
  };
  return token;
}
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test("Cancel ends a download, hands the library its own token, and leaves Download update on offer", async () => {
  const updater = fakeUpdater();
  const token = hungDownload(updater);
  const given: unknown[] = [];
  const downloadUpdate = updater.downloadUpdate;
  updater.downloadUpdate = function (...args: unknown[]) {
    given.push(args[0]);
    return downloadUpdate.call(this);
  } as any;
  const { controller, published } = controllerFor(updater);
  // Nothing to cancel yet.
  assert.deepEqual(controller.cancel(), { status: "idle" });
  const downloading = controller.download();
  await tick();
  assert.equal(controller.read().status, "downloading");
  assert.equal(given[0], token, "The download runs under the token the check returned");
  assert.deepEqual(controller.cancel(), { status: "idle" });
  assert.equal(token.cancelled, 1);
  // The rejected download is no error: the owner asked for it.
  assert.deepEqual(await downloading, { status: "idle" });
  assert.deepEqual(published.at(-1), { status: "idle" });
  // A finished download, and an install, are not cancelled.
  const done = fakeUpdater();
  const finished = controllerFor(done).controller;
  await finished.download();
  assert.deepEqual(finished.cancel(), { status: "downloaded", version: "0.5.0" });
});

test("a check or a download that stops making progress ends with its own message, and can be tried again", async () => {
  const stalled = "The update stopped making progress. Check the network and try again.";
  // A download: progress resets the wait, silence ends it and cancels the transfer.
  const updater = fakeUpdater();
  const token = hungDownload(updater, true);
  const { controller } = controllerFor(updater, { stallMs: 60 });
  const downloading = controller.download();
  await tick(40);
  updater.emit("download-progress", { transferred: 60, total: 100 });
  await tick(40);
  assert.equal(controller.read().status, "downloading", "Progress came 40 ms ago");
  assert.deepEqual(await downloading, { status: "error", message: stalled });
  assert.equal(token.cancelled, 1);
  // Try again starts a new check.
  updater.check = async () => ({ isUpdateAvailable: false });
  assert.deepEqual(await controller.download(), { status: "current" });

  // A check that never answers cannot be cancelled, but it is no longer waited for.
  const silent = fakeUpdater();
  silent.check = () => new Promise(() => {});
  const waiting = controllerFor(silent, { stallMs: 30 }).controller;
  void waiting.download();
  await tick(80);
  assert.deepEqual(waiting.read(), { status: "error", message: stalled });
  // A downloaded update waits for the owner as long as it takes.
  const done = fakeUpdater();
  const finished = controllerFor(done, { stallMs: 20 }).controller;
  await finished.download();
  await tick(60);
  assert.equal(finished.read().status, "downloaded");
});

test("nothing newer reads as current", async () => {
  for (const result of [{ isUpdateAvailable: false }, null]) {
    const updater = fakeUpdater();
    updater.check = async () => result;
    const { controller } = controllerFor(updater);
    assert.deepEqual(await controller.download(), { status: "current" });
    assert.deepEqual(updater.calls, ["checkForUpdates"]);
  }
});

test("a failed check or download is the fixed error, without the library's text", async () => {
  const failures: ((updater: ReturnType<typeof fakeUpdater>) => void)[] = [
    (updater) => {
      updater.check = async () => {
        throw leak();
      };
    },
    (updater) => {
      updater.download = async () => {
        throw leak();
      };
    },
    (updater) => {
      updater.download = async () => {
        updater.emit("error", leak());
      };
    },
  ];
  for (const fail of failures) {
    const updater = fakeUpdater();
    fail(updater);
    const { controller, published } = controllerFor(updater);
    await controller.download();
    assert.deepEqual(controller.read(), { status: "error", message: APP_UPDATE_ERROR });
    assert.doesNotMatch(JSON.stringify(published), /Users/);
  }
});

test("an update event without a usable version is the fixed error", async () => {
  const updater = fakeUpdater();
  updater.download = async () => {
    updater.emit("update-available", { version: "" });
  };
  const { controller } = controllerFor(updater);
  await controller.download();
  assert.deepEqual(controller.read(), { status: "error", message: APP_UPDATE_ERROR });
});

test("Try again after an error checks again", async () => {
  const updater = fakeUpdater();
  const succeed = updater.check;
  updater.check = async () => {
    throw leak();
  };
  const { controller } = controllerFor(updater);
  await controller.download();
  assert.equal(controller.read().status, "error");
  updater.check = succeed;
  await controller.download();
  assert.equal(updater.calls.filter((call) => call === "checkForUpdates").length, 2);
  assert.deepEqual(controller.read(), { status: "downloaded", version: "0.5.0" });
});

test("install waits for a This PC update", async () => {
  const updater = fakeUpdater();
  const { controller } = controllerFor(updater, { toolUpdateActive: () => true });
  await controller.download();
  assert.deepEqual(await controller.install(), {
    state: { status: "downloaded", version: "0.5.0" },
    refusal: WAIT_FOR_TOOL_UPDATE,
  });
  assert.deepEqual(updater.calls, ["checkForUpdates", "downloadUpdate"]);
});

test("install waits for a running project command, and goes ahead once it has ended", async () => {
  const updater = fakeUpdater();
  let running = true;
  const { controller } = controllerFor(updater, { commandActive: () => running });
  await controller.download();
  assert.deepEqual(await controller.install(), {
    state: { status: "downloaded", version: "0.5.0" },
    refusal: WAIT_FOR_COMMAND,
  });
  // Nothing was closed: the command is still running.
  assert.deepEqual(updater.calls, ["checkForUpdates", "downloadUpdate"]);
  running = false;
  assert.equal((await controller.install()).refusal, null);
  assert.equal(updater.calls.at(-1), "quitAndInstall");
});

test("install closes the app's work first, then installs silently and relaunches", async () => {
  const updater = fakeUpdater();
  const { controller } = controllerFor(updater, {
    closeActions: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      updater.calls.push("closeActions");
    },
  });
  await controller.download();
  updater.calls.length = 0;
  const installing = { status: "installing", version: "0.5.0" };
  assert.deepEqual(await controller.install(), { state: installing, refusal: null });
  assert.deepEqual(updater.calls, ["closeActions", "quitAndInstall"]);
  assert.deepEqual(updater.installArgs, [[true, true]]);
  assert.deepEqual(await controller.install(), { state: installing, refusal: null });
  assert.deepEqual(updater.calls, ["closeActions", "quitAndInstall"]);
});

test("an install whose closing work fails shows the error and restarts the app", async () => {
  const updater = fakeUpdater();
  const { controller, restarts } = controllerFor(updater, {
    closeActions: async () => {
      throw leak();
    },
  });
  await controller.download();
  const { state, refusal } = await controller.install();
  assert.deepEqual(state, { status: "error", message: APP_UPDATE_ERROR });
  assert.equal(refusal, null);
  assert.equal(restarts.count, 1);
  assert.ok(!updater.calls.includes("quitAndInstall"));
});

test("an install the updater cannot start shows the error and restarts the app", async () => {
  const updater = fakeUpdater();
  const { controller, restarts } = controllerFor(updater);
  await controller.download();
  await controller.install();
  assert.ok(updater.calls.includes("quitAndInstall"));
  assert.equal(restarts.count, 0);
  updater.emit("error", leak());
  updater.emit("error", leak());
  assert.deepEqual(controller.read(), { status: "error", message: APP_UPDATE_ERROR });
  assert.equal(restarts.count, 1);
});

test("an error outside an install does not restart", async () => {
  const updater = fakeUpdater();
  updater.download = async () => {
    throw leak();
  };
  const { controller, restarts } = controllerFor(updater);
  await controller.download();
  updater.emit("error", leak());
  assert.equal(controller.read().status, "error");
  assert.equal(restarts.count, 0);
});

test("an install before a download is refused", async () => {
  const updater = fakeUpdater();
  const { controller } = controllerFor(updater);
  assert.deepEqual(await controller.install(), {
    state: { status: "idle" },
    refusal: DOWNLOAD_FIRST,
  });
  assert.deepEqual(updater.calls, []);
});

test("a build without the updater reports unsupported and does nothing", async () => {
  let closed = false;
  const { controller, published } = controllerFor(null, {
    closeActions: async () => {
      closed = true;
    },
  });
  assert.deepEqual(controller.read(), { status: "unsupported" });
  assert.deepEqual(await controller.download(), { status: "unsupported" });
  assert.deepEqual(await controller.install(), {
    state: { status: "unsupported" },
    refusal: DOWNLOAD_FIRST,
  });
  assert.equal(closed, false);
  assert.deepEqual(published, []);
});

test("the state survives with no window", async () => {
  const { controller } = controllerFor(fakeUpdater(), { publish: () => {} });
  await controller.download();
  assert.deepEqual(controller.read(), { status: "downloaded", version: "0.5.0" });
});

test("an error emitted during checkForUpdates is not overwritten with current when check resolves null", async () => {
  for (const resolved of [null, { isUpdateAvailable: false }]) {
    const updater = fakeUpdater();
    updater.check = async () => {
      updater.emit("error", leak());
      return resolved;
    };
    const { controller } = controllerFor(updater);
    assert.deepEqual(await controller.download(), { status: "error", message: APP_UPDATE_ERROR });
    assert.deepEqual(controller.read(), { status: "error", message: APP_UPDATE_ERROR });
  }
});

test("install refuses cleanly without closing runners when the cached installer vanished", async () => {
  const updater = fakeUpdater();
  updater.download = async () => {
    updater.emit("update-available", { version: "0.5.0" });
    updater.emit("update-downloaded", {
      version: "0.5.0",
      downloadedFile: "/tmp/vanished-installer.exe",
    });
  };
  let exists = false;
  const { controller, restarts } = controllerFor(updater, { fileExists: () => exists });
  await controller.download();
  assert.deepEqual(await controller.install(), {
    state: { status: "error", message: APP_UPDATE_ERROR },
    refusal: null,
  });
  assert.ok(!updater.calls.includes("closeActions"));
  assert.ok(!updater.calls.includes("quitAndInstall"));
  assert.equal(restarts.count, 0);
  // Once re-downloaded and present on disk, install proceeds normally.
  exists = true;
  await controller.download();
  await controller.install();
  assert.ok(updater.calls.includes("closeActions"));
  assert.ok(updater.calls.includes("quitAndInstall"));
});

test("install writes desktop-update-install.json and flags unapplied updates after the grace window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vs-updater-record-"));
  try {
    let now = 1_000_000;
    const updater = fakeUpdater();
    const { controller } = controllerFor(updater, {
      userDataDir: dir,
      currentVersion: "0.4.0",
      now: () => now,
      installGraceMs: 50,
    });
    await controller.download();
    await controller.install();
    const recordPath = join(dir, INSTALL_RECORD_FILE);
    const saved = JSON.parse(await readFile(recordPath, "utf8"));
    assert.deepEqual(saved, {
      fromVersion: "0.4.0",
      targetVersion: "0.5.0",
      startedAt: 1_000_000,
    });

    // Launching on the new version clears the record silently.
    const upgraded = controllerFor(fakeUpdater(), {
      userDataDir: dir,
      currentVersion: "0.5.0",
      now: () => now + 10_000,
    });
    assert.equal(await upgraded.controller.checkInstallRecord(), true);
    assert.equal(existsSync(recordPath), false);
    assert.deepEqual(upgraded.controller.read(), { status: "idle" });

    // Launching on the old version past the grace window reports the unapplied update and cleans up.
    await writeFile(recordPath, JSON.stringify(saved));
    const stalled = controllerFor(fakeUpdater(), {
      userDataDir: dir,
      currentVersion: "0.4.0",
      now: () => now + 60,
      installGraceMs: 50,
    });
    assert.equal(await stalled.controller.checkInstallRecord(), false);
    assert.equal(existsSync(recordPath), false);
    assert.equal(stalled.controller.read().status, "error");
    assert.match((stalled.controller.read() as { message: string }).message, /0\.5\.0/);

    // Launching on the old version inside the grace window waits before reporting failure.
    await writeFile(recordPath, JSON.stringify({ ...saved, startedAt: 2_000_000 }));
    const pending = controllerFor(fakeUpdater(), {
      userDataDir: dir,
      currentVersion: "0.4.0",
      now: () => 2_000_010,
      installGraceMs: 40,
    });
    await pending.controller.checkInstallRecord();
    assert.deepEqual(pending.controller.read(), { status: "idle" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(pending.controller.read().status, "error");
    assert.equal(existsSync(recordPath), false);
    pending.controller.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent download() calls while an install record is being removed run only once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vs-updater-race-"));
  try {
    const updater = fakeUpdater();
    const { controller } = controllerFor(updater, {
      userDataDir: dir,
      currentVersion: "0.4.0",
    });
    const [first, second] = await Promise.all([controller.download(), controller.download()]);
    assert.deepEqual(first, { status: "downloaded", version: "0.5.0" });
    assert.equal(second.status, "checking");
    assert.deepEqual(updater.calls, ["checkForUpdates", "downloadUpdate"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeUpdaterLog extracts only safe error codes and drops paths, usernames, and URLs", () => {
  assert.equal(
    summarizeUpdaterLog({ code: "ERR_UPDATER_ZIP_FILE_NOT_FOUND" }),
    "ERR_UPDATER_ZIP_FILE_NOT_FOUND",
  );
  assert.equal(summarizeUpdaterLog({ statusCode: 503 }), "HTTP_503");
  assert.equal(summarizeUpdaterLog("Error: ENOENT C:\\Users\\owner\\secret\\setup.exe"), "ENOENT");
  assert.equal(summarizeUpdaterLog("HttpError: 404 Not Found\n  at ..."), "HTTP_404");
  assert.equal(summarizeUpdaterLog(new Error("HttpError: 502 Bad Gateway")), "HTTP_502");
  // Capitalized words starting with E (like usernames) must never be echoed.
  assert.equal(summarizeUpdaterLog("cannot open C:\\Users\\EMILY\\AppData\\x"), null);
  assert.equal(summarizeUpdaterLog("Failed https://user:pw@example.com/latest.yml"), null);
});

test("replaceAppImage swaps the file in whole, and a failed swap keeps the old one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vs-appimage-"));
  try {
    const appImage = join(dir, "Versionstead-x86_64.AppImage");
    const downloaded = join(dir, "download");
    await writeFile(appImage, "old", { mode: 0o755 });

    assert.throws(() => replaceAppImage(downloaded, appImage), /ENOENT/);
    assert.equal(await readFile(appImage, "utf8"), "old");

    await writeFile(downloaded, "new", { mode: 0o600 });
    replaceAppImage(downloaded, appImage);
    assert.equal(await readFile(appImage, "utf8"), "new");
    if (process.platform !== "win32") assert.equal((await stat(appImage)).mode & 0o777, 0o755);
    assert.deepEqual(await readdir(dir), ["Versionstead-x86_64.AppImage"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "relaunchAppImage starts the file only once the old app is gone",
  { skip: process.platform === "win32" },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "vs relaunch-"));
    const old = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const appImage = join(dir, "app $(touch injected)");
      const started = join(dir, "started");
      await writeFile(appImage, `#!/bin/sh\ntouch '${started}'\n`, { mode: 0o755 });
      relaunchAppImage(appImage, old.pid);
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(existsSync(started), false);
      old.kill();
      for (let i = 0; i < 100 && !existsSync(started); i++)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(existsSync(started), true);
    } finally {
      old.kill();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
