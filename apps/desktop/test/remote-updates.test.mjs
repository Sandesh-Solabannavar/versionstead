// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runRemoteUpdates } from "../dist/remote-updates.js";
import { GlobalToolUpdateRunner } from "../dist/global-tool-updates.js";
import { decodeGlobalToolUpdateBatch } from "@versionstead/contracts/global-tool-updates";

/** @typedef {import("@versionstead/contracts/monitoring").Installation} Installation */
// Partial Installation and snapshot: only the fields the runner and currentUpdateItems read.
const installation = /** @type {Installation} */ ({
  id: "a".repeat(32),
  rootId: "b".repeat(32),
  manager: "npm",
  name: "tool",
  packageId: "tool",
  version: "1.0.0",
  availableVersion: "2.0.0",
  origin: "registry",
  updateStatus: "available",
});
const snapshot = async () =>
  /** @type {any} */ ({
    inventory: {
      evidence: { status: "complete" },
      updateEvidence: { status: "complete" },
      installations: [installation],
    },
    scanProgress: { active: null, queued: [] },
  });
const requestId = "1".repeat(8) + "-1111-1111-1111-" + "1".repeat(12);
const start = (expectedVersion = "1.0.0") =>
  Response.json({
    start: {
      requestId,
      clientLabel: "Laptop",
      items: [{ installationId: installation.id, expectedVersion, targetVersion: "2.0.0" }],
    },
    stop: false,
  });
const stop = () => Response.json({ start: null, stop: true });
const accepted = () => Response.json({ accepted: true });

/**
 * A coordinator stand-in: `next` serves the scripted queue (a Response, or a function returning one)
 * and, once it is empty, ends the loop; POSTs are recorded.
 * @param {Array<Response | (() => Promise<Response> | Response)>} script
 */
function harness(script) {
  const controller = new AbortController();
  /** @type {string[]} */
  const calls = [];
  /** @type {any[]} */
  const results = [];
  /** @type {any[]} */
  const progress = [];
  /** @type {number[]} */
  const delays = [];
  return {
    calls,
    results,
    progress,
    delays,
    signal: controller.signal,
    /** Resolves at once, but as a macrotask so a watcher cannot starve the loop. */
    sleep: async (/** @type {number} */ ms) => {
      delays.push(ms);
      await new Promise((resolve) => setImmediate(resolve));
    },
    notify: (/** @type {string} */ label) => calls.push(`notify ${label}`),
    request: async (/** @type {string} */ path, /** @type {RequestInit | undefined} */ init) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/remote-updates/result") {
        results.push(JSON.parse(String(init?.body)));
        return accepted();
      }
      if (path === "/api/remote-updates/progress") {
        progress.push(decodeGlobalToolUpdateBatch(JSON.parse(String(init?.body))));
        return accepted();
      }
      assert.equal(path, "/api/remote-updates/next");
      const next = script.shift();
      if (next === undefined) {
        controller.abort();
        return new Response(null, { status: 204 });
      }
      return typeof next === "function" ? next() : next;
    },
  };
}

test("a delivered start runs through the runner, is acknowledged, notifies, and reports progress until finished", async () => {
  /** @type {() => void} */
  let finishedPosted = () => {};
  const posted = new Promise((resolve) => {
    finishedPosted = () => resolve(undefined);
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => /** @type {any} */ ({ command: "fixture" }),
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  const io = harness([
    start(),
    async () => {
      await posted;
      return new Response(null, { status: 204 });
    },
  ]);
  const running = runRemoteUpdates({ ...io, runner, snapshot });
  const watch = setInterval(() => {
    if (io.progress.at(-1)?.status === "finished") finishedPosted();
  }, 1);
  await running;
  clearInterval(watch);
  assert.deepEqual(io.calls.slice(0, 3), [
    "GET /api/remote-updates/next",
    "POST /api/remote-updates/result",
    "notify Laptop",
  ]);
  assert.deepEqual(io.results, [{ requestId, ok: true, message: "" }]);
  const batch = runner.readBatch();
  assert.equal(batch?.status, "finished");
  assert.equal(batch?.items[0]?.status, "succeeded");
  assert(io.progress.length >= 1);
  assert(io.progress.every((entry) => entry.id === batch?.id));
  assert.equal(io.progress.filter((entry) => entry.status === "finished").length, 1);
  assert.deepEqual(io.progress.at(-1), batch);
  for (let i = 1; i < io.progress.length; i++)
    assert.notDeepEqual(io.progress[i], io.progress[i - 1], "Only changes are posted");
  assert(
    io.delays.every((ms) => ms === 500),
    "Progress is checked every 500 ms",
  );
});

test("a finished state the coordinator did not accept is posted again", async () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => /** @type {any} */ ({ command: "fixture" }),
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  /** @type {string[]} */
  const finished = [];
  /** @type {() => void} */
  let retried = () => {};
  const twice = new Promise((resolve) => {
    retried = () => resolve(undefined);
  });
  const io = harness([
    start(),
    async () => {
      // Bounded, so a missing retry fails the assertion below instead of hanging the test.
      await Promise.race([twice, delay(2000)]);
      return new Response(null, { status: 204 });
    },
  ]);
  const request = async (
    /** @type {string} */ path,
    /** @type {RequestInit | undefined} */ init,
  ) => {
    const batch = path === "/api/remote-updates/progress" && JSON.parse(String(init?.body));
    if (batch?.status !== "finished") return io.request(path, init);
    finished.push(batch.id);
    if (finished.length === 1) return new Response("unavailable", { status: 503 });
    retried();
    return accepted();
  };
  await runRemoteUpdates({ ...io, request, runner, snapshot });
  assert.equal(finished.length, 2, "The finished state is posted again, then the watch ends");
  assert.equal(finished[1], runner.readBatch()?.id);
});

test("a stale item is refused back to the coordinator with the runner's message and nothing starts", async () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => assert.fail("must not resolve"),
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  const io = harness([start("0.9.0")]);
  await runRemoteUpdates({ ...io, runner, snapshot });
  assert.deepEqual(io.results, [
    {
      requestId,
      ok: false,
      message: "This update changed. Scan this PC and review the current version.",
    },
  ]);
  assert.equal(runner.readBatch(), null);
  assert(!io.calls.some((call) => call.startsWith("notify")));
  assert.deepEqual(io.progress, []);
});

test("a stop stops only the batch this PC's remote request started", async () => {
  const local = { id: "2".repeat(8) + "-2222-2222-2222-" + "2".repeat(12), status: "running" };
  const remote = { id: "3".repeat(8) + "-3333-3333-3333-" + "3".repeat(12), status: "running" };
  /** @type {any} */
  let current = local;
  let stops = 0;
  const runner = /** @type {any} */ ({
    readBatch: () => current,
    startAll: () => {
      current = remote;
      return remote;
    },
    stopAll: () => {
      stops++;
      return current;
    },
  });
  // Progress is not decoded here: the stand-in batches carry only an id and a status.
  const io = harness([
    stop(),
    () => {
      assert.equal(stops, 0, "A stop never ends a batch started on this PC");
      return start();
    },
    stop(),
    () => {
      assert.equal(stops, 1);
      current = local;
      return stop();
    },
  ]);
  const request = async (
    /** @type {string} */ path,
    /** @type {RequestInit | undefined} */ init,
  ) => (path === "/api/remote-updates/progress" ? accepted() : io.request(path, init));
  await runRemoteUpdates({ ...io, request, runner, snapshot });
  assert.equal(stops, 1, "A later stop does not reach a batch started locally");
  assert.equal(io.results[0]?.ok, true);
});

test("a failing coordinator is retried with growing waits up to 10 s", async () => {
  const failed = () => Promise.reject(new Error("connection refused"));
  const unavailable = () => new Response("unavailable", { status: 503 });
  const runner = /** @type {any} */ ({
    readBatch: () => null,
    startAll: () => assert.fail("must not start"),
    stopAll: () => null,
  });
  const io = harness([
    failed,
    unavailable,
    failed,
    unavailable,
    failed,
    failed,
    new Response(null, { status: 204 }),
    failed,
  ]);
  await runRemoteUpdates({ ...io, runner, snapshot });
  assert.deepEqual(io.delays, [1000, 2000, 4000, 8000, 10_000, 10_000, 1000]);
});
