import assert from "node:assert/strict";
import test from "node:test";
import {
  APP_UPDATE_ERROR,
  DOWNLOAD_FIRST,
  WAIT_FOR_COMMAND,
  WAIT_FOR_TOOL_UPDATE,
  decodeAppUpdateState,
} from "@versionstead/contracts/desktop";
import { installRefusal, nextAppUpdateState } from "../dist/app-update-state.js";

const downloading: import("@versionstead/contracts/desktop").AppUpdateState = {
  status: "downloading",
  version: "0.5.0",
  percent: 0,
  transferred: 0,
  total: 0,
};
const downloaded: import("@versionstead/contracts/desktop").AppUpdateState = {
  status: "downloaded",
  version: "0.5.0",
};

test("a check, a download with progress and a finished download read as one sequence", () => {
  const checking = nextAppUpdateState({ status: "idle" }, { type: "checking" });
  const available = nextAppUpdateState(checking, { type: "available", version: "0.5.0" });
  const progress = nextAppUpdateState(available, {
    type: "progress",
    transferred: 54_000_000,
    total: 128_000_000,
  });
  const done = nextAppUpdateState(progress, { type: "downloaded", version: "0.5.0" });
  assert.deepEqual(checking, { status: "checking" });
  assert.deepEqual(progress, {
    status: "downloading",
    version: "0.5.0",
    percent: 42,
    transferred: 54000000,
    total: 128000000,
  });
  assert.deepEqual(done, downloaded);
  for (const s of [checking, available, progress, done]) decodeAppUpdateState(s);
});

test("an unknown download size reads as 0 percent, never NaN", () => {
  for (const total of [0, Number.NaN]) {
    const s = nextAppUpdateState(downloading, { type: "progress", transferred: 5, total });
    assert.ok(s.status === "downloading");
    assert.equal(s.percent, 0);
    assert.equal(s.total, 0);
    assert.ok(Number.isInteger(s.percent) && Number.isInteger(s.transferred));
    decodeAppUpdateState(s);
  }
});

test("progress outside a download changes nothing", () => {
  for (const s of [{ status: "idle" }, downloaded, { status: "current" }]) {
    assert.equal(nextAppUpdateState(s as any, { type: "progress", transferred: 1, total: 2 }), s);
  }
});

test("a cancel ends a check or a download and nothing else", () => {
  const idle = { status: "idle" };
  assert.deepEqual(nextAppUpdateState(downloading, { type: "cancelled" }), idle);
  assert.deepEqual(nextAppUpdateState({ status: "checking" }, { type: "cancelled" }), idle);
  for (const s of [downloaded, { status: "installing", version: "0.5.0" }, { status: "current" }])
    assert.equal(nextAppUpdateState(s as any, { type: "cancelled" }), s);
});

test("an error from any state is the fixed message", () => {
  const error = { status: "error", message: APP_UPDATE_ERROR };
  assert.deepEqual(nextAppUpdateState(downloading, { type: "error" }), error);
  assert.deepEqual(
    nextAppUpdateState({ status: "installing", version: "0.5.0" }, { type: "error" }),
    error,
  );
  assert.deepEqual(nextAppUpdateState(error as any, { type: "checking" }), {
    status: "checking",
  });
  decodeAppUpdateState(error);
});

test("installing starts only from a finished download", () => {
  const installing = { status: "installing", version: "0.5.0" };
  assert.deepEqual(nextAppUpdateState(downloaded, { type: "installing" }), installing);
  decodeAppUpdateState(installing);
  const idle = { status: "idle" } as const;
  assert.equal(nextAppUpdateState(idle, { type: "installing" }), idle);
});

test("an unsupported updater never changes", () => {
  const unsupported = { status: "unsupported" } as const;
  for (const event of [
    { type: "checking" },
    { type: "not-available" },
    { type: "available", version: "1" },
    { type: "progress", transferred: 1, total: 2 },
    { type: "downloaded", version: "1" },
    { type: "error" },
    { type: "installing" },
  ] as import("../dist/app-update-state.js").UpdaterEvent[]) {
    assert.deepEqual(nextAppUpdateState(unsupported, event), { status: "unsupported" });
  }
});

test("install is refused before a download and while a This PC update runs", () => {
  assert.equal(installRefusal({ status: "idle" }, false), DOWNLOAD_FIRST);
  assert.equal(installRefusal(downloaded, true), WAIT_FOR_TOOL_UPDATE);
  assert.equal(installRefusal(downloaded, false), null);
  // The restart would stop a project command the owner started, so it waits for that too.
  assert.equal(installRefusal(downloaded, false, true), WAIT_FOR_COMMAND);
  assert.equal(installRefusal(downloaded, true, true), WAIT_FOR_TOOL_UPDATE);
  assert.equal(installRefusal({ status: "idle" }, false, true), DOWNLOAD_FIRST);
});

test("the contract rejects a percent above 100", () => {
  assert.throws(() =>
    decodeAppUpdateState({
      status: "downloading",
      version: "1",
      percent: 101,
      transferred: 0,
      total: 0,
    }),
  );
});
