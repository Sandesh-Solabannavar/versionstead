import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  GlobalToolUpdateRunner,
  currentUpdateItems,
  previousVersionItem,
} from "../dist/global-tool-updates.js";
import { InputError } from "../../server/dist/adapters/projects.js";
import { UpdateFailure } from "../../server/dist/adapters/global-tool-updates.js";
import type { Installation } from "@versionstead/contracts/monitoring";
import {
  decodeGlobalToolUpdateBatch,
  decodeGlobalToolUpdateBatchRequest,
  decodeGlobalToolUpdateBatchStatus,
  decodeGlobalToolUpdateRuns,
  globalToolUpdateBatchActive,
} from "@versionstead/contracts/global-tool-updates";

// Partial Installations: the runner reads only these fields.
const item = {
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
async function settle(runner) {
  for (let i = 0; runner.active && i < 100; i++) await delay(10);
  assert(!runner.active);
}
test("desktop updater locks a global root, verifies before success and refreshes afterward", async () => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => {
      calls.push("resolve");
      // Fake plans in this file carry only the command the runner reports.
      return { command: "fixture" } as any;
    },
    execute: async () => {
      calls.push("execute");
      await gate;
    },
    verify: async () => {
      assert.equal(runner.read()[0].status, "verifying");
      calls.push("verify");
    },
    refresh: async () => {
      calls.push("refresh");
    },
  });
  assert.equal(runner.start(item).status, "preparing");
  assert.throws(() => runner.start({ ...item, name: "another" }), /already running/);
  await delay(0);
  assert.equal(runner.read()[0].status, "updating");
  release();
  await settle(runner);
  assert.equal(runner.read()[0].status, "succeeded");
  assert.deepEqual(calls, ["resolve", "execute", "verify", "refresh"]);
  decodeGlobalToolUpdateRuns(runner.read());
});
test("failed verification remains failed, triggers a rescan and permits a manual retry", async () => {
  let refreshes = 0;
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => ({ command: "fixture" }) as any,
    execute: async () => {},
    verify: async () => {
      throw new InputError("The installed version could not be verified.");
    },
    refresh: async () => {
      refreshes++;
    },
  });
  runner.start(item);
  await settle(runner);
  assert.equal(runner.read()[0].status, "failed");
  assert.match(runner.read()[0].message, /verified/);
  runner.start(item);
  await settle(runner);
  assert.equal(refreshes, 2);
  assert.equal(runner.read().length, 1);
});
test("desktop quit cancels manual work while keeping raw process errors out of UI results", async () => {
  let refreshed = false;
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => ({ command: "fixture" }) as any,
    execute: async (_plan, signal) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      throw new Error("credential-bearing raw stderr");
    },
    verify: async () => {
      throw new Error("must not verify");
    },
    refresh: async () => {
      refreshed = true;
    },
  });
  runner.start(item);
  await delay(0);
  await runner.close();
  assert.equal(runner.read()[0].status, "failed");
  assert(!runner.read()[0].message.includes("credential"));
  assert(refreshed);
  assert.throws(() => runner.start(item), /shutting down/);
});

const tool = (name, manager = "npm", changes = {}) =>
  ({
    id: createHash("md5").update(`${manager}:${name}`).digest("hex"),
    rootId: (manager === "npm" ? "b" : "c").repeat(32),
    manager,
    name,
    packageId: name,
    version: "1.0.0",
    availableVersion: "2.0.0",
    origin: "registry",
    updateStatus: "available",
    ...changes,
  }) as Installation;

test("Update all runs one package at a time, verifies each, rescans once, and updates npm itself last", async () => {
  const calls = [];
  let installing = 0;
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async (plan) => {
      installing++;
      assert.equal(installing, 1, "Never two installers at once");
      calls.push(`execute ${plan.command}`);
      await delay(5);
      installing--;
    },
    verify: async (_plan, candidate) => {
      calls.push(`verify ${candidate.name}`);
    },
    refresh: async () => {
      calls.push("refresh");
    },
  });
  const started = runner.startAll([tool("npm"), tool("tsx"), tool("typescript", "bun")]);
  // The returned batch is the state at return: the first package has already begun preparing.
  assert.deepEqual(
    started.items.map((entry) => [entry.name, entry.status]),
    [
      ["tsx", "preparing"],
      ["typescript", "waiting"],
      ["npm", "waiting"],
    ],
  );
  decodeGlobalToolUpdateBatch(started);
  assert(globalToolUpdateBatchActive(started));
  assert.throws(() => runner.start(tool("other")), /Update all is running/);
  assert.throws(() => runner.startAll([tool("other")]), /Another update is running/);
  await settle(runner);
  const finished = runner.readBatch();
  assert.equal(finished.status, "finished");
  assert.equal(finished.stopped, false);
  assert.equal(finished.note, null);
  assert.deepEqual(
    finished.items.map((entry) => entry.status),
    ["succeeded", "succeeded", "succeeded"],
  );
  assert.deepEqual(calls, [
    "execute tsx",
    "verify tsx",
    "execute typescript",
    "verify typescript",
    "execute npm",
    "verify npm",
    "refresh",
  ]);
  assert.deepEqual(runner.read(), [], "Update all keeps its items out of the single-update list");
  decodeGlobalToolUpdateBatch(finished);
  assert.equal(globalToolUpdateBatchActive(finished), false);
  assert.equal(decodeGlobalToolUpdateBatchStatus(null), null);
  assert.deepEqual(decodeGlobalToolUpdateBatchStatus(finished), finished);
});

test("a global location that becomes unwritable midway skips the rest of it, keeps going elsewhere, and still rescans", async () => {
  const executed = [];
  let refreshes = 0;
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async (plan) => {
      executed.push(plan.command);
      if (plan.command === "second")
        throw new InputError(
          "The global location is not writable. Update this package in an authorized terminal, then scan this PC.",
        );
    },
    verify: async () => {},
    refresh: async () => {
      refreshes++;
    },
  });
  runner.startAll([tool("first"), tool("second"), tool("third"), tool("bun-tool", "bun")]);
  await settle(runner);
  const batch = runner.readBatch();
  assert.deepEqual(
    batch.items.map((entry) => [entry.name, entry.status]),
    [
      ["first", "succeeded"],
      ["second", "failed"],
      ["third", "skipped"],
      ["bun-tool", "succeeded"],
    ],
  );
  assert.match(batch.items[1].message, /not writable/);
  assert.match(batch.items[2].message, /earlier update in this global location failed/);
  assert.deepEqual(executed, ["first", "second", "bun-tool"]);
  assert.equal(refreshes, 1);
});

test("Stop lets the package being installed finish and starts nothing after it", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async (plan, signal) => {
      if (plan.command === "first") await gate;
      assert.equal(signal.aborted, false, "Stop never interrupts an installer");
    },
    verify: async () => {},
    refresh: async () => {},
  });
  runner.startAll([tool("first"), tool("second"), tool("third", "bun")]);
  await delay(0);
  const stopping = runner.stopAll();
  assert.equal(stopping.status, "stopping");
  decodeGlobalToolUpdateBatch(stopping);
  assert(globalToolUpdateBatchActive(stopping), "A stopping batch still blocks other updates");
  assert.throws(() => runner.start(tool("other")), /Update all is running/);
  release();
  await settle(runner);
  const batch = runner.readBatch();
  assert.equal(batch.stopped, true);
  assert.deepEqual(
    batch.items.map((entry) => entry.status),
    ["succeeded", "skipped", "skipped"],
  );
  assert.match(batch.items[1].message, /Update all was stopped/);
});

test("quitting during Update all stops the running installer, starts nothing else, and still rescans", async () => {
  let refreshed = false;
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async (_plan, signal) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      throw new InputError("The update was stopped. Scan this PC before retrying.");
    },
    verify: async () => {
      throw new Error("must not verify");
    },
    refresh: async () => {
      refreshed = true;
    },
  });
  runner.startAll([tool("first"), tool("second")]);
  await delay(0);
  await runner.close();
  const batch = runner.readBatch();
  assert.equal(batch.status, "finished");
  assert.deepEqual(
    batch.items.map((entry) => entry.status),
    ["failed", "skipped"],
  );
  assert.match(batch.items[1].message, /quit/);
  assert(refreshed);
  assert.throws(() => runner.startAll([tool("third")]), /shutting down/);
});

test("Update all refuses empty, repeated, and unverified packages before anything runs", () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => assert.fail("nothing may resolve"),
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  assert.throws(() => runner.startAll([]), /no verified update/);
  assert.throws(() => runner.startAll([tool("tsx"), tool("tsx")]), /updated once/);
  assert.throws(
    () => runner.startAll([tool("tsx", "npm", { origin: "local" })]),
    /no verified update/,
  );
  // pnpm's tools get a command to copy; the app runs only npm's and Bun's updates.
  assert.throws(() => runner.startAll([tool("tsx", "pnpm")]), /no verified update/);
  assert.throws(() => runner.start(tool("tsx", "pnpm")), /no verified update/);
  assert.equal(runner.readBatch(), null);
  assert.throws(() => decodeGlobalToolUpdateBatchRequest({ items: [] }));
  assert.throws(() =>
    decodeGlobalToolUpdateBatchRequest({
      items: [{ installationId: "x", expectedVersion: "1.0.0", targetVersion: "2.0.0" }],
    }),
  );
});

test("Update all requests are checked against the coordinator's current evidence, exactly like Update now", () => {
  const installation = tool("tsx");
  // Partial snapshots: only the fields currentUpdateItems reads.
  const snapshot = (changes = {}) =>
    ({
      inventory: {
        evidence: { status: "complete" },
        updateEvidence: { status: "complete" },
        installations: [installation],
      },
      scanProgress: { active: null, queued: [] },
      ...changes,
    }) as any;
  const request = {
    installationId: installation.id,
    expectedVersion: "1.0.0",
    targetVersion: "2.0.0",
  };
  assert.deepEqual(currentUpdateItems(snapshot(), [request]), [installation]);
  assert.throws(() => currentUpdateItems(null, [request]), /This update changed/);
  assert.throws(
    () => currentUpdateItems(snapshot(), [{ ...request, expectedVersion: "0.9.0" }]),
    /This update changed/,
  );
  assert.throws(
    () => currentUpdateItems(snapshot(), [request, { ...request, installationId: "f".repeat(32) }]),
    /This update changed/,
    "One stale item refuses the whole request",
  );
  assert.throws(
    () =>
      currentUpdateItems(
        snapshot({
          scanProgress: {
            active: null,
            queued: [{ kind: "pc", targetId: "pc", targetLabel: "PC" }],
          },
        }),
        [request],
      ),
    /Wait for the PC scan/,
  );
  assert.throws(
    () =>
      currentUpdateItems(
        snapshot({ inventory: { ...snapshot().inventory, updateEvidence: { status: "failed" } } }),
        [request],
      ),
    /Scan this PC successfully/,
  );
});

test("Update all is refused while a single update is installing", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async () => {
      await gate;
    },
    verify: async () => {},
    refresh: async () => {},
  });
  runner.start(tool("single"));
  await delay(0);
  // A bun tool lives in another global location, so only the running update can refuse it.
  assert.throws(() => runner.startAll([tool("other", "bun")]), /Another update is running/);
  assert.equal(runner.readBatch(), null);
  release();
  await settle(runner);
});

test("Update all stays running and blocks other updates until its closing rescan settles", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {
      await gate;
    },
  });
  runner.startAll([tool("first")]);
  await delay(0);
  const rescanning = runner.readBatch();
  assert.equal(rescanning.items[0].status, "succeeded");
  assert.equal(rescanning.status, "running", "The rescan is still pending");
  assert.equal(runner.active, true);
  assert.throws(() => runner.start(tool("other")), /Update all is running/);
  assert.throws(() => runner.startAll([tool("other")]), /Another update is running/);
  release();
  await settle(runner);
  assert.equal(runner.readBatch().status, "finished");
});

test("a rescan that cannot start still finishes Update all, leaves a note, and frees the runner", async () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {
      throw new Error("Monitoring is unavailable.");
    },
  });
  runner.startAll([tool("first")]);
  await settle(runner);
  const batch = runner.readBatch();
  assert.equal(batch.status, "finished");
  assert.match(batch.note, /rescan could not start/);
  assert(
    Date.parse(batch.finishedAt) >= Date.parse(batch.startedAt),
    "A finished batch records when it finished",
  );
  decodeGlobalToolUpdateBatch(batch);
  runner.start(tool("again"));
  await settle(runner);
});

test("Stop after Update all finished changes nothing and never blocks later updates", async () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  assert.equal(runner.stopAll(), null, "Nothing to stop before the first Update all");
  runner.startAll([tool("first")]);
  await settle(runner);
  const finished = runner.readBatch();
  const stopped = runner.stopAll();
  assert.equal(stopped.status, "finished");
  assert.equal(stopped.stopped, false);
  assert.deepEqual(stopped, finished);
  assert.equal(runner.active, false);
  runner.start(tool("again"));
  await settle(runner);
});

test("quitting waits for the closing rescan before it resolves", async () => {
  let rescanned = false;
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: candidate.name }) as any,
    execute: async (_plan, signal) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      throw new InputError("The update was stopped. Scan this PC before retrying.");
    },
    verify: async () => {},
    refresh: async () => {
      await delay(30);
      rescanned = true;
    },
  });
  runner.startAll([tool("first"), tool("second")]);
  await delay(0);
  await runner.close();
  assert(rescanned, "close() resolved before the rescan request settled");
  assert.equal(runner.readBatch().status, "finished");
});

test("Update all verifies each package against its confirmed installation and resolved plan", async () => {
  const verified = [];
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => ({ command: `resolved ${candidate.name}` }) as any,
    execute: async () => {},
    verify: async (plan, candidate) => {
      verified.push([plan.command, candidate.name, candidate.availableVersion]);
    },
    refresh: async () => {},
  });
  runner.startAll([tool("first"), tool("second", "bun")]);
  await settle(runner);
  assert.deepEqual(verified, [
    ["resolved first", "first", "2.0.0"],
    ["resolved second", "second", "2.0.0"],
  ]);
});

test("Update all refuses a moved target, a stale update, and a PC scan that is running or failed", () => {
  const installation = tool("tsx");
  const request = {
    installationId: installation.id,
    expectedVersion: "1.0.0",
    targetVersion: "2.0.0",
  };
  const snapshot = (inventory = {}, scanProgress = { active: null, queued: [] }) =>
    ({
      inventory: {
        evidence: { status: "complete" },
        updateEvidence: { status: "complete" },
        installations: [installation],
        ...inventory,
      },
      scanProgress,
    }) as any;
  // Each case differs from the confirmed request in one way, so only its own check can refuse it.
  const changed = (installationChanges) =>
    snapshot({ installations: [{ ...installation, ...installationChanges }] });
  assert.deepEqual(currentUpdateItems(snapshot(), [request]), [installation]);
  assert.throws(
    () => currentUpdateItems(changed({ availableVersion: "2.1.0" }), [request]),
    /This update changed/,
    "A rescan moved the target after the owner confirmed 2.0.0",
  );
  assert.throws(
    () => currentUpdateItems(snapshot(), [{ ...request, targetVersion: "2.1.0" }]),
    /This update changed/,
    "The request names a target that is not available",
  );
  assert.throws(
    () => currentUpdateItems(changed({ updateStatus: "current" }), [request]),
    /This update changed/,
    "The update is no longer available",
  );
  assert.throws(
    () => currentUpdateItems(snapshot({ evidence: { status: "scanning" } }), [request]),
    /Wait for the PC scan/,
    "The PC inventory is being scanned",
  );
  assert.throws(
    () =>
      currentUpdateItems(
        snapshot({}, { active: { kind: "pc", targetId: "pc", targetLabel: "PC" }, queued: [] }),
        [request],
      ),
    /Wait for the PC scan/,
    "A PC scan is running",
  );
  assert.throws(
    () => currentUpdateItems(snapshot({ evidence: { status: "failed" } }), [request]),
    /Scan this PC successfully/,
    "The last PC scan failed",
  );
  assert.deepEqual(
    currentUpdateItems(
      snapshot({}, { active: { kind: "project", targetId: "p", targetLabel: "P" }, queued: [] }),
      [request],
    ),
    [installation],
    "A project scan does not block updating global tools",
  );
});

test("quitting while a package is still being checked never starts its installer", async () => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => {
      calls.push(`resolve ${candidate.name}`);
      await gate;
      return { command: candidate.name } as any;
    },
    execute: async () => {
      calls.push("execute");
    },
    verify: async () => {
      calls.push("verify");
    },
    refresh: async () => {
      calls.push("refresh");
    },
  });
  runner.startAll([tool("first"), tool("second")]);
  await delay(0);
  const closing = runner.close();
  release();
  await closing;
  assert.deepEqual(calls, ["resolve first", "refresh"], "No installer ran after quit");
  assert.deepEqual(
    runner.readBatch().items.map((entry) => entry.status),
    ["failed", "skipped"],
  );
});

const vendorItem: Installation = {
  id: "d".repeat(32),
  rootId: "e".repeat(32),
  vendor: "claude",
  name: "Claude Code",
  source: "Claude installer",
  scope: "user",
  channel: "Stable",
  version: "2.1.340",
  availableVersion: "2.1.353",
  updateStatus: "available",
};

test("a vendor update resolves, executes, verifies and refreshes without holding back an npm update", async () => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const runner = new GlobalToolUpdateRunner({
    resolve: async (candidate) => {
      calls.push(`resolve ${candidate.name}`);
      return { command: candidate.vendor ? "claude update" : "npm" } as any;
    },
    execute: async (plan) => {
      calls.push(`execute ${plan.command}`);
      if (plan.command === "claude update") await gate;
    },
    verify: async (_plan, candidate) => {
      calls.push(`verify ${candidate.name}`);
    },
    refresh: async () => {
      calls.push("refresh");
    },
  });
  const started = runner.start(vendorItem);
  assert.equal(started.manager, "vendor");
  assert.equal(started.packageId, "claude");
  await delay(0);
  assert.equal(runner.read()[0].status, "updating");
  assert.equal(runner.read()[0].message, "Updating Claude Code…");
  assert.equal(runner.read()[0].command, "claude update");
  assert.equal(runner.active, true);
  assert.throws(() => runner.start(vendorItem), /already running/);
  assert.throws(() => runner.startAll([tool("other")]), /Another update is running/);
  runner.start(tool("tsx"));
  await delay(10);
  assert.equal(runner.read()[1].message, "tsx updated to 2.0.0.");
  assert.equal(runner.active, true, "The vendor update still holds back Restart to install");
  calls.length = 0;
  release();
  await settle(runner);
  assert.deepEqual(calls, ["verify Claude Code", "refresh"]);
  assert.equal(runner.read()[0].status, "succeeded");
  assert.equal(runner.read()[0].message, "Claude Code updated.");
  decodeGlobalToolUpdateRuns(runner.read());
});

test("only a proven vendor install with an available update starts, and never through Update all", async () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => assert.fail("nothing may resolve"),
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  for (const changes of [
    { origin: "unknown" },
    { origin: "registry" },
    { updateStatus: "unknown" },
    { updateStatus: "current" },
    { availableVersion: null },
    { rootId: undefined },
    { vendor: undefined },
  ] as Partial<Installation>[])
    assert.throws(
      () => runner.start({ ...vendorItem, ...changes }),
      /no verified update/,
      JSON.stringify(changes),
    );
  // A paired PC's request takes this path too.
  for (const items of [[vendorItem], [tool("tsx"), vendorItem]])
    assert.throws(() => runner.startAll(items), {
      message: "A package has no verified update. Scan this PC again.",
    });
  await delay(0);
  assert.deepEqual(runner.read(), []);
  assert.equal(runner.readBatch(), null);
  assert.equal(runner.active, false);
});

test("an unexpected vendor failure names its command and keeps the raw error out of the UI", async () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => {
      throw new Error("/home/secret");
    },
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
  });
  runner.start(vendorItem);
  await settle(runner);
  assert.equal(
    runner.read()[0].message,
    'The update failed. Run "claude update" in a terminal to see why, then scan this PC.',
  );
});

test("quitting during a vendor update settles at once and does not scan the CLI being replaced", async () => {
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => ({ command: "claude update" }) as any,
    // Like the real one: closing stops the wait, not the updater.
    execute: (_plan, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () =>
          reject(
            new InputError(
              "Versionstead closed while the updater was running. Scan this PC to see the result.",
            ),
          ),
        ),
      ),
    verify: async () => assert.fail("nothing to verify"),
    refresh: async () => assert.fail("a scan would read a CLI that is being replaced"),
  });
  runner.start(vendorItem);
  await delay(0);
  assert.equal(runner.read()[0].status, "updating");
  const closing = performance.now();
  await runner.close();
  assert(performance.now() - closing < 1000);
  assert.equal(runner.read()[0].status, "failed");
  // A refresh, even one that fails, would add to this message.
  assert.equal(
    runner.read()[0].message,
    "Versionstead closed while the updater was running. Scan this PC to see the result.",
  );
});

test("a failed installer's output is kept in memory for its owner, apart from the status, until that tool runs again", async () => {
  let fail = true;
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => ({ command: "fixture" }) as any,
    execute: async () => {
      if (fail)
        throw new UpdateFailure("The package manager exited with code 1.", "npm error E404");
    },
    verify: async () => {},
    refresh: async () => {},
  });
  assert.equal(runner.readOutput(item.id), null);
  runner.start(item);
  await settle(runner);
  assert.equal(runner.readOutput(item.id), "npm error E404");
  assert.equal(JSON.stringify(runner.read()).includes("E404"), false);
  // Update all keeps it the same way, and never in the batch a paired PC reads.
  runner.startAll([item]);
  await settle(runner);
  assert.equal(runner.readBatch()!.items[0]!.status, "failed");
  assert.equal(runner.readOutput(item.id), "npm error E404");
  assert.equal(JSON.stringify(runner.readBatch()).includes("E404"), false);
  fail = false;
  runner.start(item);
  await settle(runner);
  assert.equal(runner.read()[0].status, "succeeded");
  assert.equal(runner.readOutput(item.id), null);
});

test("each update that ran is recorded with its time and result; one refused before it ran is not", async () => {
  const records: any[] = [];
  let stage = "ok";
  const runner = new GlobalToolUpdateRunner({
    resolve: async () => {
      if (stage === "refused") throw new InputError("This installation changed.");
      return { command: "fixture" } as any;
    },
    execute: async () => {},
    verify: async () => {
      if (stage === "unverified") throw new InputError("Not verified.");
    },
    refresh: async () => {},
    record: async (entry) => {
      records.push(entry);
      // A record that cannot be written never fails the update.
      throw new Error("disk full");
    },
  });
  for (stage of ["ok", "unverified", "refused"]) {
    runner.start(item);
    await settle(runner);
  }
  assert.equal(runner.read()[0].status, "failed");
  assert.deepEqual(
    records.map(({ at: _at, ...rest }) => rest),
    [true, false].map((ok) => ({
      rootId: item.rootId,
      manager: "npm",
      name: "tool",
      packageId: "tool",
      from: "1.0.0",
      to: "2.0.0",
      ok,
    })),
  );
  assert.ok(records.every(({ at }) => new Date(at).toISOString() === at));
  stage = "ok";
  runner.startAll([item]);
  await settle(runner);
  assert.equal(records.length, 3, "Update all records its packages too");
});

test("the previous version comes back only as the reverse of the newest recorded update of that tool", async () => {
  const installed = tool("tsx", "npm", {
    version: "2.0.0",
    availableVersion: null,
    updateStatus: "current",
  });
  const snapshot = (changes = {}) =>
    ({
      inventory: {
        evidence: { status: "complete" },
        updateEvidence: { status: "complete" },
        installations: [installed],
      },
      scanProgress: { active: null, queued: [] },
      ...changes,
    }) as any;
  const made = {
    at: "2026-12-25T10:00:00.000Z",
    rootId: installed.rootId,
    manager: "npm",
    name: "tsx",
    packageId: "tsx",
    from: "1.0.0",
    to: "2.0.0",
    ok: true,
  } as const;
  const request = {
    installationId: installed.id,
    expectedVersion: "2.0.0",
    targetVersion: "1.0.0",
  };
  const back = previousVersionItem(snapshot(), request, [made]);
  assert.deepEqual(back, { ...installed, availableVersion: "1.0.0", updateStatus: "available" });
  for (const [history, why] of [
    [[], "no record"],
    [[{ ...made, ok: false }], "the update failed"],
    [[{ ...made, from: "0.9.0" }], "another previous version"],
    [[made, { ...made, from: "2.0.0", to: "3.0.0" }], "a later update of the tool"],
    [[{ ...made, name: "other" }], "another tool"],
    [[{ ...made, rootId: "c".repeat(32) }], "another global location"],
    [[{ ...made, from: "2.0.0", to: "2.0.0" }], "not an earlier version"],
  ] as const)
    assert.throws(() => previousVersionItem(snapshot(), request, history), /changed since/, why);
  assert.throws(
    () => previousVersionItem(snapshot(), { ...request, expectedVersion: "2.0.1" }, [made]),
    /changed since/,
  );
  assert.throws(
    () =>
      previousVersionItem(
        snapshot({ scanProgress: { active: { kind: "pc" }, queued: [] } }),
        request,
        [made],
      ),
    /Wait for the PC scan/,
  );

  const options: unknown[] = [];
  const records: any[] = [];
  const runner = new GlobalToolUpdateRunner({
    resolve: async (_item, _signal, given) => {
      options.push(given);
      return { command: "fixture" } as any;
    },
    execute: async () => {},
    verify: async () => {},
    refresh: async () => {},
    record: async (entry) => void records.push(entry),
  });
  const run = runner.start(back, true);
  assert.deepEqual([run.previousVersion, run.targetVersion], ["2.0.0", "1.0.0"]);
  await settle(runner);
  assert.deepEqual(options, [{ back: true }]);
  assert.equal(runner.read()[0].message, "tsx is back at 1.0.0.");
  assert.deepEqual([records[0].from, records[0].to, records[0].ok], ["2.0.0", "1.0.0", true]);
  // An ordinary update asks for no way back.
  runner.start(item);
  await settle(runner);
  assert.deepEqual(options[1], { back: false });
});
