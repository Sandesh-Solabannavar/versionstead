import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MonitoringCoordinator } from "../../server/dist/monitoring.js";
import { startServer } from "../../server/dist/server.js";
import { acquireCoordinatorLock, removeRuntime, writeRuntime } from "@versionstead/server/runtime";

// Runs in its own process: coordinator.js fixes its data directory when first imported.
const temporary = await mkdtemp(join(tmpdir(), "versionstead-coordinator-startup-"));
const dataDir = join(temporary, "coordinator");
process.env.VERSIONSTEAD_DATA_DIR = dataDir;
const desktop = await import("../dist/coordinator.js");
test.after(() => rm(temporary, { recursive: true, force: true }));

test("a coordinator that exits before it is ready reports its own reason promptly", async () => {
  await mkdir(dataDir, { recursive: true });
  const database = new DatabaseSync(join(dataDir, "monitoring.sqlite"));
  database.exec("PRAGMA user_version=9");
  database.close();
  try {
    const started = performance.now();
    await assert.rejects(
      desktop.ensureCoordinator(),
      (error) =>
        error instanceof desktop.StartupError &&
        error.message === "The monitoring database needs a newer Versionstead version.",
    );
    assert.ok(performance.now() - started < 10_000, "The exit must not wait for the 30 s timeout");
  } finally {
    await rm(join(dataDir, "monitoring.sqlite"), { force: true });
  }
});

test("a host that holds the lock while it starts (a boot task at sign-in) is waited for", async () => {
  // The boot host owns the data directory but has not written runtime.json yet.
  const release = acquireCoordinatorLock(dataDir);
  let server;
  let core;
  const bootHost = (async () => {
    await delay(1_500);
    core = new MonitoringCoordinator({
      dataDir,
      mode: "background",
      host: "boot-task",
      lookup: false,
    });
    const token = randomBytes(32).toString("base64url");
    server = await startServer({ port: 0, monitoring: core, authToken: token });
    await writeRuntime(dataDir, {
      origin: server.origin,
      pid: process.pid,
      token,
      mode: "background",
      host: "boot-task",
    });
  })();
  try {
    const connected = await desktop.ensureCoordinator();
    assert.equal(connected.runtime.pid, process.pid, "The desktop must attach to the boot host");
    assert.equal(connected.runtime.host, "boot-task");
  } finally {
    await bootHost;
    await server?.close();
    await core?.close();
    await removeRuntime(dataDir);
    release();
  }
});

test("a background host that left its descriptor but does not answer gives the restart advice to show", async () => {
  // Nothing listens here: the service is registered, and stopped or stuck.
  await writeRuntime(dataDir, {
    origin: "http://127.0.0.1:9",
    pid: process.pid,
    token: randomBytes(32).toString("base64url"),
    mode: "background",
    host: "boot-task",
  });
  try {
    await assert.rejects(
      desktop.ensureCoordinator(),
      (error) =>
        error instanceof desktop.StartupError &&
        error.message === desktop.backgroundRestartMessage(),
    );
  } finally {
    await removeRuntime(dataDir);
  }
});

test("without monitoring the window's requests are answered with the reason the start failed", async () => {
  const told = desktop.disconnectedResponse(
    "Restart this coordinator with versionstead service restart.",
  );
  assert.equal(told.status, 503);
  assert.deepEqual(await told.json(), {
    error: "Restart this coordinator with versionstead service restart.",
  });
  const plain = desktop.disconnectedResponse(null);
  assert.equal(plain.status, 503);
  assert.equal(await plain.text(), "Coordinator disconnected");
});
