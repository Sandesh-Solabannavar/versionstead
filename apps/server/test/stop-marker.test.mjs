// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  bootTime,
  clearStop,
  recordStop,
  stickyStop,
  stoppedThisBoot,
  STOP_MARKER,
} from "../dist/stop-marker.js";

test("a recorded stop holds for the same boot only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vs-stop-"));
  await recordStop(dir, 1_000_000);
  assert.equal(await stoppedThisBoot(dir, 1_000_060), true);
  assert.equal(await stoppedThisBoot(dir, 1_500_000), false);
  assert.equal(existsSync(join(dir, STOP_MARKER)), false); // the other boot's marker is removed
  await recordStop(dir, 5);
  await clearStop(dir);
  await clearStop(dir);
  assert.equal(await stoppedThisBoot(dir, 5), false);
});

test("a stop is never recorded into a data directory that does not exist", async () => {
  const missing = join(await mkdtemp(join(tmpdir(), "vs-stop-")), "gone");
  await assert.rejects(recordStop(missing, 1), { code: "ENOENT" });
  assert.equal(existsSync(missing), false);
});

test("only the Windows background host keeps its stop", () => {
  assert.equal(stickyStop({ platform: "win32", mode: "background", host: "boot-task" }), true);
  /** @type {Parameters<typeof stickyStop>[0][]} */
  const others = [
    { platform: "linux", mode: "background", host: "boot-task" },
    { platform: "win32", mode: "interactive", host: "session" },
  ];
  for (const o of others) assert.equal(stickyStop(o), false);
  assert.equal(bootTime(10_000_000, 400), 9_600);
});
