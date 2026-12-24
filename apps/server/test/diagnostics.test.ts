import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { decodeDiagnostics } from "@versionstead/contracts/monitoring";
import { readDiagnostics } from "../dist/diagnostics.js";
import { createCoordinatorLogger } from "../dist/logger.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { startServer } from "../dist/server.js";

const temporary = () => mkdtemp(join(tmpdir(), "versionstead-diagnostics-"));

test("diagnostics tell a damaged database from one that cannot be opened or is not there", async (t) => {
  const root = await temporary();
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "monitoring.sqlite");
  const read = () => decodeDiagnostics(readDiagnostics(root, Date.parse("2026-12-24T10:00:00Z")));
  assert.deepEqual(read(), {
    checkedAt: "2026-12-24T10:00:00.000Z",
    database: { status: "missing", schemaVersion: 0, sizeBytes: 0, reclaimableBytes: 0 },
    logBytes: null,
  });
  await writeFile(file, "corrupt bytes");
  assert.equal(read().database.status, "damaged");
  // SQLite calls an emptied file sound, but everything it held is gone.
  await writeFile(file, "");
  assert.equal(read().database.status, "damaged");
  await rm(file);
  await mkdir(file);
  assert.equal(read().database.status, "unreadable");
});

test("the size counts what is still in the write-ahead log, so it is never less than what is reclaimable", async (t) => {
  const root = await temporary();
  const database = new DatabaseSync(join(root, "monitoring.sqlite"));
  t.after(async () => {
    database.close();
    await rm(root, { recursive: true, force: true });
  });
  database.exec(
    "PRAGMA journal_mode=WAL; PRAGMA user_version=2; CREATE TABLE a (b); INSERT INTO a VALUES (zeroblob(500000)); DELETE FROM a;",
  );
  const { status, sizeBytes, reclaimableBytes } = readDiagnostics(root, 0).database;
  assert.equal(status, "ok");
  assert.ok(reclaimableBytes > 400_000);
  assert.ok(sizeBytes > reclaimableBytes, `${sizeBytes} bytes in all`);
});

test("a log that cannot be read does not hide the database's result", async (t) => {
  const root = await temporary();
  const logs = join(root, "logs");
  t.after(async () => {
    await chmod(logs, 0o700);
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, "monitoring.sqlite"), "corrupt bytes");
  await mkdir(join(logs, "coordinator.log"), { recursive: true });
  assert.equal(readDiagnostics(root, 0).logBytes, null, "a folder is not a log");
  // Windows and root ignore this mode, and then the folder above answers again.
  await chmod(logs, 0o000);
  const { database, logBytes } = readDiagnostics(root, 0);
  assert.deepEqual([database.status, logBytes], ["damaged", null]);
});

test("the diagnostics route reads the running coordinator's own data, needs the access code and names no path", async (t) => {
  const root = await temporary();
  const coordinator = new MonitoringCoordinator({ dataDir: root, lookup: false });
  createCoordinatorLogger(root).info("coordinator.started");
  const server = await startServer({
    port: 0,
    monitoring: coordinator,
    authToken: "x".repeat(43),
  });
  t.after(async () => {
    await server.close();
    await coordinator.close();
    // Windows cannot delete the database while it is open.
    await rm(root, { recursive: true, force: true });
  });
  const get = (token: string) =>
    fetch(`${server.origin}/api/diagnostics`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await get("y".repeat(43))).status, 401);
  const response = await get("x".repeat(43));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes(root), false);
  const { database, logBytes } = decodeDiagnostics(JSON.parse(text));
  assert.deepEqual([database.status, database.schemaVersion], ["ok", 2]);
  assert.ok(database.sizeBytes > 0);
  assert.ok(logBytes! > 0);
  // The check opens the live database beside the coordinator, which must still be able to write.
  assert.equal(coordinator.changeSettings({ paused: true }).paused, true);
});
