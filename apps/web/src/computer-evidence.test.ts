import assert from "node:assert/strict";
import test from "node:test";
import {
  computerStatus,
  latestEvidence,
  pollApplicationSnapshot,
  staleEvidence,
} from "./computer-evidence.ts";

const computer = (id: string, snapshotDigest: string | null) => ({ id, snapshotDigest });
const held = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([id, digest]) => [id, { digest }]));
const none = new Map<string, string>();

test("evidence is fetched for each PC whose latest digest the page does not hold", () => {
  const computers = [
    computer("a", "d1"),
    computer("b", "d2"),
    computer("c", null),
    computer("d", "d4"),
  ];
  const stale = (entries: Record<string, string>) =>
    staleEvidence(computers, held(entries), none).map(({ id }) => id);
  assert.deepEqual(stale({}), ["a", "b", "d"]);
  assert.deepEqual(stale({ a: "d1", b: "old" }), ["b", "d"]);
  assert.deepEqual(stale({ a: "d1", b: "d2", d: "d4" }), []);
  // A PC that has sent nothing has nothing to fetch, whatever the page holds for its id.
  assert.deepEqual(staleEvidence([computer("c", null)], held({ c: "d1" }), none), []);
  // A PC that is no longer connected is never fetched, and its held evidence is never read.
  assert.deepEqual(stale({ gone: "d9", a: "d1", b: "d2", d: "d4" }), []);
});

test("a failed read waits for Retry or newer evidence, and older evidence held meanwhile is superseded", () => {
  const pc = computer("a", "d2");
  const failed = new Map([["a", "d2"]]);
  assert.equal(latestEvidence(computer("a", null), held({}), none), "none");
  assert.equal(latestEvidence(pc, held({}), none), "loading");
  assert.equal(latestEvidence(pc, held({}), failed), "failed");
  assert.deepEqual(staleEvidence([pc], held({}), failed), [], "a failed read is not repeated");
  // Retry forgets the failure, so the read happens again.
  assert.deepEqual(staleEvidence([pc], held({}), none), [pc]);
  // Newer evidence is read although the previous read failed.
  assert.deepEqual(staleEvidence([computer("a", "d3")], held({}), failed), [computer("a", "d3")]);
  // Evidence from an earlier digest is not the latest while the latest loads or failed to load.
  assert.equal(latestEvidence(pc, held({ a: "d1" }), none), "loading");
  assert.equal(latestEvidence(pc, held({ a: "d1" }), failed), "failed");
  // Once the latest arrives (after a Retry), the earlier failure no longer counts.
  assert.equal(latestEvidence(pc, held({ a: "d2" }), failed), "current");
});

test("pollApplicationSnapshot does not store an ETag when body decoding fails, preventing a stuck 304 loop", async () => {
  let state = { etag: null as string | null, polledText: null as string | null };
  const sentHeaders: (string | null)[] = [];

  // First response has a valid ETag header, but a corrupt body that fails decode.
  await assert.rejects(
    pollApplicationSnapshot({
      etag: state.etag,
      polledText: state.polledText,
      fetchApplication: async (ifNoneMatch) => {
        sentHeaders.push(ifNoneMatch);
        return { etag: '"tag-1"', text: async () => "{corrupt" };
      },
      decode: (text) => JSON.parse(text),
    }),
  );
  // ETag was NOT saved because decode threw, so the next poll sends no If-None-Match and receives 200.
  assert.equal(state.etag, null);

  const ok = await pollApplicationSnapshot({
    etag: state.etag,
    polledText: state.polledText,
    fetchApplication: async (ifNoneMatch) => {
      sentHeaders.push(ifNoneMatch);
      return { etag: '"tag-1"', text: async () => '{"ok":true}' };
    },
    decode: (text) => JSON.parse(text) as { ok: boolean },
  });
  state = { etag: ok.etag, polledText: ok.polledText };
  assert.equal(state.etag, '"tag-1"');
  assert.deepEqual(ok.snapshot, { ok: true });

  // Third poll sends If-None-Match and accepts 304 without re-decoding.
  const notModified = await pollApplicationSnapshot({
    etag: state.etag,
    polledText: state.polledText,
    fetchApplication: async (ifNoneMatch) => {
      sentHeaders.push(ifNoneMatch);
      return null;
    },
    decode: () => {
      throw new Error("should not decode on 304");
    },
  });
  assert.equal(notModified.snapshot, undefined);
  assert.equal(notModified.etag, '"tag-1"');
  assert.deepEqual(sentHeaders, [null, null, '"tag-1"']);
});

test("a PC that has sent nothing yet is connecting, never connected", () => {
  const status = (over: object) => computerStatus({ error: null, snapshotDigest: "d1", ...over });
  assert.deepEqual(status({}), { label: "Connected", tone: "connected" });
  assert.deepEqual(status({ snapshotDigest: null }), { label: "Connecting…", tone: "idle" });
  assert.equal(status({ error: "Unreachable" }).label, "Disconnected");
  assert.equal(status({ error: "Unreachable", enabled: false }).label, "Disabled");
});
