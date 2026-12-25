import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readUpdateHistory, recordUpdate } from "../dist/update-history.js";

const record = (index: number) => ({
  at: new Date(Date.UTC(2026, 11, 25, 0, 0, index % 60)).toISOString(),
  rootId: "b".repeat(32),
  manager: "npm" as const,
  name: `tool-${index}`,
  packageId: `tool-${index}`,
  from: "1.0.0",
  to: "2.0.0",
  ok: index % 2 === 0,
});

test("the update record is kept on disk in order, newest 200, and writes made together are all kept", async (t) => {
  const directory = join(await mkdtemp(join(tmpdir(), "versionstead-history-")), "data");
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.deepEqual(await readUpdateHistory(directory), [], "No folder yet is no record");
  await Promise.all([0, 1, 2].map((index) => recordUpdate(directory, record(index))));
  assert.deepEqual(await readUpdateHistory(directory), [record(0), record(1), record(2)]);
  if (process.platform !== "win32")
    assert.equal((await stat(join(directory, "tool-update-history.json"))).mode & 0o777, 0o600);
  for (let index = 3; index < 205; index++) void recordUpdate(directory, record(index));
  await recordUpdate(directory, record(205));
  const kept = await readUpdateHistory(directory);
  assert.equal(kept.length, 200);
  assert.deepEqual([kept[0]!.name, kept.at(-1)!.name], ["tool-6", "tool-205"]);
});

test("an update record that cannot be read is no record, and the next update starts a new one", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "versionstead-history-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "tool-update-history.json");
  for (const contents of ["{", JSON.stringify([{ ...record(0), to: "2.0.0; rm -rf" }])]) {
    await writeFile(file, contents);
    assert.deepEqual(await readUpdateHistory(directory), []);
  }
  await recordUpdate(directory, record(1));
  assert.deepEqual(await readUpdateHistory(directory), [record(1)]);
});
