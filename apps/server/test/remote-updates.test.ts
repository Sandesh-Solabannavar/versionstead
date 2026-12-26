import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeRemoteUpdateDelivery,
  decodeRemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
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

test("an app that relaunched mid-run, or before its first report, no longer keeps the host busy", async () => {
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "22222222-2222-4222-8222-222222222222";
  /** A start from `client`, accepted by the app polling as `instance`. */
  const acceptedBy = async (broker, client, instance) => {
    const poll = broker.next(undefined, instance);
    const started = broker.start(client, host, items);
    broker.result({ requestId: (await poll).start.requestId, ok: true, message: "" });
    await started;
  };
  for (const reported of [true, false]) {
    const { broker, clock } = setup();
    await acceptedBy(broker, alice, first);
    if (reported) broker.progress(batch("running"));
    // The same app polling again, and an older app that names no instance, change nothing.
    clock.now = 5;
    for (const instance of [first, undefined]) {
      const poll = broker.next(undefined, instance);
      await assert.rejects(broker.start(bob, host, items), refused(409, busy));
      // An aborted poll ends the held one, as the app's closed connection does.
      void broker.next(AbortSignal.abort());
      await poll;
    }
    // Relaunched well inside the time an app still counts as present: its batch went with it.
    clock.now = 10;
    const poll = broker.next(undefined, second);
    assert.deepEqual(
      broker.read(alice.id, host).batch,
      reported
        ? {
            ...batch("running"),
            status: "finished",
            finishedAt: new Date(5).toISOString(),
            note: `The desktop app on ${host} closed before the run finished.`,
          }
        : null,
    );
    const started = broker.start(bob, host, items);
    broker.result({ requestId: (await poll).start.requestId, ok: true, message: "" });
    await started;
  }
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

/** Starts an app update for `client` against a held poll and lets the app accept it. */
const appAccepted = async (broker, client) => {
  const poll = broker.next();
  const started = broker.startApp(client, host);
  const delivery = await poll;
  broker.result({ requestId: delivery.app.requestId, ok: true, message: "" });
  await started;
  return delivery;
};

test("an app update reaches the waiting app and does not count as a tool batch", async () => {
  const { broker } = setup();
  const delivery = await appAccepted(broker, alice);
  assert.deepEqual(delivery, {
    start: null,
    stop: false,
    app: { requestId: delivery.app.requestId, clientLabel: alice.label },
  });
  assert.deepEqual(broker.read(alice.id, host), { appRunning: true, batch: null });
  // Not a batch, so another PC's tool updates are not told that updates are running.
  await accepted(broker, bob);
});

test("an app update is refused while a tool batch runs or the app is absent", async () => {
  const { broker, clock } = setup();
  await assert.rejects(broker.startApp(alice, host), refused(409, absent));
  await accepted(broker, alice);
  broker.progress(batch("running"));
  await assert.rejects(broker.startApp(alice, host), refused(409, busy));
  clock.now += timings.presenceMs;
  await assert.rejects(broker.startApp(alice, host), refused(409, absent));
});

test("an app update may follow a tool start at once, but not another app update", async () => {
  const { broker } = setup();
  await accepted(broker, alice);
  broker.progress(batch("finished"));
  await appAccepted(broker, alice);
  await assert.rejects(broker.startApp(alice, host), refused(429, cooldown));
});

test("an app update the app refused does not hold the client back", async () => {
  const { broker } = setup();
  const poll = broker.next();
  const started = broker.startApp(alice, host);
  const { app } = await poll;
  broker.result({ requestId: app.requestId, ok: false, message: "Not here." });
  await assert.rejects(started, refused(409, "Not here."));
  await appAccepted(broker, alice);
});

test("accepting an app update clears the last report", async () => {
  const { broker } = setup();
  assert.equal(broker.appUpdate, null);
  const report = { state: { status: "error", message: "x" }, refusal: null } as const;
  broker.reportApp(report);
  await accepted(broker, bob);
  assert.deepEqual(broker.appUpdate, report, "A tool start leaves it alone");
  broker.progress(batch("finished"));
  await appAccepted(broker, alice);
  assert.equal(broker.appUpdate, null);
});

test("an app update the app never collected is dropped with its timeout", async () => {
  const { broker } = setup();
  const first = new AbortController();
  const ended = broker.next(first.signal);
  first.abort();
  await ended;
  await assert.rejects(broker.startApp(alice, host), refused(504, timeout));
  assert.equal(await broker.next(), null);
  await appAccepted(broker, alice);
});

test("a status and a delivery without app still decode", () => {
  assert.deepEqual(decodeRemoteUpdateStatus({ allowed: true, appRunning: true, batch: null }), {
    allowed: true,
    appRunning: true,
    batch: null,
  });
  assert.deepEqual(decodeRemoteUpdateDelivery({ start: null, stop: false }), {
    start: null,
    stop: false,
  });
});
