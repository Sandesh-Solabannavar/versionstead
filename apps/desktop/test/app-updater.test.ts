import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  APP_UPDATE_ERROR,
  DOWNLOAD_FIRST,
  WAIT_FOR_TOOL_UPDATE,
} from "@versionstead/contracts/desktop";
import { AppUpdateController } from "../dist/app-updater.js";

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
