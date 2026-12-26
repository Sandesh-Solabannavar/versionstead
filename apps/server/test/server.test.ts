import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { get } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { startServer } from "../dist/server.js";
import { decodeStatus } from "@versionstead/contracts/status";
import { decodeMonitoringProgress } from "@versionstead/contracts/monitoring";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { ApplicationService } from "../dist/application.js";
import { decodeRemoteUpdateDelivery } from "@versionstead/contracts/global-tool-updates";
import { compactDatabase, inspectDatabase, MonitoringStorage } from "../dist/storage.js";
import { InputError } from "../dist/adapters/projects.js";
import {
  acquireCoordinatorLock,
  createDataDirectory,
  CredentialStorageUnavailable,
  credentialStorageIssue,
  DATABASE_FILE,
  dataDirectoryNotRestricted,
  discardSecret,
  dpapi,
  dpapiScript,
  protectSecret,
  readRuntime,
  removeRuntime,
  resolveDataDir,
  runPowerShell,
  startupFailureReason,
  unprotectDpapi,
  unprotectSecret,
  windowsPolicyBlocked,
  windowsPolicyIssue,
  writeRuntime,
} from "../dist/runtime.js";
import { randomBytes } from "node:crypto";

import { fakeKeyring } from "./credentials.ts";

test("the desktop shows only lines a coordinator marked as a startup failure", () => {
  assert.equal(
    startupFailureReason(
      "Versionstead could not start: A coordinator already owns this data directory",
    ),
    "A coordinator already owns this data directory",
  );
  assert.equal(startupFailureReason("    at main (/home/x/dist/bin.js:12:3)"), null);
  assert.equal(startupFailureReason("Invalid project path /home/x"), null);
  assert.equal(startupFailureReason("Versionstead could not start: "), null);
  // The generic line differs from the prefix by one character and carries no reason.
  assert.equal(
    startupFailureReason(
      "Versionstead could not start. Check the local data directory and Node 24 runtime.",
    ),
    null,
  );
  assert.equal(startupFailureReason(""), null);
});

test("live coordinator reports its environment without claiming scanner coverage", async () => {
  const server = await startServer({ port: 0 });
  try {
    const response = await fetch(`${server.origin}/api/status`);
    assert.equal(response.status, 200);
    const status = decodeStatus(await response.json());
    assert.equal(status.environment.platform, process.platform);
    assert.equal(status.capabilities.inventory, false);
    assert.equal(status.capabilities.vulnerabilities, false);
    assert.throws(() => decodeStatus({ ...status, protocolVersion: 2 }));
    assert.throws(() =>
      decodeStatus({ ...status, capabilities: { ...status.capabilities, inventory: "yes" } }),
    );
    assert.equal((await fetch(`${server.origin}/api/status`, { method: "HEAD" })).status, 200);
    assert.equal((await fetch(`${server.origin}/api/status`, { method: "POST" })).status, 405);
    const hostileHostStatus = await new Promise((resolve, reject) => {
      get(
        `${server.origin}/api/status`,
        { headers: { Host: "attacker.invalid" } },
        (hostileResponse) => {
          hostileResponse.resume();
          resolve(hostileResponse.statusCode);
        },
      ).on("error", reject);
    });
    assert.equal(hostileHostStatus, 403);
  } finally {
    await server.close();
  }
});

test("private monitoring validates capabilities, origins, bodies, and durable mutations", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-auth-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  coordinator.changeSettings({ paused: true });
  const token = randomBytes(32).toString("base64url");
  let shutdowns = 0;
  const server = await startServer({
    port: 0,
    monitoring: coordinator,
    authToken: token,
    onShutdown: () => {
      shutdowns++;
    },
  });
  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${server.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  try {
    assert.equal((await fetch(`${server.origin}/api/monitoring`)).status, 401);
    assert.equal(
      (await call("/api/monitoring", "GET", undefined, { Authorization: "Bearer wrong" })).status,
      401,
    );
    assert.equal(
      (await call("/api/monitoring", "GET", undefined, { Origin: "https://attacker.invalid" }))
        .status,
      403,
    );
    assert.equal(
      (await call("/api/settings", "PATCH", { paused: false }, { "Sec-Fetch-Site": "cross-site" }))
        .status,
      403,
    );
    // A page on another local port is the same site, so the browser sends it the session cookie.
    for (const [site, status] of [
      ["same-site", 403],
      ["something-new", 403],
      ["same-origin", 200],
      ["none", 200],
    ] as const)
      assert.equal(
        (await call("/api/monitoring", "GET", undefined, { "Sec-Fetch-Site": site })).status,
        status,
        site,
      );
    assert.equal((await call("/api/settings", "PATCH", { pcIntervalMinutes: 0 })).status, 400);
    for (const body of [{}, { label: 5 }, { label: "" }, { label: "x".repeat(101) }])
      assert.equal((await call("/api/device", "PATCH", body)).status, 400, JSON.stringify(body));
    assert.equal(
      (await call("/api/device", "PATCH", { label: "Den" }, { "Sec-Fetch-Site": "cross-site" }))
        .status,
      403,
    );
    const renamed = await call("/api/device", "PATCH", { label: " Den " });
    assert.equal(renamed.status, 200);
    assert.equal(((await renamed.json()) as { label: string }).label, "Den");
    for (const body of [
      { notificationScope: "everything" },
      { notificationScope: null },
      { notificationScope: 1 },
      { notifyWatchOnly: "yes" },
      { notifyWatchOnly: 1 },
      { notifyWatchOnly: null },
    ])
      assert.equal((await call("/api/settings", "PATCH", body)).status, 400, JSON.stringify(body));
    const scope = await call("/api/settings", "PATCH", {
      notificationScope: "high-advisories",
      notifyWatchOnly: true,
    });
    assert.equal(scope.status, 200);
    const routed =
      (await scope.json()) as import("@versionstead/contracts/monitoring").MonitoringSettings;
    assert.deepEqual([routed.notificationScope, routed.notifyWatchOnly], ["high-advisories", true]);
    assert.equal((await call("/api/settings", "PATCH", { notifyWatchOnly: false })).status, 200);
    assert.deepEqual(
      [
        coordinator.snapshot().settings.notificationScope,
        coordinator.snapshot().settings.notifyWatchOnly,
      ],
      ["high-advisories", false],
      "A change names only what it changes",
    );
    for (const body of [
      { quietHours: { start: "22:00", end: "22:00" } },
      { quietHours: { start: "7:00", end: "22:00" } },
      { quietHours: { start: "22:00" } },
      { quietHours: { start: "22:00", end: "07:60" } },
      { quietHours: "22:00-07:00" },
      { digestAt: "24:00" },
      { digestAt: "18:60" },
      { digestAt: " 18:00" },
      { digestAt: "18:00:00" },
      { digestAt: "" },
      { digestAt: 1800 },
    ])
      assert.equal((await call("/api/settings", "PATCH", body)).status, 400, JSON.stringify(body));
    const timing = await call("/api/settings", "PATCH", {
      quietHours: { start: "22:00", end: "07:00" },
      digestAt: "18:00",
    });
    assert.equal(timing.status, 200);
    const timed =
      (await timing.json()) as import("@versionstead/contracts/monitoring").MonitoringSettings;
    assert.deepEqual(
      [timed.quietHours, timed.digestAt],
      [{ start: "22:00", end: "07:00" }, "18:00"],
    );
    assert.equal((await call("/api/settings", "PATCH", { digestAt: null })).status, 200);
    assert.deepEqual(
      [coordinator.snapshot().settings.quietHours, coordinator.snapshot().settings.digestAt],
      [{ start: "22:00", end: "07:00" }, null],
      "A change names only what it changes, and null turns the digest off",
    );
    assert.equal((await call("/api/settings", "PATCH", { quietHours: null })).status, 200);
    assert.equal(coordinator.snapshot().settings.quietHours, null);
    for (const body of [
      { releaseCooldownDays: 31 },
      { releaseCooldownDays: -1 },
      { releaseCooldownDays: 2.5 },
      { releaseCooldownDays: "3" },
      { releaseCooldownDays: null },
      { useDepsDev: "no" },
      { useDepsDev: 1 },
      { useDepsDev: null },
    ])
      assert.equal((await call("/api/settings", "PATCH", body)).status, 400, JSON.stringify(body));
    const release = await call("/api/settings", "PATCH", {
      releaseCooldownDays: 7,
      useDepsDev: false,
    });
    assert.equal(release.status, 200);
    const saved =
      (await release.json()) as import("@versionstead/contracts/monitoring").MonitoringSettings;
    assert.deepEqual([saved.releaseCooldownDays, saved.useDepsDev], [7, false]);
    const edges = await call("/api/settings", "PATCH", { releaseCooldownDays: 30 });
    assert.equal(edges.status, 200);
    assert.deepEqual(
      [
        ((await edges.json()) as import("@versionstead/contracts/monitoring").MonitoringSettings)
          .releaseCooldownDays,
        coordinator.snapshot().settings.useDepsDev,
      ],
      [30, false],
      "A change names only what it changes",
    );
    assert.equal(
      (await call("/api/settings", "PATCH", { releaseCooldownDays: 0 })).status,
      200,
      "0 turns the cooldown off",
    );
    assert.equal(
      (await call("/api/projects", "POST", { path: "relative", mode: "watch" })).status,
      400,
    );
    assert.equal((await call("/api/settings", "PATCH", { paused: "yes" })).status, 400);
    assert.equal(
      (
        await fetch(`${server.origin}/api/global-tools/sources`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sources: [] }),
        })
      ).status,
      401,
    );
    const globalRoot = join(dataDir, "global", "node_modules");
    await mkdir(globalRoot, { recursive: true });
    const source = {
      manager: "npm",
      status: "detected",
      version: "11.6.0",
      root: await realpath(globalRoot),
      registry: "public",
      blockedScopes: [],
      checkedAt: new Date().toISOString(),
      error: null,
    };
    const missingBun = {
      manager: "bun",
      status: "not-installed",
      version: null,
      root: null,
      registry: "unknown",
      blockedScopes: [],
      checkedAt: source.checkedAt,
      error: null,
    };
    for (const body of [
      {},
      { sources: "npm" },
      { sources: [{ ...source, manager: "winget" }, missingBun] },
      { sources: [{ ...source, root: "relative/node_modules" }, missingBun] },
      { sources: [{ ...source, blockedScopes: ["https://private.invalid"] }, missingBun] },
    ])
      assert.equal((await call("/api/global-tools/sources", "POST", body)).status, 400);
    const savedSources = await call("/api/global-tools/sources", "POST", {
      sources: [source, missingBun],
    });
    assert.equal(savedSources.status, 200);
    assert.deepEqual(
      (
        (await savedSources.json()) as import("@versionstead/contracts/monitoring").MonitoringSnapshot
      ).inventory.managers,
      [source, missingBun],
    );
    assert.equal(
      coordinator.snapshot().inventory.evidence.status,
      "not-scanned",
      "Capturing roots must not start the first PC scan",
    );
    assert.equal(
      (
        await fetch(`${server.origin}/api/notifications/summary/ack`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ summaryId: "unknown" }),
        })
      ).status,
      401,
    );
    for (const body of [
      {},
      { summaryId: 1 },
      { summaryId: "x".repeat(101) },
      { summaryId: "unknown" },
    ])
      assert.equal((await call("/api/notifications/summary/ack", "POST", body)).status, 400);
    assert.equal((await call("/api/session", "POST", { token: "wrong" })).status, 401);
    assert.equal(
      (await call("/api/settings", "PATCH", { data: "x".repeat(33 * 1024) })).status,
      413,
    );
    const session = await call("/api/session", "POST", { token });
    assert.equal(session.status, 200);
    const cookie = session.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const browser = await fetch(`${server.origin}/api/monitoring`, {
      headers: { Cookie: cookie.split(";")[0] },
    });
    assert.equal(browser.status, 200);
    const snapshot =
      (await browser.json()) as import("@versionstead/contracts/monitoring").MonitoringSnapshot;
    assert.equal(snapshot.settings.paused, true);
    assert.equal(JSON.stringify(snapshot).includes(token), false);
    assert.equal(
      (await call("/api/settings", "PATCH", { projectIntervalMinutes: 30 })).status,
      200,
    );
    const projectResponse = await call("/api/projects", "POST", {
      path: dataDir,
      mode: "maintained",
    });
    assert.equal(projectResponse.status, 201);
    const project =
      (await projectResponse.json()) as import("@versionstead/contracts/monitoring").Project;
    assert.equal(
      (await call(`/api/projects/${project.id}`, "PATCH", { mode: "watch" })).status,
      200,
    );
    assert.equal((await call(`/api/projects/${project.id}`, "DELETE")).status, 200);
    assert.equal((await call("/api/shutdown", "POST", {})).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdowns, 1);
  } finally {
    await server.close();
    await coordinator.close();
    assert.ok(dataDir.startsWith(join(tmpdir(), "versionstead-auth-")));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test(
  "the desktop's remote-update routes need the owner token, hold for a delivery, and validate results",
  { timeout: 15000 },
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "versionstead-remote-updates-"));
    const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
    const token = randomBytes(32).toString("base64url");
    const application = await ApplicationService.create(coordinator);
    const server = await startServer({
      port: 0,
      monitoring: coordinator,
      authToken: token,
      application,
    });
    const call = (path: string, method = "GET", body?: unknown, app?: string) =>
      fetch(`${server.origin}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(app === undefined ? {} : { "X-Versionstead-App": app }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const items = [
      { installationId: "a".repeat(32), expectedVersion: "5.6.0", targetVersion: "5.7.2" },
    ];
    try {
      assert.equal((await fetch(`${server.origin}/api/remote-updates/next`)).status, 401);
      const poll = call("/api/remote-updates/next", "GET", undefined, "1".repeat(36));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = application.remoteUpdates.start({ id: "c", label: "Laptop" }, "Desk", [
        { installationId: "a".repeat(32), expectedVersion: "5.6.0", targetVersion: "5.7.2" },
      ]);
      const response = await poll;
      assert.equal(response.status, 200);
      const delivery = decodeRemoteUpdateDelivery(await response.json());
      assert.equal(delivery.start.clientLabel, "Laptop");
      assert.equal((await call("/api/remote-updates/result", "POST", {})).status, 400);
      const result = await call("/api/remote-updates/result", "POST", {
        requestId: delivery.start.requestId,
        ok: true,
        message: "",
      });
      assert.equal(result.status, 200);
      await started;
      assert.equal((await call("/api/remote-updates/progress", "POST", {})).status, 400);
      assert.equal(
        (
          await call("/api/remote-updates/app", "POST", {
            state: { status: "nope" },
            refusal: null,
          })
        ).status,
        400,
      );
      const report = { state: { status: "downloaded", version: "9.9.9" }, refusal: null };
      assert.equal((await call("/api/remote-updates/app", "POST", report)).status, 200);
      assert.deepEqual(application.remoteUpdates.appUpdate, report);
      const unknown = `/api/application/computers/${"0".repeat(36)}/updates/app`;
      const missing = await call(unknown, "POST", {});
      assert.equal(missing.status, 400);
      assert.match(await missing.text(), /This PC is no longer connected\./);
      // The accepted start keeps this PC busy while the same app polls; a name that is not an id is none.
      const same = call("/api/remote-updates/next", "GET", undefined, "not an id");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await assert.rejects(
        application.remoteUpdates.start({ id: "d", label: "Other" }, "Desk", items),
        /already running on Desk/,
      );
      // The app relaunched: it polls under another id, its batch went with it, and the PC is free.
      const relaunched = call("/api/remote-updates/next", "GET", undefined, "2".repeat(36));
      assert.equal((await same).status, 204);
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Never answered here; closing the server settles it.
      application.remoteUpdates.start({ id: "e", label: "Third" }, "Desk", items).catch(() => {});
      assert.equal((await relaunched).status, 200);
    } finally {
      await server.close();
      await coordinator.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);

test("authenticated HTTP exposes real scan progress and atomically acknowledges a grouped summary", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-summary-http-"));
  const projectDir = join(dataDir, "selected");
  await mkdir(projectDir);
  await writeFile(
    join(projectDir, "package.json"),
    JSON.stringify({ name: "fixture", dependencies: { example: "^1.0.0" } }),
  );
  await writeFile(
    join(projectDir, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture", dependencies: { example: "^1.0.0" } },
        "node_modules/example": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
        },
      },
    }),
  );
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const coordinator = new MonitoringCoordinator({
    dataDir,
    dependencyLookup: async (dependencies, _signal, progress) => {
      progress?.({ stage: "versions", completed: 0, total: dependencies.length });
      await gate;
      return {
        dependencies: dependencies.map((d) => ({
          ...d,
          latestVersion: "2.0.0",
          versionStatus: "checked",
          advisoryStatus: "checked",
        })),
        advisories: new Map(),
        coverage: ["Controlled regression metadata"],
        errors: [],
        versionChecked: new Set(dependencies.map((d) => d.id)),
      };
    },
  });
  coordinator.changeSettings({ paused: true });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  const call = (path: string, body?: unknown) =>
    fetch(`${server.origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  try {
    const project = (await (
      await call("/api/projects", { path: projectDir, mode: "maintained" })
    ).json()) as import("@versionstead/contracts/monitoring").Project;
    assert.equal(
      (await call("/api/scans", { target: "projects", projectId: project.id })).status,
      202,
    );
    let snapshot;
    for (let i = 0; i < 100; i++) {
      snapshot = await (await call("/api/monitoring")).json();
      if (snapshot.scanProgress.active?.stage === "versions") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(snapshot.scanProgress.active.stage, "versions");
    assert.equal(snapshot.scanProgress.active.completed, 0);
    assert.equal(snapshot.scanProgress.active.total, 1);
    assert.equal(snapshot.notificationSummary, null);
    release();
    for (let i = 0; i < 100; i++) {
      if (!coordinator.snapshot().scanProgress.active) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // The summary appears on a later scheduler tick; poll for it instead of sleeping past it.
    const summaryDeadline = Date.now() + 5000;
    do {
      await new Promise((resolve) => setTimeout(resolve, 25));
      snapshot = await (await call("/api/monitoring")).json();
    } while (!snapshot.notificationSummary && Date.now() < summaryDeadline);
    assert.equal(snapshot.notificationSummary.newUpdateCount, 1);
    const receipt = { summaryId: snapshot.notificationSummary.id };
    assert.equal((await call("/api/notifications/summary/ack", receipt)).status, 200);
    const after = (await (
      await call("/api/monitoring")
    ).json()) as import("@versionstead/contracts/monitoring").MonitoringSnapshot;
    assert.equal(after.notificationSummary, null);
    assert.ok(after.notifications.every((event) => event.deliveredAt));
    assert.equal((await call("/api/notifications/summary/ack", receipt)).status, 200);
    assert.equal(coordinator.snapshot().notificationNextAt, after.notificationNextAt);
  } finally {
    release();
    await server.close();
    await coordinator.close();
    assert.ok(dataDir.startsWith(join(tmpdir(), "versionstead-summary-http-")));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("snapshot revisions drive ETag/304 responses while live progress has its own endpoint", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-revision-http-"));
  const projectDir = join(dataDir, "selected");
  await mkdir(projectDir);
  await writeFile(
    join(projectDir, "package.json"),
    JSON.stringify({ name: "fixture", dependencies: { example: "^1.0.0" } }),
  );
  await writeFile(
    join(projectDir, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture", dependencies: { example: "^1.0.0" } },
        "node_modules/example": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
        },
      },
    }),
  );
  const gates = [];
  const dependencyLookup = async (dependencies, _signal, progress) => {
    for (const completed of [0, dependencies.length]) {
      progress?.({ stage: "versions", completed, total: dependencies.length });
      await new Promise((resolve) => gates.push(resolve));
    }
    return { dependencies, advisories: new Map(), coverage: [], errors: [] };
  };
  const token = randomBytes(32).toString("base64url");
  const open = async () => {
    const coordinator = new MonitoringCoordinator({ dataDir, dependencyLookup });
    coordinator.changeSettings({ paused: true });
    return {
      coordinator,
      server: await startServer({ port: 0, monitoring: coordinator, authToken: token }),
    };
  };
  let first = await open();
  let second;
  const call = (
    path: string,
    {
      method = "GET",
      headers = {},
      body,
    }: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
    instance = first,
  ) =>
    fetch(`${instance.server.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const progress = async () =>
    decodeMonitoringProgress(await (await call("/api/monitoring/progress")).json());
  // Fails loudly: a condition that never arrives must not let the next assertion run on stale state.
  const until = async (predicate) => {
    const deadline = Date.now() + 10_000;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${predicate}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    assert.equal((await fetch(`${first.server.origin}/api/monitoring/progress`)).status, 401);
    const initial = await call("/api/monitoring");
    assert.equal(initial.status, 200);
    const tag = initial.headers.get("etag");
    assert.match(tag, /^"[^"]+"$/, "The revision is one quoted entity tag");
    const body =
      (await initial.json()) as import("@versionstead/contracts/monitoring").MonitoringSnapshot;
    assert.equal(body.features, "settings-repositories-connections-v11");
    assert.deepEqual(body, first.coordinator.snapshot(), "Cached and live parts form the snapshot");
    for (const [method, headers, status] of [
      ["GET", { "If-None-Match": tag }, 304],
      ["GET", { "If-None-Match": `"stale", ${tag}` }, 304],
      ["HEAD", {}, 200],
      ["HEAD", { "If-None-Match": tag }, 304],
    ] as [string, Record<string, string>, number][]) {
      const response = await call("/api/monitoring", { method, headers });
      assert.equal(response.status, status, `${method} ${JSON.stringify(headers)}`);
      assert.equal(response.headers.get("etag"), tag);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), "");
    }
    const idle = await progress();
    assert.equal(`"${idle.revision}"`, tag, "Progress names the snapshot revision it belongs to");
    assert.deepEqual(idle.settings, body.settings, "Progress carries the settings");
    assert.deepEqual(idle.scanProgress, { active: null, queued: [] });
    assert.equal(idle.notificationSummary, null);
    assert.equal(idle.notificationNextAt, null);

    let current = tag;
    const changed = async () => {
      const response = await call("/api/monitoring", { headers: { "If-None-Match": current } });
      assert.equal(response.status, 200, "A durable change is a new revision");
      assert.notEqual(response.headers.get("etag"), current);
      current = response.headers.get("etag");
      return response.json() as Promise<
        import("@versionstead/contracts/monitoring").MonitoringSnapshot
      >;
    };
    const patch = { method: "PATCH", body: { projectIntervalMinutes: 30 } };
    assert.equal((await call("/api/settings", patch)).status, 200);
    assert.equal((await changed()).settings.projectIntervalMinutes, 30);
    assert.equal((await progress()).settings.projectIntervalMinutes, 30);
    const add = { method: "POST", body: { path: projectDir, mode: "maintained" } };
    const project = (await (
      await call("/api/projects", add)
    ).json()) as import("@versionstead/contracts/monitoring").Project;
    assert.equal((await changed()).projects[0].id, project.id);
    const rename = { method: "PATCH", body: { name: "Renamed" } };
    assert.equal((await call(`/api/projects/${project.id}`, rename)).status, 200);
    assert.equal((await changed()).projects[0].name, "Renamed");

    const scan = { method: "POST", body: { target: "projects", projectId: project.id } };
    assert.equal((await call("/api/scans", scan)).status, 202);
    await until(() => gates.length === 1);
    assert.equal((await changed()).projects[0].evidence.status, "scanning");
    const started = await progress();
    assert.equal(`"${started.revision}"`, current);
    assert.equal(started.scanProgress.active.completed, 0);
    gates.shift()();
    await until(() => gates.length === 1);
    const advanced = await progress();
    assert.equal(advanced.revision, started.revision, "Live progress is not a durable change");
    assert.equal(advanced.scanProgress.active.completed, 1);
    const unchanged = { headers: { "If-None-Match": current } };
    assert.equal((await call("/api/monitoring", unchanged)).status, 304);
    gates.shift()();
    await until(async () => (await progress()).scanProgress.active === null);
    assert.equal((await changed()).projects[0].evidence.status, "complete");

    const closing = first;
    first = undefined;
    await closing.server.close();
    await closing.coordinator.close();
    second = await open();
    const reopened = await call("/api/monitoring", unchanged, second);
    assert.equal(reopened.status, 200, "Another instance on the same database never matches");
    assert.notEqual(reopened.headers.get("etag"), current);
    assert.notEqual(reopened.headers.get("etag"), tag);
  } finally {
    for (const release of gates) release();
    for (const instance of [first, second].filter(Boolean)) {
      await instance.server.close();
      await instance.coordinator.close();
    }
    assert.ok(dataDir.startsWith(join(tmpdir(), "versionstead-revision-http-")));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("runtime descriptor protects the token and an OS database lock prevents duplicate writers", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-runtime-"));
  const release = acquireCoordinatorLock(dataDir);
  try {
    assert.throws(() => acquireCoordinatorLock(dataDir), /already owns/);
    const runtime: import("../dist/runtime.js").CoordinatorRuntime = {
      origin: "http://127.0.0.1:4318",
      pid: process.pid,
      token: randomBytes(32).toString("base64url"),
      mode: "interactive",
      host: "session",
    };
    await writeRuntime(dataDir, runtime);
    const descriptor = await import("node:fs/promises").then((fs) =>
      fs.readFile(join(dataDir, "runtime.json"), "utf8"),
    );
    assert.equal(descriptor.includes(runtime.token), false);
    assert.deepEqual(await readRuntime(dataDir), runtime);
    const cached = await readRuntime(dataDir);
    cached.token = "changed";
    assert.deepEqual(await readRuntime(dataDir), runtime);
    const rotated = { ...runtime, token: randomBytes(32).toString("base64url") };
    await writeRuntime(dataDir, rotated);
    assert.deepEqual(await readRuntime(dataDir), rotated);
    await removeRuntime(dataDir);
    assert.equal(await readRuntime(dataDir), null);
  } finally {
    release();
    const reacquired = acquireCoordinatorLock(dataDir);
    reacquired();
    assert.ok(dataDir.startsWith(join(tmpdir(), "versionstead-runtime-")));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("runtime.json carries the coordinator's executable, and an older descriptor without it still reads", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-runtime-"));
  try {
    const token = randomBytes(32).toString("base64url");
    await writeRuntime(dataDir, {
      origin: "http://127.0.0.1:4318",
      pid: process.pid,
      token,
      mode: "interactive",
      host: "session",
      executable: process.execPath,
    });
    assert.equal((await readRuntime(dataDir))?.executable, process.execPath);
    const file = join(dataDir, "runtime.json");
    const { executable, ...older } = JSON.parse(await readFile(file, "utf8"));
    assert.equal(executable, process.execPath);
    await writeFile(file, JSON.stringify(older));
    const read = await readRuntime(dataDir);
    assert.equal(read?.token, token);
    assert.equal(read?.executable, undefined);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the snapshot says a Node coordinator is not packaged", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-packaged-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  try {
    assert.equal(coordinator.snapshot().runtime.packaged, false);
  } finally {
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a boot-task host that finds its data directory in use exits 0, so launchd and systemd keep it stopped", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-lock-"));
  const release = acquireCoordinatorLock(dataDir);
  try {
    const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
    const run = (host, mode) =>
      spawnSync(
        process.execPath,
        [bin, "--data-dir", dataDir, "--port", "0", "--mode", mode, "--host", host],
        { encoding: "utf8", timeout: 30_000 },
      );
    const boot = run("boot-task", "background");
    assert.equal(boot.status, 0);
    assert.match(
      boot.stderr,
      /Another Versionstead coordinator already serves this data directory/,
    );
    const session = run("session", "interactive");
    assert.equal(session.status, 1, "A session host still reports the conflict as a failure");
    assert.match(session.stderr, /A coordinator already owns this data directory/);
  } finally {
    release();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a lock file that is not a database fails every host with exit 1, never as another coordinator", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-lock-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(join(dataDir, "coordinator-lock.sqlite"), "not a database, whatever wrote it");
  assert.throws(
    () => acquireCoordinatorLock(dataDir),
    (error: Error) => /^The coordinator lock file could not be locked/.test(error.message),
  );
  const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
  for (const [host, mode] of [
    ["boot-task", "background"],
    ["session", "interactive"],
  ]) {
    const run = spawnSync(
      process.execPath,
      [bin, "--data-dir", dataDir, "--port", "0", "--mode", mode, "--host", host],
      { encoding: "utf8", timeout: 30_000 },
    );
    // A boot-task host that exited 0 here would stay stopped under launchd and systemd.
    assert.equal(run.status, 1, `${host}: ${run.stderr}`);
    assert.match(
      run.stderr,
      /^Versionstead could not start: The coordinator lock file could not be locked/m,
    );
    assert(!/already/.test(run.stderr), "A broken lock file is not another coordinator");
    assert(!run.stderr.includes(dataDir), "The data directory's path stays out of the output");
  }
});

test("a coordinator that cannot open its monitoring database says why, without local paths", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-runtime-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const start = () =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/bin.js", import.meta.url)),
        "--data-dir",
        dataDir,
        "--port",
        "0",
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
  for (const [setup, message] of [
    ["PRAGMA user_version=9", "The monitoring database needs a newer Versionstead version."],
    [
      `PRAGMA user_version=1;
       CREATE TABLE monitoring_state (id INTEGER PRIMARY KEY, snapshot TEXT, due TEXT, notified TEXT);
       INSERT INTO monitoring_state VALUES (1, '{}', '{}', '[]');`,
      "The monitoring database contains an invalid monitoring snapshot.",
    ],
    [
      randomBytes(4096),
      "The monitoring database is damaged. To fix it, run versionstead restore FILE with a backup made by versionstead backup, or move the database aside to start fresh.",
    ],
  ] as [string | Buffer, string][]) {
    for (const suffix of ["", "-wal", "-shm"])
      await rm(join(dataDir, DATABASE_FILE + suffix), { force: true });
    if (Buffer.isBuffer(setup)) await writeFile(join(dataDir, DATABASE_FILE), setup);
    else {
      const database = new DatabaseSync(join(dataDir, DATABASE_FILE));
      database.exec(setup);
      database.close();
    }
    const started = start();
    assert.equal(started.status, 1, started.stderr);
    assert.match(
      started.stderr,
      new RegExp(`^Versionstead could not start: ${message.replaceAll(".", "\\.")}$`, "m"),
    );
    assert(
      !started.stderr.includes("Check the local data directory"),
      "The specific reason replaces the generic one",
    );
    assert(!started.stderr.includes(dataDir), "The data directory's path stays out of the output");
  }
});

test("runtime descriptor round-trips the optional development origin that browser access prints", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-runtime-"));
  const runtime: import("../dist/runtime.js").CoordinatorRuntime = {
    origin: "http://127.0.0.1:4318",
    pid: process.pid,
    token: randomBytes(32).toString("base64url"),
    mode: "interactive",
    host: "session",
  };
  const access = () =>
    execFileSync(process.execPath, [fileURLToPath(new URL("../dist/access.js", import.meta.url))], {
      encoding: "utf8",
      env: { ...process.env, VERSIONSTEAD_DATA_DIR: dataDir },
    });
  try {
    await writeRuntime(dataDir, runtime);
    assert.deepEqual(await readRuntime(dataDir), runtime, "Descriptors without it stay valid");
    assert.equal(
      access(),
      `Open ${runtime.origin} and enter this session access code:\n${runtime.token}\n`,
    );
    const development = { ...runtime, devOrigin: "http://127.0.0.1:4317" };
    await writeRuntime(dataDir, development);
    assert.deepEqual(await readRuntime(dataDir), development);
    assert.equal(
      access(),
      `Open ${development.devOrigin} and enter this session access code:\n${runtime.token}\n`,
    );
    await assert.rejects(
      writeRuntime(dataDir, { ...runtime, devOrigin: "http://127.0.0.1:9999" }),
      /Invalid coordinator descriptor/,
    );
    const file = join(dataDir, "runtime.json");
    const stored = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...stored, devOrigin: "https://attacker.invalid" }));
    assert.equal(await readRuntime(dataDir), null, "Only the development origin is accepted");
  } finally {
    assert.ok(dataDir.startsWith(join(tmpdir(), "versionstead-runtime-")));
    await rm(dataDir, { recursive: true, force: true });
  }
});

async function temporaryHome(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "versionstead-home-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("data directory follows each platform's convention", async (t) => {
  const home = await temporaryHome(t);
  const share = join(home, ".local", "share", "Versionstead");
  const explicit = join(home, "explicit");
  assert.equal(resolveDataDir({ VERSIONSTEAD_DATA_DIR: explicit }, "linux", home), explicit);
  assert.equal(resolveDataDir({ VERSIONSTEAD_DATA_DIR: explicit }, "darwin", home), explicit);
  assert.throws(
    () => resolveDataDir({ VERSIONSTEAD_DATA_DIR: "relative" }, "linux", home),
    /must be absolute/,
  );
  // Windows is unchanged.
  const local = join(home, "Local");
  assert.equal(resolveDataDir({ LOCALAPPDATA: local }, "win32", home), join(local, "Versionstead"));
  assert.equal(resolveDataDir({}, "win32", home), share);
  // Linux honors an absolute XDG_DATA_HOME and ignores a relative one and LOCALAPPDATA.
  assert.equal(
    resolveDataDir({ XDG_DATA_HOME: join(home, "xdg") }, "linux", home),
    join(home, "xdg", "Versionstead"),
  );
  assert.equal(resolveDataDir({ XDG_DATA_HOME: "relative" }, "linux", home), share);
  assert.equal(resolveDataDir({ LOCALAPPDATA: local }, "linux", home), share);
  assert.equal(resolveDataDir({}, "linux", home), share);
  // macOS uses Application Support and ignores both of those variables.
  const support = join(home, "Library", "Application Support", "Versionstead");
  assert.equal(resolveDataDir({ LOCALAPPDATA: local }, "darwin", home), support);
  assert.equal(resolveDataDir({ XDG_DATA_HOME: join(home, "xdg") }, "darwin", home), support);
});

test("data of an earlier build stays in use until the new folder holds a database, whatever else is in it", async (t) => {
  const home = await temporaryHome(t);
  const legacy = join(home, ".local", "share", "Versionstead");
  const support = join(home, "Library", "Application Support", "Versionstead");
  const xdg = join(home, "xdg");
  const custom = join(xdg, "Versionstead");
  const hold = async (directory, file = "monitoring.sqlite") => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, file), "");
  };
  const mac = () => resolveDataDir({}, "darwin", home);
  const linux = () => resolveDataDir({ XDG_DATA_HOME: xdg }, "linux", home);
  // A fresh install, or an earlier folder without a database, starts in the platform's own folder.
  await mkdir(legacy, { recursive: true });
  assert.equal(mac(), support);
  assert.equal(linux(), custom);
  // A database in the earlier folder is the owner's data and is kept.
  await hold(legacy);
  assert.equal(mac(), legacy);
  assert.equal(linux(), legacy);
  // Electron creates its own profile in the macOS folder on every launch, which must not strand that data.
  await hold(support, "Preferences");
  await hold(custom, "settings.json");
  assert.equal(mac(), legacy);
  assert.equal(linux(), legacy);
  // Once the new folder has a database it wins.
  await hold(support);
  await hold(custom);
  assert.equal(mac(), support);
  assert.equal(linux(), custom);
  // Without a custom XDG_DATA_HOME the Linux folder is the earlier folder itself; Windows ignores all of this.
  assert.equal(resolveDataDir({}, "linux", home), legacy);
  assert.equal(
    resolveDataDir({ LOCALAPPDATA: join(home, "Local") }, "win32", home),
    join(home, "Local", "Versionstead"),
  );
});

test("credential storage names what is missing and never reads a reference with the wrong backend", async () => {
  await assert.rejects(
    protectSecret("value", { platform: "freebsd" }),
    (error) => error instanceof InputError && /not supported on this platform/.test(error.message),
  );
  assert.match(
    await credentialStorageIssue({ platform: "freebsd" }),
    /not supported on this platform/,
  );
  assert.equal(await credentialStorageIssue({ platform: "win32" }), null);
  await assert.rejects(
    unprotectSecret("AQAAANCMnd8BFdERjHoAwE/Cl+s=", { platform: "linux" }),
    /protected by Windows on another host/,
  );
  await assert.rejects(
    unprotectSecret(`keychain:v1:device.${"A".repeat(22)}`, { platform: "win32" }),
    /macOS or Linux keychain/,
  );
  await discardSecret("AQAAANCMnd8BFdERjHoAwE/Cl+s=", {
    platform: "linux",
    run: () => assert.fail("A DPAPI blob is never sent to a keychain"),
  });
  await discardSecret(`keychain:v1:device.${"A".repeat(22)}`, {
    platform: "win32",
    run: () => assert.fail("Another host's keychain item cannot be reached from Windows"),
  });
});

test("a locked Linux keyring never reads as a missing credential or a completed deletion", async () => {
  const keyring = fakeKeyring();
  const reference = `keychain:v1:device.${"A".repeat(22)}`;
  const locked = (error) =>
    error instanceof CredentialStorageUnavailable &&
    /^Unlock your login keyring/.test(error.message);
  await assert.rejects(unprotectSecret(reference, keyring.options), /missing from the OS keychain/);
  await discardSecret(reference, keyring.options); // Already gone counts as deleted.
  const stored = await protectSecret("value", { ...keyring.options, namespace: "device" });
  keyring.lock();
  // secret-tool answers a locked keyring's lookup and clear exactly as it answers a missing item.
  await assert.rejects(unprotectSecret(stored, keyring.options), locked);
  await assert.rejects(discardSecret(stored, keyring.options), locked);
  await assert.rejects(protectSecret("value", { ...keyring.options, namespace: "device" }), locked);
  assert.equal(keyring.items.size, 1, "Nothing was deleted while the keyring was locked");
  keyring.unlock();
  assert.equal(await unprotectSecret(stored, keyring.options), "value");
  await discardSecret(stored, keyring.options);
  assert.equal(keyring.items.size, 0);
});

test("Windows Constrained Language Mode is named instead of a startup timeout", async () => {
  assert.equal(
    windowsPolicyBlocked,
    "Windows policy blocks the PowerShell features Versionstead needs (Constrained Language Mode).",
  );
  assert.equal(
    await windowsPolicyIssue(async () => ({ code: 0, stdout: "versionstead-full-language\r\n" })),
    null,
  );
  assert.equal(
    await windowsPolicyIssue(async () => ({
      code: 3,
      stdout: "versionstead-constrained-language\r\n",
    })),
    windowsPolicyBlocked,
  );
  assert.match(dpapiScript("Protect").split("\n")[0], /LanguageMode -ne 'FullLanguage'/);
});

test("DPAPI names the constrained marker before it reads the exit code, and fails generically otherwise", async () => {
  const generic = (error) =>
    !(error instanceof InputError) &&
    error.message === "Windows could not protect the local coordinator capability";
  // The language guard exits 3 after printing its marker: the policy is named, not the exit code.
  await assert.rejects(
    dpapi("AA==", "Protect", async () => ({
      code: 3,
      stdout: "versionstead-constrained-language\r\n",
    })),
    (error) =>
      error instanceof CredentialStorageUnavailable &&
      error instanceof InputError &&
      error.message === windowsPolicyBlocked,
  );
  for (const result of [
    { code: 1, stdout: "" }, // A blob this PC cannot decrypt: an unreadable credential.
    { code: 3, stdout: "QUJD" }, // Base64 text does not excuse a failed exit code.
    { code: 0, stdout: "not base64!" },
  ])
    await assert.rejects(
      dpapi("AA==", "Protect", async () => result),
      generic,
    );
  // What runs is the guarded script for that operation, with the value on standard input.
  const calls = [];
  const text = await dpapi("AA==", "Unprotect", async (script, input) => {
    calls.push([script, input]);
    return { code: 0, stdout: "QUJD\r\n" };
  });
  assert.equal(text, "QUJD");
  assert.deepEqual(calls, [[dpapiScript("Unprotect"), "AA=="]]);
});

test("a DPAPI run that never finished is a storage failure to try again, not a credential that cannot be read", async () => {
  // No exit code at all: PowerShell timed out or could not start.
  for (const [operation, message] of [
    ["Unprotect", "Windows did not finish reading the protected credential. Try again."],
    ["Protect", "Windows did not finish protecting the credential. Try again."],
  ] as const)
    await assert.rejects(
      dpapi("AA==", operation, async () => ({ code: null, stdout: "" })),
      (error) => error instanceof CredentialStorageUnavailable && error.message === message,
      operation,
    );
  // The policy marker still wins over a missing exit code, and a failed exit stays generic.
  await assert.rejects(
    dpapi("AA==", "Unprotect", async () => ({
      code: null,
      stdout: "versionstead-constrained-language\r\n",
    })),
    (error) =>
      error instanceof CredentialStorageUnavailable &&
      error instanceof InputError &&
      error.message === windowsPolicyBlocked,
  );
  await assert.rejects(
    dpapi("AA==", "Unprotect", async () => ({ code: 1, stdout: "" })),
    (error) => !(error instanceof InputError),
  );
});

test(
  "a real PowerShell session switched to Constrained Language Mode is named, and DPAPI never runs",
  { skip: process.platform !== "win32" },
  async () => {
    assert.equal(await windowsPolicyIssue(), null);
    // The language mode is switched inside the child session only; no machine policy is touched.
    const constrained = (script, input) =>
      runPowerShell(
        `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${script}`,
        input,
      );
    assert.equal(await windowsPolicyIssue(constrained), windowsPolicyBlocked);
    const { code, stdout } = await constrained(dpapiScript("Protect"), "AA==");
    assert.equal(code, 3);
    assert.match(stdout, /versionstead-constrained-language/);
  },
);

test(
  "a new data directory outside the profile gets an owner, SYSTEM and Administrators ACL on Windows",
  { skip: process.platform !== "win32" },
  async (t) => {
    // Only directories this test creates under its own temporary root are ever given an ACL.
    const base = await mkdtemp(join(tmpdir(), "versionstead-acl-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const profile = join(base, "profile");
    const outside = join(base, "data");
    createDataDirectory(outside, "win32", profile);
    const system32 = join(process.env.SystemRoot, "System32");
    const owner = /"(S-1-[0-9-]+)"\s*$/.exec(
      execFileSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8",
      }).trim(),
    )[1];
    const entries = (path) =>
      execFileSync(
        join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          // sid:inherited:rights:inheritance flags:propagation flags:allow or deny
          "(Get-Acl -LiteralPath $env:VERSIONSTEAD_ACL_PATH).Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value + ':' + $_.IsInherited + ':' + $_.FileSystemRights + ':' + $_.InheritanceFlags + ':' + $_.PropagationFlags + ':' + $_.AccessControlType }",
        ],
        {
          encoding: "utf8",
          // A PowerShell 7 parent (the CI shell, a pwsh terminal) leaves its own module path, from
          // which Windows PowerShell 5.1 cannot load Get-Acl; 5.1 rebuilds its default without it.
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
            ),
            VERSIONSTEAD_ACL_PATH: path,
          },
          stdio: ["ignore", "pipe", "ignore"],
        },
      )
        .trim()
        .split(/\r?\n/)
        .sort();
    // Exactly three explicit entries, each a full-control allow for this folder, its subfolders and its files.
    assert.deepEqual(
      entries(outside),
      [owner, "S-1-5-18", "S-1-5-32-544"]
        .map((sid) => `${sid}:False:FullControl:ContainerInherit, ObjectInherit:None:Allow`)
        .sort(),
    );
    const inside = join(profile, "data");
    createDataDirectory(inside, "win32", profile);
    assert(
      entries(inside).every((entry) => entry.split(":")[1] === "True"),
      "Inside the profile: inherited",
    );
    createDataDirectory(outside, "win32", profile); // An existing directory is left alone.
  },
);

test("a data directory that cannot be restricted is removed, and the owner's message survives a failed rollback", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "versionstead-acl-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const profile = join(base, "profile");
  // whoami.exe and icacls.exe are replaced for one synchronous call, so no access list can change. The
  // replacement fails with a message that holds the path, as a real tool's error would.
  const restrictFails = (name, beforeFailing) => {
    const dataDir = join(base, name);
    const tools = t.mock.method(childProcess, "execFileSync", () => {
      beforeFailing(dataDir);
      throw new Error(`The tools failed for ${dataDir}`);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => createDataDirectory(dataDir, "win32", profile),
        (error: Error) => error.message === dataDirectoryNotRestricted,
      );
    } finally {
      tools.mock.restore();
      syncBuiltinESMExports();
    }
    return dataDir;
  };
  assert(
    !existsSync(restrictFails("tools-fail", () => {})),
    "No unrestricted folder is left behind",
  );
  // A rollback that fails as well (here a file arrived in the new folder) must not replace the message
  // with a raw file-system error that holds the path.
  const kept = restrictFails("rollback-fails", (dataDir) =>
    writeFileSync(join(dataDir, "arrived"), ""),
  );
  assert(existsSync(join(kept, "arrived")));
});

test(
  "the coordinator program shows the data-folder message, with no path, when a new folder cannot be restricted",
  { skip: process.platform !== "win32" },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), "versionstead-acl-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const dataDir = join(base, "data");
    // Node cannot start without a real SystemRoot, so a preload moves it (and the profile) once Node has
    // started: the folder then lies outside the profile and no Windows tool can run.
    const preload = `data:text/javascript,${encodeURIComponent(
      `process.env.SystemRoot = ${JSON.stringify(join(base, "no-windows"))}; process.env.USERPROFILE = ${JSON.stringify(join(base, "profile"))};`,
    )}`;
    const started = spawnSync(
      process.execPath,
      [
        "--import",
        preload,
        fileURLToPath(new URL("../dist/bin.js", import.meta.url)),
        "--data-dir",
        dataDir,
        "--port",
        "0",
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(started.status, 1, started.stderr);
    assert.equal(
      started.stderr.trim(),
      `Versionstead could not start: ${dataDirectoryNotRestricted}`,
    );
    assert(!started.stderr.includes(base), "The path stays out of the output");
    assert(!existsSync(dataDir), "The folder that could not be restricted is not left behind");
  },
);

test(
  "a new data directory is owner-only on macOS and Linux",
  { skip: process.platform === "win32" },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), "versionstead-mode-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const dataDir = join(base, "data");
    createDataDirectory(dataDir);
    assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  },
);

test("every page the interface has is served, so a reload or a direct address finds it", async () => {
  const { readWebFile } = await import("../dist/web-files.js");
  const router = await readFile(new URL("../../web/src/router.tsx", import.meta.url), "utf8");
  const pages = [...router.matchAll(/^  path: "([^"]+)",$/gm)].map(([, path]) =>
    path!.replace("$computerId", "0b94c2f1-45ef-43d1-9ddc-a3ca661c08dd"),
  );
  assert.ok(pages.length > 10 && pages.includes("/find"), "The router's pages were read");
  const webRoot = await mkdtemp(join(tmpdir(), "versionstead-test-"));
  try {
    await writeFile(join(webRoot, "index.html"), "<main>Versionstead</main>");
    const missing = [];
    for (const page of pages) if (!(await readWebFile(webRoot, page))) missing.push(page);
    assert.deepEqual(missing, []);
  } finally {
    await rm(webRoot, { recursive: true, force: true });
  }
});

test("static serving exposes built routes/assets, never arbitrary workspace paths", async () => {
  const webRoot = await mkdtemp(join(tmpdir(), "versionstead-test-"));
  await mkdir(join(webRoot, "assets"));
  await writeFile(join(webRoot, "index.html"), "<main>Versionstead</main>");
  await writeFile(join(webRoot, "assets", "app-Ab12Cd34.js"), "export {};");
  await writeFile(join(webRoot, "assets", "theme-boot.js"), "(() => {})();");
  await writeFile(join(webRoot, "assets", "icon.svg"), "<svg/>");
  await writeFile(join(webRoot, "secret.txt"), "not public");
  const server = await startServer({ port: 0, webRoot });
  try {
    assert.equal(
      await (await fetch(`${server.origin}/coverage`)).text(),
      "<main>Versionstead</main>",
    );
    assert.equal((await fetch(`${server.origin}/assets/app-Ab12Cd34.js`)).status, 200);
    // Only Vite content-hashed assets may be cached immutably; unhashed public assets stay no-store.
    const cache = async (path) =>
      (await fetch(`${server.origin}${path}`)).headers.get("cache-control");
    assert.equal(await cache("/assets/app-Ab12Cd34.js"), "public, max-age=31536000, immutable");
    assert.equal(await cache("/assets/theme-boot.js"), "no-store");
    assert.equal(await cache("/assets/icon.svg"), "no-store");
    assert.equal(await cache("/coverage"), "no-store");
    assert.equal(await cache("/assets/missing.js"), "no-store");
    assert.equal(await cache("/api/status"), "no-store");
    for (const path of ["/settings/project", "/settings/scanning", "/settings/notifications"])
      assert.equal(
        await (await fetch(`${server.origin}${path}`)).text(),
        "<main>Versionstead</main>",
      );
    for (const path of [
      "/secret.txt",
      "/api/unknown",
      "/assets/%2e%2e%2fsecret.txt",
      "/assets/missing.js",
    ]) {
      assert.equal((await fetch(`${server.origin}${path}`)).status, 404, path);
    }
    assert.equal((await fetch(`${server.origin}/%zz`)).status, 400);
    assert.match(
      (await fetch(server.origin)).headers.get("content-security-policy"),
      /frame-ancestors 'none'/,
    );
  } finally {
    await server.close();
    assert.ok(webRoot.startsWith(join(tmpdir(), "versionstead-test-")));
    await rm(webRoot, { recursive: true, force: true });
  }
});

test("a request that hits a damaged database names the fix, not the generic failure", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-damaged-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  t.after(async () => {
    await server.close();
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const write = t.mock.method(MonitoringStorage.prototype, "write", () => {
    throw Object.assign(new Error(`database disk image is malformed: ${dataDir}`), { errcode: 11 });
  });
  const response = await fetch(`${server.origin}/api/settings`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ paused: true }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error:
      "The monitoring database is damaged, so changes are not being saved. Quit Versionstead, then run versionstead restore FILE with a backup made by versionstead backup, or move the database aside to start fresh.",
  });
  write.mock.restore(); // Shutdown saves too.
});

test("POST /api/scans/cancel validates its request and refuses a scan that is not running", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-cancel-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  t.after(async () => {
    await server.close();
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const post = (path, body) =>
    fetch(`${server.origin}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await post("/api/scans/cancel", {})).status, 400);
  assert.equal((await post("/api/scans/cancel", { scanId: "x".repeat(101) })).status, 400);
  const late = await post("/api/scans/cancel", { scanId: "finished-scan" });
  assert.equal(late.status, 400);
  assert.match(((await late.json()) as { error: string }).error, /already finished/);
  assert.equal((await post("/api/scans", { target: "failed" })).status, 202);
  assert.equal((await post("/api/scans", { target: "failed", projectId: "any" })).status, 400);
});

test("POST /api/scans/cancel answers 200 accepted for the running scan and rejects an id over 100 characters", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-cancel-run-"));
  const projectDir = join(dataDir, "selected");
  await mkdir(projectDir);
  await writeFile(join(projectDir, "package.json"), JSON.stringify({ name: "fixture" }));
  await writeFile(
    join(projectDir, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "fixture" } } }),
  );
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const coordinator = new MonitoringCoordinator({
    dataDir,
    // Held, and deaf to its signal: the Cancel takes effect when the scan reaches its commit.
    dependencyLookup: async (dependencies) => {
      await gate;
      return {
        dependencies: dependencies as import("@versionstead/contracts/monitoring").Dependency[],
        advisories: new Map(),
        coverage: [],
        errors: [],
      };
    },
  });
  coordinator.changeSettings({ paused: true });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  t.after(async () => {
    release();
    await server.close();
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const post = async (path, body) => {
    const response = await fetch(`${server.origin}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return [response.status, await response.json()];
  };
  const project = await coordinator.addProject({ path: projectDir, mode: "maintained" });
  coordinator.requestScan({ target: "projects", projectId: project.id });
  const { scanId } = coordinator.snapshot().scanProgress.active;
  assert.deepEqual(await post("/api/scans/cancel", { scanId }), [200, { accepted: true }]);
  assert.deepEqual(await post("/api/scans/cancel", { scanId: "x".repeat(101) }), [
    400,
    { error: "Invalid request fields" },
  ]);
  release();
  const deadline = Date.now() + 6000;
  while (coordinator.snapshot().scanProgress.active && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(coordinator.snapshot().history[0].cancelled, true);
});

test("server.close releases an active remote-updates long-poll promptly without stalling", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-close-longpoll-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  coordinator.changeSettings({ paused: true });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  t.after(async () => {
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  // Hold an active /api/remote-updates/next long-poll (default holdMs = 8000 ms).
  const poll = fetch(`${server.origin}/api/remote-updates/next`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = performance.now();
  await server.close();
  const response = await poll;
  assert.equal(response.status, 204);
  assert.ok(
    performance.now() - started < 2000,
    `close waited ${Math.round(performance.now() - started)} ms`,
  );
});

test("storage writes application state on a fresh DB and prunes source cache by prefix", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-storage-wavea-"));
  const storage = new MonitoringStorage(dataDir);
  let closed = false;
  t.after(async () => {
    if (!closed) storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  // writeApplication works before any readApplication call creates the table.
  storage.writeApplication({ ok: true });
  assert.deepEqual(storage.readApplication(), { ok: true });
  // pruneSources uses an indexable prefix range and leaves unrelated prefixes untouched.
  storage.writeSource("deps:a@1.0.0", { v: 1 }, "2026-01-01T00:00:00.000Z");
  storage.writeSource("deps:b@1.0.0", { v: 2 }, "2026-01-02T00:00:00.000Z");
  storage.writeSource("deps:c@1.0.0", { v: 3 }, "2026-01-03T00:00:00.000Z");
  storage.writeSource("eol:nodejs", { v: 9 }, "2025-01-01T00:00:00.000Z");
  storage.pruneSources("deps:", 2);
  assert.equal(storage.readSource("deps:a@1.0.0"), null);
  assert.deepEqual(storage.readSource("deps:b@1.0.0")?.value, { v: 2 });
  assert.deepEqual(storage.readSource("deps:c@1.0.0")?.value, { v: 3 });
  assert.deepEqual(storage.readSource("eol:nodejs")?.value, { v: 9 });
  storage.close();
  closed = true;
  const health = inspectDatabase(dataDir);
  assert.equal(health.exists, true);
  assert.equal(health.integrityOk, true);
  assert.equal(health.schemaVersion, 2);
  assert.ok(health.sizeBytes > 0);
  const compacted = compactDatabase(dataDir);
  assert.equal(compacted.integrityOk, true);
});

test("DPAPI defaults to CurrentUser scope and unprotectDpapi falls back to legacy LocalMachine blobs", async () => {
  assert.match(dpapiScript("Protect"), /DataProtectionScope\]::CurrentUser/);
  assert.match(dpapiScript("Unprotect", "LocalMachine"), /DataProtectionScope\]::LocalMachine/);
  const scopes = [];
  const legacyResult = await unprotectDpapi("AA==", async (script) => {
    const scope = script.includes("CurrentUser") ? "CurrentUser" : "LocalMachine";
    scopes.push(scope);
    return scope === "CurrentUser" ? { code: 1, stdout: "" } : { code: 0, stdout: "QUJD\r\n" };
  });
  assert.equal(legacyResult, "QUJD");
  assert.deepEqual(scopes, ["CurrentUser", "LocalMachine"]);
  // Constrained Language Mode or timeouts must not retry under LocalMachine.
  const clmScopes = [];
  await assert.rejects(
    unprotectDpapi("AA==", async (script) => {
      clmScopes.push(script.includes("CurrentUser") ? "CurrentUser" : "LocalMachine");
      return { code: 3, stdout: "versionstead-constrained-language\r\n" };
    }),
    (error) =>
      error instanceof CredentialStorageUnavailable && error.message === windowsPolicyBlocked,
  );
  assert.deepEqual(clmScopes, ["CurrentUser"]);
});

test("removeRuntime checks ownerId when present so PID reuse cannot remove another coordinator's descriptor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vs-owner-id-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tok = randomBytes(32).toString("base64url");
  await writeRuntime(dir, {
    origin: "http://127.0.0.1:4318",
    pid: process.pid,
    ownerId: "owner-new",
    token: tok,
    mode: "interactive",
    host: "session",
  });
  await removeRuntime(dir, "owner-old");
  assert.equal((await readRuntime(dir))?.ownerId, "owner-new");
  await removeRuntime(dir, "owner-new");
  assert.equal(await readRuntime(dir), null);
});

test("browser session cookies are distinct from the bearer token and cannot call shutdown or remote-updates", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "vs-session-scope-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  const token = randomBytes(32).toString("base64url");
  let shutdowns = 0;
  const server = await startServer({
    port: 0,
    monitoring: coordinator,
    authToken: token,
    onShutdown: () => {
      shutdowns++;
    },
  });
  t.after(async () => {
    await server.close();
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const session = await fetch(`${server.origin}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(session.status, 200);
  const setCookie = session.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /^versionstead_session=[^;]+; HttpOnly; SameSite=Strict; Path=\//);
  const cookiePair = setCookie.split(";")[0]!;
  const cookieValue = cookiePair.slice("versionstead_session=".length);
  assert.notEqual(cookieValue, token, "Browser cookie must not contain the raw bearer capability");

  // Browser cookie can read monitoring state, but cannot shut down or drive remote updates.
  assert.equal(
    (await fetch(`${server.origin}/api/monitoring`, { headers: { Cookie: cookiePair } })).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${server.origin}/api/shutdown`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: "{}",
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(`${server.origin}/api/remote-updates/next`, { headers: { Cookie: cookiePair } }))
      .status,
    403,
  );
  assert.equal(
    (
      await fetch(`${server.origin}/api/remote-updates/app`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ state: { status: "idle" }, refusal: null }),
      })
    ).status,
    403,
  );
  assert.equal(shutdowns, 0);
  // Bearer token still authorizes shutdown.
  assert.equal(
    (
      await fetch(`${server.origin}/api/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{}",
      })
    ).status,
    200,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdowns, 1);
});

test("GET /api/events streams ready, monitoring, and application SSE events and closes cleanly on shutdown", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "vs-sse-events-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  coordinator.changeSettings({ paused: true });
  const application = await ApplicationService.create(coordinator);
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({
    port: 0,
    monitoring: coordinator,
    application,
    authToken: token,
  });
  t.after(async () => {
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  assert.equal((await fetch(`${server.origin}/api/events`)).status, 401);
  const controller = new AbortController();
  const response = await fetch(`${server.origin}/api/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const waitForEvent = async (needle: string) => {
    const deadline = Date.now() + 5_000;
    while (!buffer.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle} in:\n${buffer}`);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    assert.ok(buffer.includes(needle), `expected ${needle} in SSE stream`);
  };

  await waitForEvent("event: ready\n");
  coordinator.changeSettings({ projectIntervalMinutes: 30 });
  await waitForEvent("event: monitoring\n");
  await application.changePreferences({ gitEnabled: false });
  await waitForEvent("event: application\n");

  // Shutting down the server with an open SSE stream must end the stream promptly without stalling.
  const startedClose = Date.now();
  await server.close();
  assert.ok(Date.now() - startedClose < 2_000, "SSE stream must not stall server shutdown");
  controller.abort();
});

test("GET /api/events throttles bursts of progress signals instead of flooding clients", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "vs-sse-throttle-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  coordinator.changeSettings({ paused: true });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({
    port: 0,
    monitoring: coordinator,
    authToken: token,
  });
  t.after(async () => {
    await server.close();
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const controller = new AbortController();
  const response = await fetch(`${server.origin}/api/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const readUntil = async (needle: string) => {
    const deadline = Date.now() + 3_000;
    while (!buffer.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle}`);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  };
  await readUntil("event: ready\n");

  // Emit 20 rapid progress ticks over ~100 ms; throttling (500 ms) must coalesce them into 1 frame.
  for (let i = 0; i < 20; i++) {
    (coordinator as any).emit("progress");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await readUntil("event: progress\n");
  const progressCount = buffer.split("event: progress\n").length - 1;
  assert.equal(progressCount, 1, `expected coalesced progress frames, got ${progressCount}`);
  controller.abort();
});

test("a coordinator that finds its port taken, or runs under another Node, says which", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-start-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const taken = createServer().listen(0, "127.0.0.1");
  await once(taken, "listening");
  t.after(() => taken.close());
  const { port } = taken.address() as AddressInfo;
  const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
  const start = (...before: string[]) =>
    spawnSync(process.execPath, [...before, bin, "--data-dir", dataDir, "--port", String(port)], {
      encoding: "utf8",
      timeout: 30_000,
    });
  const busy = start();
  assert.equal(busy.status, 1);
  assert.match(
    busy.stderr,
    new RegExp(`^Versionstead could not start: Port ${port} is already in use on this PC`, "m"),
  );
  // The command script refuses any Node but 24; the coordinator started directly says the same.
  const other = start(
    "--import",
    'data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"26.1.0"}})',
  );
  assert.equal(other.status, 1);
  assert.match(other.stderr, /^Versionstead could not start: This is Node\.js 26\.1\.0/m);
});
