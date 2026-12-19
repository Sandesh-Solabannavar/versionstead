import assert from "node:assert/strict";
import test from "node:test";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  claimChunkReload,
  installChunkReloadGuard,
} from "./chunk-reload.ts";

test("claimChunkReload enforces a cooldown so permanently failing lazy chunks never loop, while later upgrades recover", () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
  const t0 = 1_700_000_000_000;
  assert.equal(claimChunkReload(storage, { now: t0 }), true);
  // Repeating inside the cooldown (even after page load) stays blocked so the error boundary stays visible.
  assert.equal(claimChunkReload(storage, { now: t0 + 1_000 }), false);
  assert.equal(claimChunkReload(storage, { now: t0 + CHUNK_RELOAD_COOLDOWN_MS - 1 }), false);
  // After the cooldown elapses, a long-lived tray window can recover automatically on a later upgrade.
  assert.equal(claimChunkReload(storage, { now: t0 + CHUNK_RELOAD_COOLDOWN_MS }), true);
  assert.equal(claimChunkReload(storage, { now: t0 + CHUNK_RELOAD_COOLDOWN_MS + 1 }), false);
});

test("installChunkReloadGuard does not clear the cooldown marker when window load fires", () => {
  const map = new Map<string, string>();
  const listeners = new Map<string, Set<(event: Event) => void>>();
  let reloads = 0;
  const fakeWindow = {
    sessionStorage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    },
    location: {
      reload() {
        reloads++;
      },
    },
    addEventListener(type: string, listener: (event: Event) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  const cleanup = installChunkReloadGuard(fakeWindow as unknown as Window);
  const fire = (type: string) => {
    let prevented = false;
    const event = {
      preventDefault() {
        prevented = true;
      },
    } as Event;
    for (const listener of listeners.get(type) ?? []) listener(event);
    return prevented;
  };
  // First chunk 404 reloads once.
  assert.equal(fire("vite:preloadError"), true);
  assert.equal(reloads, 1);
  // Window load fires before the lazy route chunk fails again: must NOT clear the cooldown or loop.
  fire("load");
  assert.equal(fire("vite:preloadError"), false);
  assert.equal(reloads, 1);
  cleanup();
});

test("claimChunkReload fails closed when storage is missing, corrupt, or throws", () => {
  assert.equal(claimChunkReload(null), false);
  assert.equal(claimChunkReload(undefined), false);
  const corrupt = {
    getItem: () => "not-a-timestamp",
    setItem: () => {},
  };
  assert.equal(claimChunkReload(corrupt), false);
  const broken = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  assert.equal(claimChunkReload(broken), false);
});
