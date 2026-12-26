// A loopback coordinator that serves the synthetic fixture, so both desktop apps can be compared on
// the same evidence without scanning anything or touching the owner's data.
// Usage: node mock-coordinator.mjs <data-dir> [--projects N] [--scanning]
import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { attentionCounts } from "../../../packages/contracts/dist/attention.js";
import { decodeMonitoringSnapshot } from "../../../packages/contracts/dist/monitoring.js";
import { decodeApplicationSnapshot } from "../../../packages/contracts/dist/application.js";
import { fixture } from "./fixture.mjs";

const [dataDir, ...flags] = process.argv.slice(2);
if (!dataDir || !isAbsolute(dataDir)) throw new Error("Pass an absolute data directory.");
const flag = (name) => (flags.includes(name) ? Number(flags[flags.indexOf(name) + 1]) || 0 : 0);
const { monitoring, application, computers } = fixture(Date.now(), {
  projects: flag("--projects"),
});
if (flags.includes("--scanning"))
  monitoring.scanProgress = {
    active: {
      targetId: "storefront",
      targetLabel: "storefront",
      kind: "project",
      scanId: "s1",
      stage: "versions",
      completed: 9,
      total: 24,
      startedAt: new Date(Date.now() - 12_000).toISOString(),
      updatedAt: new Date().toISOString(),
    },
    queued: [{ targetId: "mobile-app", targetLabel: "mobile-app", kind: "project" }],
  };
decodeMonitoringSnapshot(monitoring);
decodeApplicationSnapshot(application);

const token = "mock".padEnd(43, "k");
let revision = 1;
let deliver = () => {};
let failing = null;
const streams = new Set();
const changed = (kind) => {
  if (kind === "monitoring") revision++;
  for (const stream of streams) stream.write(`event: ${kind}\ndata: {}\n\n`);
};
const progress = () => ({
  revision: `mock-${revision}`,
  settings: monitoring.settings,
  attention: attentionCounts(monitoring, Date.now()),
  scanProgress: monitoring.scanProgress,
  notificationSummary: monitoring.notificationSummary,
  notificationNextAt: monitoring.notificationNextAt,
});
/** Each paired PC's own updates: its tools take 4 seconds, and Versionstead 4 to download and 4 to restart. */
const paired = Object.fromEntries(
  application.computers.map(({ id }) => [
    id,
    { app: "0.4.16", batch: null, started: null, fail: 0 },
  ]),
);
const pairedStatus = (pc) => {
  const at = pc.started === null ? null : (Date.now() - pc.started) / 1000;
  if (at !== null && at >= 4 && at < 8) return null;
  if (at !== null && at >= 8) Object.assign(pc, { app: "0.4.17", started: null });
  if (pc.batch?.status === "running" && Date.now() - Date.parse(pc.batch.startedAt) >= 4000) {
    Object.assign(pc.batch, { status: "finished", finishedAt: new Date().toISOString() });
    // `fail` of them fail, once.
    for (const [index, item] of pc.batch.items.entries())
      item.status = index < pc.fail ? "failed" : "succeeded";
    pc.fail = 0;
  }
  const percent = Math.min(100, Math.round((at ?? 0) * 25));
  const state =
    at === null
      ? { status: "idle" }
      : { status: "downloading", version: "0.4.17", percent, transferred: percent, total: 100 };
  return {
    allowed: true,
    appRunning: true,
    batch: pc.batch,
    app: { version: pc.app, update: { state, refusal: null } },
  };
};
/** Every request as `METHOD path body`, so a test can compare what each app sends. */
const log = join(dataDir, "requests.log");

const server = createServer(async (request, response) => {
  const path = new URL(request.url, "http://x").pathname;
  let body = "";
  for await (const chunk of request) body += chunk;
  const send = (value, status = 200, headers = {}) => {
    response.writeHead(status, { "Content-Type": "application/json", ...headers });
    response.end(value === undefined ? undefined : JSON.stringify(value));
  };
  if (request.headers.authorization !== `Bearer ${token}`)
    return send({ error: "Unauthorized" }, 401);
  if (request.method !== "GET")
    writeFileSync(log, `${request.method} ${path} ${body}\n`, { flag: "a" });
  const input = body ? JSON.parse(body) : {};
  if (path === "/api/status")
    return send({
      app: "Versionstead",
      appVersion: "0.4.16",
      protocolVersion: 1,
      startedAt: monitoring.runtime.startedAt,
      environment: {
        hostname: "workstation",
        platform: "linux",
        arch: "x64",
        nodeVersion: process.version,
      },
      capabilities: { inventory: true, updates: true, vulnerabilities: true, remoteAgents: true },
    });
  if (path === "/api/events") {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    response.write("event: ready\ndata: {}\n\n");
    streams.add(response);
    request.on("close", () => streams.delete(response));
    return;
  }
  if (path === "/api/monitoring/progress") return send(progress());
  if (path === "/api/monitoring") {
    const etag = `"mock-${revision}"`;
    if (request.headers["if-none-match"] === etag) return response.writeHead(304).end();
    return send(monitoring, 200, { ETag: etag });
  }
  if (path === "/api/application") return send(application);
  if (path === "/api/diagnostics")
    return send({
      checkedAt: new Date().toISOString(),
      database: { status: "ok", schemaVersion: 21, sizeBytes: 4_300_000, reclaimableBytes: 81_000 },
      logBytes: 12_400,
    });
  if (path === "/api/projects/find") {
    const found = (name, packageManager) => ({
      path: `${input.path}/${name}`,
      name,
      packageManager,
    });
    // Long enough to stop it with Escape.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return send({
      path: input.path,
      projects: [
        found("billing", "npm"),
        found("invoices", "pnpm"),
        { path: monitoring.projects[0].path, name: "storefront", packageManager: "pnpm" },
      ],
      unsupported: ["legacy"],
      unreadable: [],
      truncated: false,
    });
  }
  if (path === "/api/projects") {
    const name = input.path.split("/").at(-1);
    const project = { ...monitoring.projects[0], id: `added-${name}`, name, ...input };
    monitoring.projects.push(project);
    changed("monitoring");
    return send(project);
  }
  const computer = /^\/api\/application\/computers\/([^/]+)\/snapshot$/.exec(path)?.[1];
  if (computer) return send(computers[computer]);
  const [, updated, order] =
    /^\/api\/application\/computers\/([^/]+)\/updates(\/\w+)?$/.exec(path) ?? [];
  if (updated) {
    const pc = paired[updated];
    if (order === "/app") pc.started = Date.now();
    else if (request.method === "POST") {
      const { installations } = computers[updated].snapshot.inventory;
      pc.batch = {
        id: `01234567-89ab-cdef-0123-${String(Date.now()).slice(-12)}`,
        status: "running",
        stopped: false,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        note: null,
        items: input.items.map((item) => {
          const { rootId, manager, name, packageId } = installations.find(
            ({ id }) => id === item.installationId,
          );
          return {
            installationId: item.installationId,
            rootId,
            manager,
            name,
            packageId,
            previousVersion: item.expectedVersion,
            targetVersion: item.targetVersion,
            status: "updating",
            message: "",
          };
        }),
      };
    }
    if (request.method === "POST") return send({ accepted: true });
    const status = pairedStatus(pc);
    return status ? send(status) : send({ error: "The computer did not answer." }, 400);
  }
  if (path === "/api/application/ssh-hosts")
    return send({
      available: true,
      hosts: [{ host: "studio", username: "dev", port: 22 }, { host: "nas" }],
      error: null,
    });
  if (path === "/api/remote-updates/next") {
    // Held for 8 seconds as the real coordinator does, unless a test delivers something.
    const timer = setTimeout(() => deliver(null), 8000);
    deliver = (delivery) => {
      clearTimeout(timer);
      if (delivery) send(delivery);
      else response.writeHead(204).end();
    };
    return;
  }
  // For tests: what a finished scan or a paired PC would cause.
  if (path === "/mock/monitoring") {
    Object.assign(monitoring, input);
    changed("monitoring");
    return send({ accepted: true });
  }
  if (path === "/mock/application") {
    Object.assign(application, input);
    changed("application");
    return send({ accepted: true });
  }
  if (path === "/mock/paired") {
    Object.assign(paired[input.id], input);
    return send({ accepted: true });
  }
  if (path === "/mock/fail") {
    failing = input.path;
    return send({ accepted: true });
  }
  if (path === failing) return send({ error: "The local database is busy. Retry." }, 503);
  if (path === "/mock/remote") {
    deliver(input);
    return send({ accepted: true });
  }
  if (path === "/api/settings") {
    Object.assign(monitoring.settings, input);
    changed("monitoring");
    return send(monitoring.settings);
  }
  if (path === "/api/application/preferences") {
    Object.assign(application.preferences, input);
    changed("application");
    return send(application);
  }
  const selected = /^\/api\/projects\/([\w-]+)$/.exec(path)?.[1];
  if (selected) {
    const index = monitoring.projects.findIndex(({ id }) => id === selected);
    if (index < 0) return send({ error: "This project is no longer selected." }, 404);
    if (request.method === "DELETE") {
      monitoring.projects.splice(index, 1);
      monitoring.findings = monitoring.findings.filter(({ subjectId }) => subjectId !== selected);
      changed("monitoring");
      return send({ accepted: true });
    }
    Object.assign(monitoring.projects[index], input);
    changed("monitoring");
    return send(monitoring.projects[index]);
  }
  if (path === "/api/findings/rules") {
    const rule = {
      id: `rule-new-${revision}`,
      mode: input.mode,
      createdAt: new Date().toISOString(),
    };
    const target = monitoring.findings.find(({ id }) => id === input.findingId);
    if (!target) return send({ error: "This finding is no longer reported." }, 404);
    target.ruleId = rule.id;
    Object.assign(rule, {
      scope: {
        subjectId: target.subjectId,
        kind: target.kind,
        packageName: target.packageName ?? target.name,
      },
      ...(input.days
        ? { until: new Date(Date.now() + input.days * 86_400_000).toISOString() }
        : {}),
      ...(input.until ? { until: input.until } : {}),
      ...(input.untilNewerVersion ? { untilVersion: target.availableVersion } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    });
    monitoring.findingRules.push(rule);
    changed("monitoring");
    return send(rule);
  }
  const removed = /^\/api\/findings\/rules\/([\w-]+)$/.exec(path)?.[1];
  if (removed) {
    monitoring.findingRules = monitoring.findingRules.filter(({ id }) => id !== removed);
    for (const item of monitoring.findings) if (item.ruleId === removed) delete item.ruleId;
    changed("monitoring");
    return send({ accepted: true });
  }
  if (path.startsWith("/api/application/repositories") && request.method === "GET")
    return send([
      {
        id: "812",
        name: "acme/api-gateway",
        url: "https://github.com/acme/api-gateway",
        defaultBranch: "main",
        private: true,
      },
      {
        id: "813",
        name: "acme/design-tokens",
        url: "https://github.com/acme/design-tokens",
        defaultBranch: "main",
        private: false,
      },
    ]);
  if (path.startsWith("/api/application/") && request.method !== "GET") return send(application);
  if (request.method !== "GET") return send({ accepted: true });
  return send({ error: "Not found" }, 404);
});
server.listen(0, "127.0.0.1", () => {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  rmSync(log, { force: true });
  writeFileSync(
    join(dataDir, "runtime.json"),
    JSON.stringify({
      origin: `http://127.0.0.1:${server.address().port}`,
      pid: process.pid,
      mode: "interactive",
      host: "session",
      protection: "private-file",
      protectedToken: Buffer.from(token).toString("base64"),
    }),
    { mode: 0o600 },
  );
  console.log(`Mock coordinator on port ${server.address().port}`);
});
