import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApplicationService } from "../dist/application.js";
import { applicationEvents, recordEvents, scanEvents } from "../dist/events.js";
import { coordinatorLogPath, createCoordinatorLogger } from "../dist/logger.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { fakeKeyring } from "./credentials.ts";

const names = (events: { level: string; event: string }[]) =>
  events.map((item) => `${item.level} ${item.event}`);

test("a scan is logged once, when it ends badly, by id and without the target's name", () => {
  const record = (id: string, status: string, more = {}) => ({
    id,
    targetId: `target-${id}`,
    targetLabel: "acme-secret",
    kind: "project",
    status,
    errors: ["The lockfile could not be read."],
    ...more,
  });
  const seen = new Map([
    ["old-failure", "failed"],
    ["running", "scanning"],
    ["stopped", "scanning"],
  ]);
  const events = scanEvents(seen, [
    record("new-partial", "partial", { trigger: "automatic" }),
    record("new-fine", "complete", { errors: [] }),
    record("still-running", "scanning"),
    record("stopped", "failed", { cancelled: true, errors: ["Cancelled by you"] }),
    record("running", "failed", { kind: "pc" }),
    record("old-failure", "failed"),
  ] as never);
  assert.deepEqual(names(events), ["warn scan.partial", "info scan.cancelled", "warn scan.failed"]);
  assert.deepEqual(events[0]!.fields, {
    scan: "new-partial",
    target: "project",
    targetId: "target-new-partial",
    trigger: "automatic",
    errors: ["The lockfile could not be read."],
  });
  assert.equal(events[2]!.fields.target, "pc");
  assert.doesNotMatch(JSON.stringify(events), /acme-secret/);
  // A scan that failed in a hundred ways does not fill the log.
  const many = scanEvents(new Map(), [
    record("x", "failed", { errors: Array.from({ length: 100 }, (_, index) => `Error ${index}`) }),
  ] as never);
  assert.equal((many[0]!.fields.errors as string[]).length, 5);
  assert.equal(many[0]!.fields.moreErrors, 95);
});

test("connection changes are logged by id: the listener, paired clients, connected PCs and accounts", () => {
  const base = {
    sharing: { enabled: false, error: null, clients: [{ id: "client-1", label: "Laptop" }] },
    computers: [{ id: "pc-1", label: "Den", error: null }],
    providers: [{ kind: "github", enabled: true, account: "octo-owner", error: null }],
    outbound: { configured: true, lastSentAt: null, error: null },
  };
  const events = (after: object) =>
    applicationEvents(base as never, { ...base, ...after } as never);
  assert.deepEqual(events({}), []);
  assert.deepEqual(names(events({ sharing: { ...base.sharing, enabled: true } })), [
    "info sharing.enabled",
  ]);
  const failed = events({ sharing: { ...base.sharing, error: "Port 4319 is in use." } });
  assert.deepEqual(names(failed), ["warn sharing.listener_failed"]);
  assert.equal(failed[0]!.fields.error, "Port 4319 is in use.");
  assert.deepEqual(
    events({ sharing: { ...base.sharing, clients: [{ id: "client-2", label: "Phone" }] } }),
    [
      { level: "info", event: "client.removed", fields: { client: "client-1" } },
      { level: "info", event: "client.paired", fields: { client: "client-2" } },
    ],
  );
  // What a paired PC may do here is the owner's switch: each change is logged, by id.
  assert.deepEqual(
    events({
      sharing: { ...base.sharing, clients: [{ id: "client-1", label: "Laptop", canTriage: true }] },
    }),
    [
      {
        level: "info",
        event: "client.permission",
        fields: { client: "client-1", canUpdate: false, canTriage: true },
      },
    ],
  );
  const pcs = events({
    computers: [
      { id: "pc-1", label: "Den", error: "Den did not answer." },
      { id: "pc-2", label: "Attic", error: null },
    ],
  });
  assert.deepEqual(names(pcs), ["warn computer.unreadable", "info computer.connected"]);
  assert.deepEqual(pcs[0]!.fields, { computer: "pc-1", error: "Den did not answer." });
  assert.deepEqual(names(events({ computers: [] })), ["info computer.removed"]);
  const refused = events({ providers: [{ ...base.providers[0], error: "Token refused" }] });
  assert.deepEqual(refused, [
    {
      level: "warn",
      event: "provider.refused",
      fields: { provider: "github", error: "Token refused" },
    },
  ]);
  // The notification address is a credential, and its error can quote it: only the fact is logged.
  assert.deepEqual(
    events({ outbound: { ...base.outbound, error: "https://ntfy.example/s3cret" } }),
    [{ level: "warn", event: "notification.failed", fields: {} }],
  );
  // Getting better is logged once too, so the log shows how long it lasted.
  const worse = {
    ...base,
    sharing: { ...base.sharing, enabled: true, error: "Port in use" },
    computers: [{ id: "pc-1", label: "Den", error: "No answer" }],
    providers: [{ ...base.providers[0], error: "Token refused" }],
  };
  assert.deepEqual(
    names(
      applicationEvents(
        worse as never,
        { ...base, sharing: { ...base.sharing, enabled: true } } as never,
      ),
    ),
    ["info sharing.listening", "info computer.read", "info provider.accepted"],
  );
});

test("a running Versionstead writes these events to its log as they happen", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-events-"));
  const dataDir = join(root, "state");
  const core = new MonitoringCoordinator({ dataDir, lookup: false });
  core.changeSettings({ paused: true });
  const service = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    fakeKeyring().options,
  );
  const stop = recordEvents(createCoordinatorLogger(dataDir), core, service);
  const busy = createServer();
  t.after(async () => {
    stop();
    busy.close();
    await service.close();
    await core.close();
    await rm(root, { recursive: true, force: true });
  });
  const log = async () =>
    (await readFile(coordinatorLogPath(dataDir), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  // Network access on a port something else holds.
  await new Promise((resolve) => busy.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = busy.address() as import("node:net").AddressInfo;
  await assert.rejects(service.changeSharing(true, "127.0.0.1", port));
  assert.deepEqual(
    (await log()).map((line) => [line.level, line.event]),
    [["warn", "sharing.listener_failed"]],
  );

  // A project whose folder went away fails its scan.
  const folder = join(root, "acme-secret");
  await mkdir(folder);
  await writeFile(join(folder, "package.json"), "{}");
  await writeFile(
    join(folder, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }),
  );
  const project = await core.addProject({ path: folder, mode: "watch" });
  await rm(folder, { recursive: true });
  core.requestScan({ target: "projects", projectId: project.id });
  const deadline = Date.now() + 6000;
  while (core.snapshot().history[0]?.status === "scanning" || !core.snapshot().history[0]) {
    assert.ok(Date.now() < deadline, "Timed out waiting for the scan");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const attempt = core.snapshot().history[0]!;
  assert.notEqual(attempt.status, "complete");
  const line = (await log()).find((item) => item.scan === attempt.id);
  assert.equal(line?.event, `scan.${attempt.status}`);
  assert.equal(line.targetId, project.id);
  assert.doesNotMatch(JSON.stringify(await log()), /acme-secret|vs-events-/);

  // What a paired PC does through the listener is handed to the same log.
  service.audit({ level: "info", event: "client.scan_requested", fields: { client: "c-1" } });
  assert.equal((await log()).at(-1).event, "client.scan_requested");

  // Nothing more is written once the recorder is stopped.
  const before = (await log()).length;
  stop();
  await service.changeSharing(false);
  service.audit({ level: "info", event: "client.scan_requested", fields: { client: "c-1" } });
  assert.equal((await log()).length, before);
});
