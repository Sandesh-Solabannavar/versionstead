import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeFileAtomically } from "../dist/atomic-write.js";

test("writeFileAtomically writes owner-only files and leaves no temp file behind", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vs-atomic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "state.json");
  await writeFileAtomically(target, '{"ok":true}');
  assert.equal(await readFile(target, "utf8"), '{"ok":true}');
  assert.deepEqual(await readdir(dir), ["state.json"]);
  if (process.platform !== "win32") {
    assert.equal(statSync(target).mode & 0o777, 0o600);
  }
});

test("writeFileAtomically retries transient Windows rename locks and cleans up on permanent failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vs-atomic-win-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "runtime.json");
  let attempts = 0;
  await writeFileAtomically(target, '{"v":1}', {
    platform: "win32",
    retryDelayMs: 1,
    renameRetries: 3,
    renameFile: async (from, to) => {
      attempts++;
      if (attempts < 3) {
        const error = new Error("locked") as NodeJS.ErrnoException;
        error.code = "EBUSY";
        throw error;
      }
      await rename(from, to);
    },
  });
  assert.equal(attempts, 3);
  assert.equal(await readFile(target, "utf8"), '{"v":1}');

  // Permanent failure removes the temp file and preserves the prior content.
  await assert.rejects(
    writeFileAtomically(target, '{"v":2}', {
      platform: "win32",
      retryDelayMs: 1,
      renameRetries: 1,
      renameFile: async () => {
        const error = new Error("denied") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      },
    }),
    /denied/,
  );
  assert.equal(await readFile(target, "utf8"), '{"v":1}');
  assert.deepEqual(await readdir(dir), ["runtime.json"]);
});

test("writeFileAtomically falls back to a unique temp path when the per-PID temp path already exists", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vs-atomic-eexist-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "runtime.json");
  const occupied = `${target}.${process.pid}.tmp`;
  await writeFile(occupied, "stale-content");
  await writeFileAtomically(target, '{"fresh":true}');
  assert.equal(await readFile(target, "utf8"), '{"fresh":true}');
  // Pre-existing per-PID temp file was not overwritten and no extra temp files remain.
  assert.equal(await readFile(occupied, "utf8"), "stale-content");
  assert.deepEqual(
    (await readdir(dir)).sort(),
    [`runtime.json`, `runtime.json.${process.pid}.tmp`].sort(),
  );
});
