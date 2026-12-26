import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decodeMonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { doctorCommand, restoreCommand } from "../dist/cli.js";
import { DATABASE_FILE, readRuntime } from "../dist/runtime.js";
import { inspectDatabase, MonitoringStorage } from "../dist/storage.js";

const binPath = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

/** Static schema v1 snapshot fixture frozen at its wire shape (never generated dynamically). */
function frozenV1Snapshot(projectPath: string) {
  return {
    protocolVersion: 1,
    runtime: {
      startedAt: "2026-10-03T10:00:00.000Z",
      mode: "interactive",
      host: "session",
      platform: "linux",
      packaged: false,
      nextScanAt: null,
    },
    device: {
      id: "07ca676f-a5ae-4283-a932-b14992c46058",
      label: "workstation-v1",
      platform: "linux",
    },
    settings: {
      paused: true,
      pcIntervalMinutes: 360,
      projectIntervalMinutes: 45,
      notifyNewFindings: true,
      notificationScope: "all",
      notifyWatchOnly: false,
      quietHours: null,
      digestAt: null,
      releaseCooldownDays: 3,
      useDepsDev: true,
    },
    inventory: {
      collector: "npm-bun-global-v1",
      managers: [],
      evidence: {
        status: "not-scanned",
        lastAttempt: null,
        lastSuccess: null,
        coverage: [],
        errors: [],
      },
      updateEvidence: {
        status: "not-scanned",
        lastAttempt: null,
        lastSuccess: null,
        coverage: [],
        errors: [],
      },
      installations: [],
    },
    projects: [
      {
        id: "b2afede6-dd1d-4ff1-96a1-d6ab29e99a37",
        name: "fixture-app",
        path: projectPath,
        mode: "maintained",
        packageManager: "pnpm",
        manifestPath: join(projectPath, "package.json"),
        lockfilePath: join(projectPath, "pnpm-lock.yaml"),
        evidence: {
          status: "complete",
          lastAttempt: "2026-10-03T10:05:00.000Z",
          lastSuccess: "2026-10-03T10:05:00.000Z",
          coverage: ["Checked 1 direct dependency."],
          errors: [],
        },
        dependencies: [],
        createdAt: "2026-10-03T10:00:00.000Z",
      },
    ],
    findings: [
      {
        id: "frozen-finding-v1",
        kind: "update",
        subjectId: "b2afede6-dd1d-4ff1-96a1-d6ab29e99a37",
        subjectLabel: "fixture-app",
        name: "typescript",
        packageName: "typescript",
        installedVersion: "5.5.0",
        availableVersion: "5.6.0",
        severity: "low",
        source: "npm registry",
        description: "Minor update available.",
        advisoryUrl: null,
        detectedAt: "2026-10-03T10:05:00.000Z",
        lastSeenAt: "2026-10-03T10:05:00.000Z",
      },
    ],
    history: [],
    notifications: [],
    notificationNextAt: null,
    resolvedFindings: [],
    findingRules: [],
    features: "settings-repositories-connections-v1",
    notificationsWaiting: 0,
    scanProgress: {
      active: null,
      queued: [],
    },
    notificationSummary: null,
  };
}

async function waitForRuntime(dataDir: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runtime = await readRuntime(dataDir);
    if (runtime) return runtime;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for coordinator runtime.json");
}

test("the compiled coordinator upgrades a frozen v1 SQLite database end-to-end and passes doctor", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-migration-e2e-"));
  const dataDir = join(root, "data");
  const projectDir = join(root, "fixture-app");
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const dbPath = join(dataDir, DATABASE_FILE);
  const v1Db = new DatabaseSync(dbPath);
  try {
    v1Db.exec(`
      CREATE TABLE monitoring_state (
        id INTEGER PRIMARY KEY CHECK(id=1),
        snapshot TEXT NOT NULL,
        due TEXT NOT NULL,
        notified TEXT NOT NULL
      );
      PRAGMA user_version = 1;
    `);
    v1Db
      .prepare("INSERT INTO monitoring_state (id, snapshot, due, notified) VALUES (1, ?, ?, ?)")
      .run(
        JSON.stringify(frozenV1Snapshot(projectDir)),
        JSON.stringify({ pc: 0 }),
        JSON.stringify([]),
      );
  } finally {
    v1Db.close();
  }

  // Launch the real compiled coordinator binary against the frozen v1 database.
  const child = spawn(
    process.execPath,
    [binPath, "--port", "0", "--data-dir", dataDir, "--mode", "interactive", "--host", "session"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });

  const runtime = await waitForRuntime(dataDir);
  const response = await fetch(`${runtime.origin}/api/monitoring`, {
    headers: { Authorization: `Bearer ${runtime.token}` },
  });
  assert.equal(response.status, 200);
  const liveSnapshot = decodeMonitoringSnapshot(await response.json());
  assert.equal(liveSnapshot.device.id, "07ca676f-a5ae-4283-a932-b14992c46058");
  assert.equal(liveSnapshot.settings.paused, true);
  assert.equal(liveSnapshot.settings.projectIntervalMinutes, 45);
  assert.equal(liveSnapshot.projects.length, 1);
  assert.equal(liveSnapshot.projects[0]?.name, "fixture-app");
  assert.equal(liveSnapshot.findings.length, 1);
  assert.equal(liveSnapshot.findings[0]?.id, "frozen-finding-v1");

  // Confirm v1 pre-migration backup exists intact alongside the upgraded v2 database.
  const backupPath = join(dataDir, "monitoring.v1-backup.sqlite");
  assert.equal(existsSync(backupPath), true);
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  try {
    assert.equal(
      (backup.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      1,
    );
  } finally {
    backup.close();
  }

  // Request graceful shutdown and verify doctor reports a healthy v2 database.
  const stopResponse = await fetch(`${runtime.origin}/api/shutdown`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${runtime.token}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(stopResponse.status, 200);
  assert.equal(await exited, 0);

  const output: string[] = [];
  const errors: string[] = [];
  const exitCode = await doctorCommand(
    {
      dataDir,
      out: (line) => output.push(line),
      err: (line) => errors.push(line),
    },
    { compact: false, json: true },
  );
  assert.equal(exitCode, 0);
  assert.deepEqual(errors, []);
  const report = JSON.parse(output.join("\n"));
  assert.equal(report.database.exists, true);
  assert.equal(report.database.readable, true);
  assert.equal(report.database.integrityOk, true);
  assert.equal(report.database.schemaVersion, 2);

  // The pre-migration copy is a backup the restore command accepts, upgrading it on the way in.
  const fresh = join(root, "fresh");
  const said: string[] = [];
  const sink = (line: string) => void said.push(line);
  assert.equal(
    await restoreCommand({ dataDir: fresh, out: sink, err: sink }, { file: backupPath }),
    0,
    said.join("\n"),
  );
  assert.equal(inspectDatabase(fresh).schemaVersion, 2);
  const restored = new MonitoringStorage(fresh);
  try {
    assert.equal(restored.read()?.snapshot.projects[0]?.name, "fixture-app");
    assert.equal(restored.read()?.snapshot.findings[0]?.id, "frozen-finding-v1");
  } finally {
    restored.close();
  }
});
