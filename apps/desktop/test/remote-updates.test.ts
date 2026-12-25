import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runRemoteUpdates } from "../dist/remote-updates.js";
import { GlobalToolUpdateRunner } from "../dist/global-tool-updates.js";
import type { Installation } from "@versionstead/contracts/monitoring";
import { type AppUpdateState, WAIT_FOR_TOOL_UPDATE } from "@versionstead/contracts/desktop";
import {
  decodeGlobalToolUpdateBatch,
  decodeRemoteAppUpdate,
} from "@versionstead/contracts/global-tool-updates";

// Partial Installation and snapshot: only the fields the runner and currentUpdateItems read.
const installation = {
  id: "a".repeat(32),
  rootId: "b".repeat(32),
  manager: "npm",
  name: "tool",
  packageId: "tool",
  version: "1.0.0",
  availableVersion: "2.0.0",
  origin: "registry",
  updateStatus: "available",
} as Installation;
const snapshot = async () =>
  ({
    inventory: {
      evidence: { status: "complete" },
      updateEvidence: { status: "complete" },
      installations: [installation],
    },
    scanProgress: { active: null, queued: [] },
  }) as any;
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

/** The app updater's stand-in: `download` and `install` move it through the given states. */
function updater(
  steps: { initial?: AppUpdateState; download?: AppUpdateState[]; refusal?: string } = {},
) {
  const calls: string[] = [];
  let state: AppUpdateState = steps.initial ?? { status: "idle" };
  const queue = [...(steps.download ?? [])];
  return {
    calls,
    read: () => {
      const current = state;
      // The download moves on between two looks, as the real one does.
      if (calls.includes("download") && queue.length) state = queue.shift()!;
      return current;
    },
    download: async () => {
      calls.push("download");
      if (queue.length) state = queue.shift()!;
      return state;
    },
    install: async () => {
      calls.push("install");
      if (steps.refusal === undefined) state = { status: "installing", version: "2.0.0" };
      return { state, refusal: steps.refusal ?? null };
    },
  };
}
const downloading: AppUpdateState = {
  status: "downloading",
  version: "2.0.0",
  percent: 10,
  transferred: 1,
  total: 10,
};
const downloaded: AppUpdateState = { status: "downloaded", version: "2.0.0" };
const appStart = () =>
  Response.json({ start: null, stop: false, app: { requestId, clientLabel: "Laptop" } });
const idleRunner = (active = false) =>
  ({ active, readBatch: () => null, startAll: () => assert.fail(), stopAll: () => null }) as any;

/**
 * A coordinator stand-in: `next` serves the scripted queue (a Response, or a function returning one)
 * and, once it is empty, ends the loop; POSTs are recorded.
 */
function harness(script: Array<Response | (() => Promise<Response> | Response)>) {
  const controller = new AbortController();
  const calls: string[] = [];
  const results: any[] = [];
  const progress: any[] = [];
  const reports: any[] = [];
  const delays: number[] = [];
  return {
    calls,
    results,
    progress,
    reports,
    app: updater(),
    commandActive: () => false,
    delays,
    signal: controller.signal,
    /** Resolves at once, but as a macrotask so a watcher cannot starve the loop. */
    sleep: async (ms: number) => {
      delays.push(ms);
      await new Promise((resolve) => setImmediate(resolve));
    },
    notify: (label: string, kind: string) =>
      calls.push(kind === "tools" ? `notify ${label}` : `notify ${label} ${kind}`),
    request: async (path: string, init?: RequestInit) => {
      // Kept out of `calls`: every run reports the updater's state once before its first poll.
      if (path === "/api/remote-updates/app") {
        reports.push(decodeRemoteAppUpdate(JSON.parse(String(init?.body))));
        return accepted();
      }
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
  let finishedPosted: () => void = () => {};
  const posted = new Promise((resolve) => {
    finishedPosted = () => resolve(undefined);
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => ({ command: "fixture" }) as any,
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
    resolve: async () => ({ command: "fixture" }) as any,
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  const finished: string[] = [];
  let retried: () => void = () => {};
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
  const request = async (path: string, init?: RequestInit) => {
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
  let current: any = local;
  let stops = 0;
  const runner = {
    readBatch: () => current,
    startAll: () => {
      current = remote;
      return remote;
    },
    stopAll: () => {
      stops++;
      return current;
    },
  } as any;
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
  const request = async (path: string, init?: RequestInit) =>
    path === "/api/remote-updates/progress" ? accepted() : io.request(path, init);
  await runRemoteUpdates({ ...io, request, runner, snapshot });
  assert.equal(stops, 1, "A later stop does not reach a batch started locally");
  assert.equal(io.results[0]?.ok, true);
});

test("every poll of one app carries the id it gave itself, and another app gives another", async () => {
  const runner = { readBatch: () => null } as any;
  const names = async () => {
    const seen: (string | undefined)[] = [];
    const io = harness([new Response(null, { status: 204 }), new Response(null, { status: 204 })]);
    await runRemoteUpdates({
      ...io,
      runner,
      snapshot,
      request: (path, init) => {
        if (path === "/api/remote-updates/next")
          seen.push((init?.headers as Record<string, string> | undefined)?.["X-Versionstead-App"]);
        return io.request(path, init);
      },
    });
    return seen;
  };
  const first = await names();
  assert.equal(first.length, 3);
  assert.match(first[0]!, /^[0-9a-f-]{36}$/);
  assert.equal(new Set(first).size, 1);
  assert.notEqual((await names())[0], first[0]);
});

test("a failing coordinator is retried with growing waits up to 10 s", async () => {
  const failed = () => Promise.reject(new Error("connection refused"));
  const unavailable = () => new Response("unavailable", { status: 503 });
  const runner = {
    readBatch: () => null,
    startAll: () => assert.fail("must not start"),
    stopAll: () => null,
  } as any;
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

/** A poll that stays open while the update runs, as the real one does. */
const held = async () => {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
  return new Response(null, { status: 204 });
};
/** Runs one delivered app update to its end against `app`. */
async function updateApp(
  app: ReturnType<typeof updater>,
  active = false,
  commandActive: () => boolean = () => false,
) {
  const io = harness([appStart(), held]);
  await runRemoteUpdates({ ...io, app, runner: idleRunner(active), commandActive, snapshot });
  return io;
}

test("a delivered app update downloads, then installs", async () => {
  const app = updater({ download: [downloading, downloaded] });
  const io = await updateApp(app);
  assert.deepEqual(io.results, [{ requestId, ok: true, message: "" }]);
  assert(io.calls.includes("notify Laptop app"));
  assert.deepEqual(app.calls, ["download", "install"]);
});

test("an app update continues a download already running or finished", async () => {
  const running = updater({ initial: downloading, download: [downloading, downloaded] });
  await updateApp(running);
  assert.deepEqual(running.calls, ["download", "install"]);
  const ready = updater({ initial: downloaded });
  await updateApp(ready);
  assert.equal(ready.calls.filter((call) => call === "install").length, 1);
});

test("an app update is refused when it cannot run", async () => {
  const unsupported = updater({ initial: { status: "unsupported" } });
  assert.deepEqual((await updateApp(unsupported)).results, [
    {
      requestId,
      ok: false,
      message: "This copy of Versionstead cannot update itself. Update it on that PC.",
    },
  ]);
  const busy = updater();
  assert.deepEqual((await updateApp(busy, true)).results, [
    { requestId, ok: false, message: WAIT_FOR_TOOL_UPDATE },
  ]);
  assert.deepEqual([...unsupported.calls, ...busy.calls], []);
});

const COMMAND_RUNNING =
  "A project command is running on that PC. Update Versionstead once it finishes, or stop it there.";

test("an app update is refused while a project command runs", async () => {
  const app = updater();
  const io = await updateApp(app, false, () => true);
  assert.deepEqual(io.results, [{ requestId, ok: false, message: COMMAND_RUNNING }]);
  assert.deepEqual(app.calls, []);
});

test("a project command started during the download keeps the update from installing", async () => {
  const app = updater({ download: [downloading, downloaded] });
  const io = await updateApp(app, false, () => app.calls.includes("download"));
  assert.equal(io.results[0]?.ok, true);
  assert.deepEqual(app.calls, ["download"]);
  assert.deepEqual(io.reports.at(-1), { state: downloaded, refusal: COMMAND_RUNNING });
});

test("a failed download is reported and not installed", async () => {
  const failed: AppUpdateState = { status: "error", message: "No download." };
  const app = updater({ download: [downloading, failed] });
  const io = await updateApp(app);
  assert.deepEqual(app.calls, ["download"]);
  assert.deepEqual(io.reports.at(-1), { state: failed, refusal: null });
});

test("an install refusal is reported", async () => {
  const app = updater({ download: [downloaded], refusal: WAIT_FOR_TOOL_UPDATE });
  const io = await updateApp(app);
  assert.deepEqual(io.reports.at(-1), { state: downloaded, refusal: WAIT_FOR_TOOL_UPDATE });
});

test("the first report after an accepted app update is not the state from before it", async () => {
  const old: AppUpdateState = { status: "error", message: "Old failure." };
  const app = updater({ initial: old, download: [downloading, downloaded] });
  const order: string[] = [];
  const io = harness([appStart(), held]);
  const request = async (path: string, init?: RequestInit) => {
    if (path === "/api/remote-updates/result") order.push("result");
    if (path === "/api/remote-updates/app") order.push(JSON.parse(String(init?.body)).state.status);
    return io.request(path, init);
  };
  await runRemoteUpdates({ ...io, request, app, runner: idleRunner(), snapshot });
  assert.equal(order[0], "error", "The state at start");
  assert.equal(order[1], "result");
  assert(!order.slice(2).includes("error"), order.join(", "));
  assert(order.length > 2, "The accepted update is reported");
});

test("the updater's state is reported at start and again after the coordinator was lost", async () => {
  const none = () => new Response(null, { status: 204 });
  const io = harness([none(), none(), () => Promise.reject(new Error("refused")), none()]);
  const seen: number[] = [];
  const request = async (path: string, init?: RequestInit) => {
    if (path === "/api/remote-updates/next") seen.push(io.reports.length);
    return io.request(path, init);
  };
  await runRemoteUpdates({ ...io, request, runner: idleRunner(), snapshot });
  assert.deepEqual(seen, [1, 1, 1, 2, 2]);
});

test("closing the app during the download ends the watch without installing", async () => {
  const app = updater({ initial: downloading });
  const io = harness([appStart()]);
  await runRemoteUpdates({ ...io, app, runner: idleRunner(), snapshot });
  assert.deepEqual(app.calls, ["download"]);
});
