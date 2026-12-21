import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createCoordinatorEventBus,
  type CoordinatorEventKind,
  type EventSourceLike,
} from "./coordinator-events.ts";

function fakeEventSource() {
  const listeners = new Map<string, Set<() => void>>();
  let state = 1;
  const source: EventSourceLike = {
    get readyState() {
      return state;
    },
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    close() {
      state = 2;
    },
  };
  return {
    source,
    isClosed: () => state === 2,
    forceClosed() {
      state = 2;
    },
    fire(type: string) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
}

test("coordinator event bus emits ready for catch-up and forwards monitoring, progress, and application events", () => {
  const created: ReturnType<typeof fakeEventSource>[] = [];
  const bus = createCoordinatorEventBus(() => {
    const next = fakeEventSource();
    created.push(next);
    return next.source;
  });
  const events: CoordinatorEventKind[] = [];
  const statuses: boolean[] = [];
  bus.subscribe((kind) => events.push(kind));
  bus.subscribeStatus((connected) => statuses.push(connected));

  bus.start();
  assert.equal(created.length, 1);
  assert.equal(bus.isConnected(), false);

  created[0]!.fire("ready");
  assert.equal(bus.isConnected(), true);
  created[0]!.fire("monitoring");
  created[0]!.fire("progress");
  created[0]!.fire("application");

  assert.deepEqual(events, ["ready", "monitoring", "progress", "application"]);
  assert.deepEqual(statuses, [true]);

  bus.stop();
  assert.equal(created[0]!.isClosed(), true);
  assert.equal(bus.isConnected(), false);
  assert.deepEqual(statuses, [true, false]);
});

test("coordinator event bus closes cleanly and falls back when /api/events errors before ready", () => {
  const fake = fakeEventSource();
  const bus = createCoordinatorEventBus(() => fake.source);
  bus.start();
  fake.fire("error");
  assert.equal(fake.isClosed(), true);
  assert.equal(bus.isConnected(), false);
});

test("coordinator event bus reconnects with backoff when a previously healthy stream closes (e.g. 503)", async () => {
  const created: ReturnType<typeof fakeEventSource>[] = [];
  const bus = createCoordinatorEventBus(
    () => {
      const next = fakeEventSource();
      created.push(next);
      return next.source;
    },
    { reconnectBaseMs: 25 },
  );
  const events: CoordinatorEventKind[] = [];
  bus.subscribe((kind) => events.push(kind));

  bus.start();
  created[0]!.fire("ready");
  assert.equal(bus.isConnected(), true);

  // Simulate browser closing EventSource permanently on a 503 during reconnect.
  created[0]!.forceClosed();
  created[0]!.fire("error");
  assert.equal(bus.isConnected(), false);
  assert.equal(created.length, 1);

  // After backoff, the bus opens a fresh EventSource and emits ready for catch-up.
  await delay(60);
  assert.equal(created.length, 2);
  created[1]!.fire("ready");
  assert.equal(bus.isConnected(), true);
  assert.deepEqual(events, ["ready", "ready"]);

  bus.stop();
});
