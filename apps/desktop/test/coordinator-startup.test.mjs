import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCoordinatorLock } from "@versionstead/server/runtime";

// Runs in its own process: coordinator.js fixes its data directory when first imported.
test("a coordinator that exits before it is ready reports its own reason promptly", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "versionstead-coordinator-startup-"));
  const dataDir = join(temporary, "coordinator");
  process.env.VERSIONSTEAD_DATA_DIR = dataDir;
  const desktop = await import("../dist/coordinator.js");
  // The lock without a runtime descriptor makes the spawned coordinator exit at once.
  const release = acquireCoordinatorLock(dataDir);
  try {
    const started = performance.now();
    await assert.rejects(
      desktop.ensureCoordinator(),
      (error) =>
        error instanceof desktop.StartupError && /A coordinator already owns/.test(error.message),
    );
    assert.ok(performance.now() - started < 10_000, "The exit must not wait for the 30 s timeout");
  } finally {
    release();
    await rm(temporary, { recursive: true, force: true });
  }
});
