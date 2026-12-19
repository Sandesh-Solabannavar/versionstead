import assert from "node:assert/strict";
import test from "node:test";
import { RemoteUpdateBroker, RemoteUpdateRefused } from "../dist/remote-updates.js";

const timings = { holdMs: 50, ackMs: 50, presenceMs: 30, cooldownMs: 100 };
const host = "Host PC";
const alice = { id: "alice", label: "Alice's laptop" };
const bob = { id: "bob", label: "Bob's desktop" };
const items = [
  { installationId: "a".repeat(32), expectedVersion: "5.6.0", targetVersion: "5.7.2" },
];
const absent = `Versionstead's desktop app isn't running on ${host}, or nobody is signed in.`;
const busy = `Updates are already running on ${host}.`;
const timeout = `${host} did not answer in time; updates may have started there.`;
const cooldown = "Updates were started from this PC moments ago. Try again in a few seconds.";

/** @param {"running" | "finished"} status */
const batch = (status) =>
  ({
    id: "0b6e5f1e-2d1a-4c4f-9a57-2f0f1c3d9e10",
    status,
    stopped: false,
    startedAt: "2026-12-18T10:00:00.000Z",
    finishedAt: status === "finished" ? "2026-12-18T10:01:00.000Z" : null,
    note: null,
    items: [
      {
        installationId: "a".repeat(32),
        rootId: "b".repeat(32),
        manager: "npm",
        name: "typescript",
        packageId: "typescript",
        previousVersion: "5.6.0",
        targetVersion: "5.7.2",
        status: status === "finished" ? "succeeded" : "updating",
        message: "",
      },
    ],
  }) as const;

/** A broker on a hand-moved clock; hold and answer waits still run on real (short) timers. */
const setup = () => {
  const clock = { now: 0 };
  return { clock, broker: new RemoteUpdateBroker(timings, () => clock.now) };
};

/** Starts `client`'s request against a held poll and lets the app accept it. */
const accepted = async (broker, client) => {
  const poll = broker.next();
  const started = broker.start(client, host, items);
  const delivery = await poll;
  broker.result({ requestId: delivery.start.requestId, ok: true, message: "" });
  await started;
};

/** @param {number} status @param {string} message */
const refused = (status, message) => (/** @type {unknown} */ error) =>
  error instanceof RemoteUpdateRefused && error.status === status && error.message === message;

test("a start reaches the waiting app and resolves when the app accepts it", async () => {
  const { broker } = setup();
  const poll = broker.next();
  const started = broker.start(alice, host, items);
  const delivery = await poll;
  assert.equal(delivery.stop, false);
  assert.equal(delivery.start.clientLabel, alice.label);
  assert.deepEqual(delivery.start.items, items);
  broker.result({ requestId: delivery.start.requestId, ok: true, message: "" });
  await started;
});

test("a start with no waiting app is refused at once with the app-absent message", async () => {
  const { broker } = setup();
  assert.equal(broker.present(), false);
  await assert.rejects(broker.start(alice, host, items), refused(409, absent));
});

test("the app's refusal and its silence come back as 409 and 504", async () => {
  const { broker, clock } = setup();
  const poll = broker.next();
  const started = broker.start(alice, host, items);
  const { start } = await poll;
  broker.result({ requestId: "00000000-0000-0000-0000-000000000000", ok: true, message: "" });
  broker.result({ requestId: start.requestId, ok: false, message: "Updates are running here." });
  await assert.rejects(started, refused(409, "Updates are running here."));

  clock.now += timings.cooldownMs;
  const poll2 = broker.next();
  const silent = broker.start(alice, host, items);
  assert.ok((await poll2).start);
  await assert.rejects(silent, refused(504, timeout));

  // A start the app never collected is dropped with the timeout, not delivered to a later poll.
  await assert.rejects(broker.start(bob, host, items), refused(504, timeout));
  assert.equal(await broker.next(AbortSignal.abort()), null);
});

test("a second client is told updates are running and never sees the first client's batch", async () => {
  const { broker } = setup();
  const poll = broker.next();
  const started = broker.start(alice, host, items);
  await assert.rejects(broker.start(bob, host, items), refused(409, busy));
  const { start } = await poll;
  broker.result({ requestId: start.requestId, ok: true, message: "" });
  await started;
  // Accepted but no progress yet still counts as running.
  await assert.rejects(broker.start(bob, host, items), refused(409, busy));
  broker.progress(batch("running"));
  await assert.rejects(broker.start(bob, host, items), refused(409, busy));
  assert.deepEqual(broker.read(bob.id, host), { appRunning: true, batch: null });
  assert.deepEqual(broker.read(alice.id, host), { appRunning: true, batch: batch("running") });

  broker.progress({ ...batch("running"), id: "11111111-2d1a-4c4f-9a57-2f0f1c3d9e10" });
  assert.deepEqual(broker.read(alice.id, host).batch, batch("running"));

  broker.progress(batch("finished"));
  assert.deepEqual(broker.read(alice.id, host).batch, batch("finished"));
  await accepted(broker, bob);
  assert.equal(broker.read(alice.id, host).batch, null);
});

test("a batch left unfinished when the app goes away reads as finished with the closed note", async () => {
  const { broker, clock } = setup();
  await accepted(broker, alice);
  broker.progress(batch("running"));
  clock.now += timings.presenceMs;
  const { appRunning, batch: read } = broker.read(alice.id, host);
  assert.equal(appRunning, false);
  assert.deepEqual(read, {
    ...batch("running"),
    status: "finished",
    finishedAt: new Date(0).toISOString(),
    note: `The desktop app on ${host} closed before the run finished.`,
  });

  // A relaunched app does not know the old batch, so it must not block the next start.
  clock.now += timings.cooldownMs;
  await accepted(broker, alice);
});

test("the same client is held back for the cooldown", async () => {
  const { broker, clock } = setup();
  await accepted(broker, alice);
  broker.progress(batch("finished"));
  await assert.rejects(broker.start(alice, host, items), refused(429, cooldown));
  clock.now += timings.cooldownMs - 1;
  await assert.rejects(broker.start(alice, host, items), refused(429, cooldown));
  clock.now += 1;
  await accepted(broker, alice);
});

test("a start the app refused or never collected does not hold the client back; one it may have seen does", async () => {
  const { broker } = setup();
  const poll = broker.next();
  const refusedStart = broker.start(alice, host, items);
  const { start } = await poll;
  broker.result({ requestId: start.requestId, ok: false, message: "Updates are running here." });
  await assert.rejects(refusedStart, refused(409, "Updates are running here."));

  // No poll is held, so this start waits undelivered until it times out.
  await assert.rejects(broker.start(alice, host, items), refused(504, timeout));

  const poll2 = broker.next();
  const silent = broker.start(alice, host, items);
  assert.ok((await poll2).start);
  await assert.rejects(silent, refused(504, timeout));
  await assert.rejects(broker.start(alice, host, items), refused(429, cooldown));
});

test("stop from the owning client is delivered to the app; from another client it is ignored", async () => {
  const { broker } = setup();
  await accepted(broker, alice);
  broker.progress(batch("running"));

  const ignored = broker.next();
  broker.stop(bob.id);
  assert.equal(await ignored, null);

  broker.stop(alice.id);
  assert.deepEqual(await broker.next(), { start: null, stop: true });

  const held = broker.next();
  broker.stop(alice.id);
  assert.deepEqual(await held, { start: null, stop: true });

  broker.progress(batch("finished"));
  const after = broker.next();
  broker.stop(alice.id);
  assert.equal(await after, null);
});

test("a second poll ends the first, and an aborted poll ends at once", async () => {
  const { broker, clock } = setup();
  const first = broker.next();
  const controller = new AbortController();
  const second = broker.next(controller.signal);
  assert.equal(await first, null);
  assert.equal(broker.present(), true);
  clock.now = 10;
  controller.abort();
  assert.equal(await second, null);
  clock.now = 10 + timings.presenceMs - 1;
  assert.equal(broker.present(), true);
  clock.now += 1;
  assert.equal(broker.present(), false);
});

test("an already-aborted poll leaves a pending start for the next live poll", async () => {
  const { broker } = setup();
  const first = new AbortController();
  const ended = broker.next(first.signal);
  first.abort();
  await ended; // the app was just seen, so a start is accepted and queued
  const started = broker.start(alice, host, items);
  const dead = new AbortController();
  dead.abort();
  assert.equal(await broker.next(dead.signal), null);
  const delivery = await broker.next();
  assert.equal(delivery?.start?.clientLabel, alice.label);
  broker.result({ requestId: delivery.start.requestId, ok: true, message: "" });
  await started;
});

test("an older running report does not reopen a finished batch", async () => {
  const { broker } = setup();
  await accepted(broker, alice);
  broker.progress(batch("finished"));
  broker.progress(batch("running"));
  assert.equal(broker.read(alice.id, host).batch?.status, "finished");
  const poll = broker.next();
  const started = broker.start(bob, host, items);
  const delivery = await poll;
  broker.result({ requestId: delivery.start.requestId, ok: true, message: "" });
  await started;
});

test("broker.close distinguishes an undelivered start from one already handed to the desktop app", async () => {
  // Already delivered to the desktop app before shutdown: warn that updates may have started.
  const { broker: b1 } = setup();
  const poll = b1.next();
  const delivered = b1.start(alice, host, items);
  await poll;
  b1.close();
  await assert.rejects(delivered, /updates may have started on /);

  // Queued while the app was between polls (never delivered): plain stopping message.
  const { broker: b2 } = setup();
  const first = new AbortController();
  const ended = b2.next(first.signal);
  first.abort();
  await ended;
  const queued = b2.start(alice, host, items);
  b2.close();
  await assert.rejects(
    queued,
    (error: unknown) =>
      error instanceof RemoteUpdateRefused && error.message === "Monitoring is stopping.",
  );
});
