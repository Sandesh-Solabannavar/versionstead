import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPeerCertificate,
  peerRequest,
  PeerRequestError,
  startPeerServer,
} from "../dist/adapters/paired-computers.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { peerFailure, PeerSupervisor } from "../dist/peer-supervisor.js";
import { matchesIfNoneMatch, startServer } from "../dist/server.js";

test("PeerSupervisor backs off transient and cert errors, and permanently blocks only on 401 unauthorized", () => {
  const supervisor = new PeerSupervisor(() => 1);
  const id = "peer-1";
  assert.equal(supervisor.isDue(id, 1_000), true);

  const f1 = supervisor.recordFailure(id, "transient", 1_000);
  assert.equal(f1.phase, "backoff");
  assert.equal(f1.failures, 1);
  // Downward jitter keeps the first retry at <= 30 s so it hits the next 30 s poll tick.
  assert.equal(f1.nextAttemptAt, 31_000);
  assert.equal(supervisor.isDue(id, 30_999), false);
  assert.equal(supervisor.isDue(id, 31_000), true);

  const f2 = supervisor.recordFailure(id, "transient", 31_000);
  assert.equal(f2.nextAttemptAt, 91_000);

  // Backoff caps at 300 s.
  let t = 91_000;
  for (let i = 0; i < 6; i++) {
    const f = supervisor.recordFailure(id, "transient", t);
    assert.ok(f.nextAttemptAt - t <= 300_000);
    t = f.nextAttemptAt;
  }

  // Success resets failures and returns to connected.
  supervisor.recordSuccess(id);
  assert.equal(supervisor.read(id).phase, "connected");
  assert.equal(supervisor.read(id).failures, 0);
  assert.equal(supervisor.isDue(id, t), true);

  // Certificate mismatch / expiry retry at the 300 s cap instead of permanently blocking.
  for (const kind of ["cert-mismatch", "cert-expired"] as const) {
    supervisor.reset(id);
    const certFail = supervisor.recordFailure(id, kind, 10_000);
    assert.equal(certFail.phase, "backoff");
    assert.equal(certFail.nextAttemptAt, 310_000);
    assert.equal(supervisor.isDue(id, 309_999), false);
    assert.equal(supervisor.isDue(id, 310_000), true);
  }

  // Explicit 401 unauthorized blocks permanently until reset.
  supervisor.reset(id);
  const blocked = supervisor.recordFailure(id, "unauthorized", 10_000);
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.kind, "unauthorized");
  assert.equal(supervisor.isDue(id, 10_000 + 86_400_000), false);

  supervisor.reset(id);
  assert.equal(supervisor.isDue(id, 10_000), true);
});

test("each paired-PC failure names the PC that failed, and what to try there", () => {
  const office = { label: "Office", origin: "https://192.168.1.20:4389" };
  const kinds = [
    "unauthorized",
    "cert-mismatch",
    "cert-expired",
    "rate-limited",
    "malformed",
    "rejected",
    "refused",
    "transient",
  ] as const;
  const messages = kinds.map((kind) => peerFailure(kind, office).message);
  assert.equal(new Set(messages).size, kinds.length, "No two causes read the same");
  for (const message of messages) assert.match(message, /Office/);
  // An address that changed or a closed port is the usual cause, so both are spelled out.
  assert.match(peerFailure("transient", office).steps.join(" "), /192\.168\.1\.20:4389/);
  assert.match(peerFailure("transient", office).steps.join(" "), /TCP port 4389/);
  // Through a tunnel the network got there, so the steps are about Versionstead on that PC.
  const tunnelled = peerFailure("transient", { ...office, ssh: { host: "office" } });
  assert.match(tunnelled.message, /SSH/);
  assert.doesNotMatch(tunnelled.steps.join(" "), /firewall/);
});

test("peerRequest tells a closed port and a refused request from no answer", async (t) => {
  const answers = createServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
  await once(answers, "listening");
  const { port } = answers.address() as AddressInfo;
  const options = {
    token: randomBytes(32).toString("base64url"),
    nonce: randomBytes(32).toString("base64url"),
  };
  const failsAs = (kind: string, more = {}) =>
    assert.rejects(
      peerRequest(`https://127.0.0.1:${port}`, "0".repeat(64), "/evidence", {
        ...options,
        ...more,
      }),
      (error) => error instanceof PeerRequestError && error.kind === kind,
    );
  await failsAs("transient");
  answers.close();
  await once(answers, "close");
  await failsAs("refused");
  // A refused tunnel port is this PC's own end of the SSH connection, not the other PC.
  await failsAs("transient", { tunnelPort: port });

  const dataDir = await mkdtemp(join(tmpdir(), "vs-peer-rejected-"));
  const monitoring = new MonitoringCoordinator({ dataDir, lookup: false });
  const cert = createPeerCertificate("127.0.0.1");
  const listener = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate: cert,
    snapshot: () => monitoring.snapshot(),
    pair: () => ({ token: "", deviceId: monitoring.device.id }),
    authenticate: () => "client",
    scan: () => {},
    revoke: () => {},
    rule: () => {},
    updates: {
      checkAllowed: () => {},
      start: async () => {},
      startApp: async () => {},
      read: () => ({ allowed: false, appRunning: false, batch: null }),
      stop: () => {},
    },
  });
  t.after(async () => {
    await listener.close();
    await monitoring.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await assert.rejects(
    peerRequest(`https://127.0.0.1:${listener.port}`, cert.fingerprint, "/evidence", {
      ...options,
      nonce: "bad",
    }),
    (error) => error instanceof PeerRequestError && error.kind === "rejected",
  );
});

test("peerRequest classifies wrong certificate pin and 401 unauthorized over real TLS", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "vs-peer-tls-"));
  const monitoring = new MonitoringCoordinator({ dataDir, lookup: false });
  const cert = createPeerCertificate("127.0.0.1");
  const listener = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate: cert,
    snapshot: () => monitoring.snapshot(),
    pair: () => ({ token: randomBytes(32).toString("base64url"), deviceId: monitoring.device.id }),
    authenticate: () => null,
    scan: () => {},
    revoke: () => {},
    rule: () => {},
    updates: {
      checkAllowed: () => {},
      start: async () => {},
      startApp: async () => {},
      read: () => ({ allowed: false, appRunning: false, batch: null }),
      stop: () => {},
    },
  });
  t.after(async () => {
    await listener.close();
    await monitoring.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const origin = `https://127.0.0.1:${listener.port}`;

  // Wrong pin -> cert-mismatch.
  await assert.rejects(
    peerRequest(origin, "0".repeat(64), "/evidence", {
      token: randomBytes(32).toString("base64url"),
      nonce: randomBytes(32).toString("base64url"),
    }),
    (error) => error instanceof PeerRequestError && error.kind === "cert-mismatch",
  );

  // Correct pin, revoked token -> unauthorized.
  await assert.rejects(
    peerRequest(origin, cert.fingerprint, "/evidence", {
      token: randomBytes(32).toString("base64url"),
      nonce: randomBytes(32).toString("base64url"),
    }),
    (error) => error instanceof PeerRequestError && error.kind === "unauthorized",
  );
});

test("matchesIfNoneMatch implements RFC 9110 weak comparison for ETag headers", () => {
  assert.equal(matchesIfNoneMatch('"abc"', '"abc"'), true);
  assert.equal(matchesIfNoneMatch('W/"abc"', '"abc"'), true);
  assert.equal(matchesIfNoneMatch('"abc"', 'W/"abc"'), true);
  assert.equal(matchesIfNoneMatch('"x", W/"abc", "y"', '"abc"'), true);
  assert.equal(matchesIfNoneMatch("*", '"abc"'), true);
  assert.equal(matchesIfNoneMatch('"ab"', '"abc"'), false);
  assert.equal(matchesIfNoneMatch(undefined, '"abc"'), false);
  assert.equal(matchesIfNoneMatch('"abc"', undefined), false);
});

test("GET /api/application returns an ETag and answers 304 Not Modified on matching If-None-Match", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "vs-app-etag-"));
  const authToken = randomBytes(32).toString("base64url");
  const monitoring = new MonitoringCoordinator({ dataDir, lookup: false });
  const server = await startServer({
    port: 0,
    monitoring,
    authToken,
    webRoot: dataDir,
  });
  t.after(async () => {
    await server.close();
    await monitoring.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const first = await fetch(`${server.origin}/api/application`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag");
  assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'));

  const second = await fetch(`${server.origin}/api/application`, {
    headers: { Authorization: `Bearer ${authToken}`, "If-None-Match": etag },
  });
  assert.equal(second.status, 304);
  assert.equal(second.headers.get("etag"), etag);
  assert.equal(await second.text(), "");
});
