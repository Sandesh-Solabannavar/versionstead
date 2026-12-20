import assert from "node:assert/strict";
import test from "node:test";
import {
  CLEAR_SPOKEN_AFTER_MS,
  FOCUS_SETTLE_MS,
  createAnnouncer,
  type AnnouncerDocument,
  type LiveRegionElement,
} from "./announce.ts";

function fakeDocument() {
  const regions: (LiveRegionElement & { attrs: Record<string, string> })[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const doc: AnnouncerDocument = {
    body: {
      append(node) {
        regions.push(node as LiveRegionElement & { attrs: Record<string, string> });
      },
    },
    createElement() {
      const attrs: Record<string, string> = {};
      return {
        className: "",
        textContent: "",
        attrs,
        setAttribute(name: string, value: string) {
          attrs[name] = value;
        },
      } as LiveRegionElement & { attrs: Record<string, string> };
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
  };
  const fire = (type: string) => {
    for (const listener of listeners.get(type) ?? []) listener();
  };
  return { doc, regions, fire };
}

test("announcer alternates polite regions, deduplicates by source, delays on focusin, and clears stale text", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { doc, regions, fire } = fakeDocument();
  const announcer = createAnnouncer(doc);
  t.after(() => announcer.dispose());

  announcer.announce("First notice", "rule");
  announcer.announce("Superseded notice", "rule");
  assert.equal(regions.length, 2);
  assert.equal(regions[0]?.attrs["aria-live"], "polite");
  assert.equal(regions[0]?.attrs["aria-atomic"], "true");

  // Focus movement resets the settle timer so speech is not cut off.
  t.mock.timers.tick(FOCUS_SETTLE_MS - 50);
  assert.equal(regions[0]?.textContent, "");
  fire("focusin");
  t.mock.timers.tick(100);
  assert.equal(regions[0]?.textContent, "");

  // Once focus settles, the latest message for the source is written to the first region.
  t.mock.timers.tick(FOCUS_SETTLE_MS);
  assert.equal(regions[0]?.textContent, "Superseded notice");
  assert.equal(regions[1]?.textContent, "");

  // A repeated identical message writes to the second region so screen readers speak it again.
  announcer.announce("Superseded notice", "rule");
  t.mock.timers.tick(FOCUS_SETTLE_MS);
  assert.equal(regions[0]?.textContent, "");
  assert.equal(regions[1]?.textContent, "Superseded notice");

  // Stale text clears automatically after CLEAR_SPOKEN_AFTER_MS.
  t.mock.timers.tick(CLEAR_SPOKEN_AFTER_MS);
  assert.equal(regions[0]?.textContent, "");
  assert.equal(regions[1]?.textContent, "");
});

test("cancel drops both queued and spoken announcements for a source", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { doc, regions } = fakeDocument();
  const announcer = createAnnouncer(doc);
  t.after(() => announcer.dispose());

  announcer.announce("Queued", "undo");
  announcer.cancel("undo");
  t.mock.timers.tick(FOCUS_SETTLE_MS);
  assert.equal(regions[0]?.textContent, "");

  announcer.announce("Spoken", "undo");
  t.mock.timers.tick(FOCUS_SETTLE_MS);
  assert.equal(regions[0]?.textContent, "Spoken");
  announcer.cancel("undo");
  assert.equal(regions[0]?.textContent, "");
});
