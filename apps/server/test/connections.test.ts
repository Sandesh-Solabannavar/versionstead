import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect, type Socket } from "node:net";
import { createServer as createHttpsServer } from "node:https";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { ApplicationService } from "../dist/application.js";
import { startServer } from "../dist/server.js";
import { RemoteUpdateRefused } from "../dist/remote-updates.js";
import {
  createPeerCertificate,
  peerCertificate,
  peerRequest,
  startPeerServer,
} from "../dist/adapters/paired-computers.js";
import {
  classifySshError,
  configuredHost,
  parseSshConfig,
  readSshConfig,
  sshTunnelArguments,
  validateSshTarget,
  startSshTunnel,
} from "../dist/adapters/ssh-connections.js";
import {
  parsePairingInvitation,
  remotePairingFields,
  decodeApplicationSnapshot,
} from "@versionstead/contracts/application";
import { keyringSkip, testCredentials } from "./credentials.ts";

/** Update routes for a listener whose test never reaches them. */
const noUpdates = {
  checkAllowed: () => {},
  start: async () => {},
  startApp: async () => {},
  read: () => ({ allowed: false, appRunning: false, batch: null }),
  stop: () => {},
};
const encode = (data) => Buffer.from(JSON.stringify(data)).toString("base64url");
const identity = () => ({
  version: 1,
  origin: "https://100.64.1.2:4389",
  fingerprint: "a".repeat(64),
  deviceId: randomUUID(),
  label: "Studio · 电脑",
  code: randomBytes(32).toString("base64url"),
});
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const port = (server.address() as import("node:net").AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function fixture(t, credentials = {}) {
  const path = await mkdtemp(join(tmpdir(), "versionstead-connections-"));
  const core = new MonitoringCoordinator({ dataDir: path, lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(core, undefined, undefined, undefined, credentials);
  t.after(async () => {
    await app.close();
    await core.close();
    assert(path.startsWith(join(tmpdir(), "versionstead-connections-")));
    await rm(path, { recursive: true, force: true });
  });
  return { app, core };
}

test("pairing URL autofill and separate host/code preserve the original certificate and device identity", () => {
  const data = identity();
  const code = encode(data);
  const parsed = parsePairingInvitation(code);
  assert.deepEqual(parsed.identity, data);
  assert.equal(parsed.pairingCode, code);
  assert.equal(parsePairingInvitation(parsed.url).host, data.origin);
  assert.equal(remotePairingFields("100.64.1.2:4389", code), parsed.url);
  assert.throws(() => remotePairingFields("100.64.1.3:4389", code), /does not match/);
  assert.throws(
    () => parsePairingInvitation(`https://100.64.1.3:4389/#pair=${code}`),
    /valid Versionstead/,
  );
  for (const patch of [
    { fingerprint: "" },
    { code: "abc" },
    { deviceId: "1".repeat(36) },
    { origin: "https://public.example.com" },
    { label: "Unsafe\nlabel" },
    { version: 2 },
  ])
    assert.throws(() => parsePairingInvitation(encode({ ...data, ...patch })));
  for (const value of [
    "",
    "not a code",
    "a".repeat(4097),
    `${data.origin}/#token=${code}`,
    `${data.origin}/?pair=${code}`,
    `${data.origin}/path#pair=${code}`,
  ])
    assert.throws(() => parsePairingInvitation(value));
});

test("SSH parsing and tunnel arguments never evaluate config programs or execute a remote command", () => {
  const entries = parseSshConfig(
    'Host studio\n  HostName pc.example.com\n  User owner\n  Port 2222\n  IdentityFile "~/my key"\nHost *\n  ServerAliveInterval 99\n',
  );
  assert.equal(entries[1].values.hostname, "pc.example.com");
  const args = sshTunnelArguments({ host: "studio" }, identity().origin, 54321, entries[1].values);
  assert(args.includes("-N"));
  assert.deepEqual(args.slice(-3), ["-L", "127.0.0.1:54321:100.64.1.2:4389", "pc.example.com"]);
  assert(args.includes("StrictHostKeyChecking=yes"));
  assert(args.includes("BatchMode=yes"));
  assert(args.includes("ProxyCommand=none"));
  // `-F none` already leaves KnownHostsCommand unset, and OpenSSH before 8.5 rejects the option.
  assert(!args.some((arg) => /^KnownHostsCommand/i.test(arg)));
  assert.equal(args[args.indexOf("-F") + 1], "none");
  assert.equal(args[args.indexOf("-l") + 1], "owner");
  assert.equal(args[args.indexOf("-p") + 1], "2222");
  assert(!args.includes("-A"));
  for (const directive of [
    "ProxyCommand unsafe",
    "ProxyJump bastion",
    "KnownHostsCommand unsafe",
    "LocalCommand unsafe",
    "PKCS11Provider unsafe",
    "SecurityKeyProvider unsafe",
  ]) {
    const parsed = parseSshConfig(directive);
    assert.throws(() => configuredHost(parsed, "studio"), /not supported/);
  }
  // Match, IdentityAgent, Include, negated patterns, and unrelated ProxyJump hosts must not break clean hosts.
  const mixed = parseSshConfig(
    [
      "Include config.d/*",
      "Host *",
      "  IdentityAgent ~/.1password/agent.sock",
      "Match exec test",
      "  HostName wrong.invalid",
      "Host work",
      "  ProxyJump bastion",
      "Host studio *.lan !blocked.lan",
      "  HostName pc.example.com",
      '  IdentityFile "~/my #1 key"',
    ].join("\n"),
  );
  assert.deepEqual(
    { ...configuredHost(mixed, "studio") },
    {
      hostname: "pc.example.com",
      identityfile: "~/my #1 key",
    },
  );
  assert.deepEqual(
    { ...configuredHost(mixed, "nas.lan") },
    {
      hostname: "pc.example.com",
      identityfile: "~/my #1 key",
    },
  );
  assert.deepEqual({ ...configuredHost(mixed, "blocked.lan") }, {});
  assert.throws(() => configuredHost(mixed, "work"), /not supported/);
  for (const target of [
    { host: "-oProxyCommand=unsafe" },
    { host: "pc;unsafe" },
    { host: "pc", username: "owner&unsafe" },
    { host: "pc", port: 0 },
    { host: "pc", port: 22.5 },
  ])
    assert.throws(() => validateSshTarget(target));
  assert.throws(() =>
    sshTunnelArguments({ host: "studio" }, identity().origin, 54321, { hostname: "-unsafe" }),
  );
  assert.throws(() =>
    sshTunnelArguments({ host: "studio" }, identity().origin, 54321, {
      identityfile: "relative-key",
    }),
  );
  for (const path of [
    "//server/secret",
    "\\\\server\\secret",
    '~/bad"key',
    "~/bad\tkey",
    "~/${KEY}",
  ])
    assert.throws(() =>
      sshTunnelArguments({ host: "studio" }, identity().origin, 54321, {
        identityfile: path,
      }),
    );
  const files = sshTunnelArguments({ host: "studio" }, identity().origin, 54321, {
    userknownhostsfile: "~/known hosts",
  });
  assert(files.some((arg) => /^UserKnownHostsFile=".+\/known hosts"$/.test(arg)));

  // classifySshError maps stderr to path-free, owner-actionable diagnostics.
  assert.match(
    classifySshError(
      "@@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! Offending ED25519 key in /home/alice/.ssh/known_hosts:4",
    ),
    /host key changed/,
  );
  assert.doesNotMatch(
    classifySshError("Offending ED25519 key in /home/alice/.ssh/known_hosts:4"),
    /alice/,
  );
  assert.match(classifySshError("Host key verification failed."), /not trusted yet/);
  assert.match(classifySshError("Permission denied (publickey)."), /authentication failed/);
  assert.match(
    classifySshError("sign_and_send_pubkey: signing failed: agent refused operation"),
    /agent refused signing/,
  );
  assert.match(
    classifySshError("ssh: connect to host 10.0.0.9 port 22: Connection refused"),
    /Could not reach/,
  );
});

test("readSshConfig expands Includes in place, preserves Host/Match scope, supports ProxyJump none, and skips unusual Host patterns", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vs-ssh-inc-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh", "config.d"), { recursive: true });
  await writeFile(join(home, "outside.conf"), "Host leaked\n  HostName 10.0.0.99\n");
  await writeFile(
    join(home, ".ssh", "config.d", "studio.conf"),
    "Host studio\n  HostName 10.0.0.2\n  User alice\n  Port 2222\n  ProxyJump none\n",
  );
  await writeFile(join(home, ".ssh", "config.d", "corp.conf"), "Host *\n  User bob\n  Port 2200\n");
  await writeFile(join(home, ".ssh", "config.d", "match-only.conf"), "Host *\n  User matchuser\n");
  await writeFile(
    join(home, ".ssh", "config"),
    [
      "Include config.d/studio.conf",
      "Include ../outside.conf",
      "Host fe80::1 _weird",
      "  HostName 10.0.0.77",
      "Host *.corp",
      "  Include config.d/corp.conf",
      "Match exec true",
      "  Include config.d/match-only.conf",
      "Host *",
      "  User defaultuser",
      "  Port 22",
      "  ProxyJump bastion",
    ].join("\n"),
  );
  const entries = await readSshConfig(home);
  // In-place Include above Host * wins first-value precedence AND ProxyJump none overrides Host * ProxyJump.
  assert.deepEqual(
    { ...configuredHost(entries, "studio") },
    { hostname: "10.0.0.2", user: "alice", port: "2222" },
  );
  assert.throws(() => configuredHost(entries, "app.corp"), /proxyjump/i);
  assert.equal(
    entries.some((e) => e.patterns.includes("leaked")),
    false,
  );
  // Scoped Include inside Host *.corp applies only to *.corp; Match-scoped Include never leaks.
  await writeFile(
    join(home, ".ssh", "config"),
    [
      "Include config.d/studio.conf",
      "Host *.corp",
      "  Include config.d/corp.conf",
      "Match exec true",
      "  Include config.d/match-only.conf",
      "Host *",
      "  User defaultuser",
      "  Port 22",
    ].join("\n"),
  );
  const scoped = await readSshConfig(home);
  assert.deepEqual(
    { ...configuredHost(scoped, "studio") },
    { hostname: "10.0.0.2", user: "alice", port: "2222" },
  );
  assert.deepEqual({ ...configuredHost(scoped, "app.corp") }, { user: "bob", port: "2200" });
  assert.deepEqual({ ...configuredHost(scoped, "other") }, { user: "defaultuser", port: "22" });

  // Same Include file referenced under two separate Host blocks must apply to both (cycles only on active chain).
  await writeFile(
    join(home, ".ssh", "config.d", "common.conf"),
    "User deploy\nPort 2222\nProxyJump bastion\n",
  );
  await writeFile(join(home, ".ssh", "config.d", "shared.conf"), "User deploy\nPort 2222\n");
  await writeFile(
    join(home, ".ssh", "config.d", "cycle-a.conf"),
    "Include config.d/cycle-b.conf\nUser from-a\n",
  );
  await writeFile(
    join(home, ".ssh", "config.d", "cycle-b.conf"),
    "Include config.d/cycle-a.conf\nPort 2201\n",
  );
  await writeFile(
    join(home, ".ssh", "config"),
    [
      "Host a",
      "  Include config.d/common.conf",
      "Host b",
      "  Include config.d/common.conf",
      "Host c",
      "  Include config.d/shared.conf",
      "Host d",
      "  Include config.d/shared.conf",
      "Host cyc",
      "  Include config.d/cycle-a.conf",
    ].join("\n"),
  );
  const reused = await readSshConfig(home);
  assert.throws(() => configuredHost(reused, "a"), /proxyjump/i);
  assert.throws(() => configuredHost(reused, "b"), /proxyjump/i);
  assert.deepEqual({ ...configuredHost(reused, "c") }, { user: "deploy", port: "2222" });
  assert.deepEqual({ ...configuredHost(reused, "d") }, { user: "deploy", port: "2222" });
  assert.deepEqual({ ...configuredHost(reused, "cyc") }, { user: "from-a", port: "2201" });

  // Hitting the 200-host limit inside an Include must throw instead of attaching later lines to the wrong block.
  const manyHosts = Array.from({ length: 198 }, (_, i) => `Host h${i}\n  User u${i}`).join("\n");
  await writeFile(join(home, ".ssh", "config.d", "many.conf"), manyHosts);
  await writeFile(
    join(home, ".ssh", "config"),
    ["Include config.d/many.conf", "Host *", "  ProxyJump bastion"].join("\n"),
  );
  await assert.rejects(readSshConfig(home), /too many hosts/i);

  // Exceeding the 32-file Include cap must throw instead of silently skipping later includes (which could drop ProxyJump).
  const thirtyThree = Array.from(
    { length: 33 },
    (_, i) => `Host inc${i}\n  Include config.d/common.conf`,
  ).join("\n");
  await writeFile(join(home, ".ssh", "config"), thirtyThree);
  await assert.rejects(readSshConfig(home), /too many files/i);

  // Exceeding Include nesting depth (4) must also throw instead of silently skipping deeper files.
  for (let d = 1; d <= 5; d++) {
    await writeFile(
      join(home, ".ssh", "config.d", `depth-${d}.conf`),
      d < 5 ? `Include config.d/depth-${d + 1}.conf\n` : "ProxyJump bastion\n",
    );
  }
  await writeFile(join(home, ".ssh", "config"), "Host deep\n  Include config.d/depth-1.conf\n");
  await assert.rejects(readSshConfig(home), /nesting exceeds/i);
});

test("an aborted SSH attempt creates no subprocess or forwarding listener", async () => {
  await assert.rejects(
    startSshTunnel({ host: "unused.invalid" }, identity().origin, AbortSignal.abort()),
    /abort/i,
  );
});

test("real HTTPS pairing links persist enable switches and keep last evidence while disabled", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const host = await fixture(t, credentials);
  const client = await fixture(t, credentials);
  await host.app.changeSharing(true, "127.0.0.1", await freePort());
  const link = parsePairingInvitation(host.app.createInvitation().invitation).url;
  const state = await client.app.pairComputer(link);
  const computer = state.computers[0];
  assert.equal(computer.enabled, true);
  const evidence = client.app.computerSnapshot(computer.id).snapshot;
  assert.equal(evidence.device.id, host.core.snapshot().device.id);
  await client.app.changeComputer(computer.id, false);
  assert.equal((client.core.readApplication() as any).computers[0].enabled, false);
  assert.deepEqual(client.app.computerSnapshot(computer.id).snapshot, evidence);
  await assert.rejects(client.app.scanComputer(computer.id), /Enable this environment/);
  await assert.rejects(client.app.refreshComputer(computer.id), /Enable this environment/);
  await host.app.changeSharing(false);
  await client.app.changeComputer(computer.id, true);
  assert.match(client.app.snapshot().computers[0].error, /retained/);
  assert.deepEqual(client.app.computerSnapshot(computer.id).snapshot, evidence);
  await client.app.changeComputer(computer.id, false);
  await client.app.close();
  const reopened = await ApplicationService.create(
    client.core,
    undefined,
    undefined,
    undefined,
    credentials,
  );
  t.after(() => reopened.close());
  assert.equal(reopened.snapshot().computers[0].enabled, false);
  assert.deepEqual(reopened.computerSnapshot(computer.id).snapshot, evidence);
});

test("an allowed paired PC's updates start from the requesting PC and its progress comes back", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const host = await fixture(t, credentials);
  const client = await fixture(t, credentials);
  await host.app.changeSharing(true, "127.0.0.1", await freePort());
  const link = parsePairingInvitation(host.app.createInvitation().invitation).url;
  const computer = (await client.app.pairComputer(link)).computers[0];
  const item = { installationId: "a".repeat(32), expectedVersion: "1.0.0", targetVersion: "1.1.0" };
  const label = host.core.snapshot().device.label;
  await assert.rejects(
    client.app.startComputerUpdates(computer.id, [item]),
    new RegExp(`${label} has not allowed updates from this PC`),
  );
  host.app.changeClientUpdates(host.app.snapshot().sharing.clients[0].id, true);
  await assert.rejects(
    client.app.startComputerUpdates(computer.id, [item]),
    /desktop app isn't running/,
  );
  const batch: import("@versionstead/contracts/global-tool-updates").GlobalToolUpdateBatch = {
    id: randomUUID(),
    status: "running",
    stopped: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    note: null,
    items: [
      {
        installationId: item.installationId,
        rootId: "b".repeat(32),
        manager: "npm",
        name: "tool",
        packageId: "tool",
        previousVersion: item.expectedVersion,
        targetVersion: item.targetVersion,
        status: "updating",
        message: "",
      },
    ],
  };
  const delivery = host.app.remoteUpdates.next().then((delivered) => {
    assert(delivered?.start);
    host.app.remoteUpdates.result({ requestId: delivered.start.requestId, ok: true, message: "" });
    host.app.remoteUpdates.progress(batch);
  });
  await client.app.startComputerUpdates(computer.id, [item]);
  await delivery;
  assert.deepEqual(await client.app.computerUpdates(computer.id), {
    allowed: true,
    appRunning: true,
    batch,
    app: { version: host.app.snapshot().update.currentVersion, update: null },
  });
  await client.app.stopComputerUpdates(computer.id);
  await client.app.changeComputer(computer.id, false);
  await assert.rejects(
    client.app.computerUpdates(computer.id),
    /Enable this environment before updating it\./,
  );
  await assert.rejects(
    client.app.stopComputerUpdates("missing"),
    /This PC is no longer connected\./,
  );
});

test("an allowed paired PC starts an update of Versionstead itself and reads how it stands", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const host = await fixture(t, credentials);
  const client = await fixture(t, credentials);
  await host.app.changeSharing(true, "127.0.0.1", await freePort());
  const link = parsePairingInvitation(host.app.createInvitation().invitation).url;
  const computer = (await client.app.pairComputer(link)).computers[0];
  await assert.rejects(
    client.app.startComputerAppUpdate(computer.id),
    /has not allowed updates from this PC/,
  );
  host.app.changeClientUpdates(host.app.snapshot().sharing.clients[0].id, true);
  const delivery = host.app.remoteUpdates.next();
  const started = client.app.startComputerAppUpdate(computer.id);
  const delivered = await delivery;
  assert.equal(delivered?.start, null);
  assert(delivered?.app);
  host.app.remoteUpdates.result({ requestId: delivered.app.requestId, ok: true, message: "" });
  await started;
  const update = { state: { status: "downloaded", version: "9.9.9" }, refusal: null } as const;
  host.app.remoteUpdates.reportApp(update);
  assert.deepEqual((await client.app.computerUpdates(computer.id)).app, {
    version: host.app.snapshot().update.currentVersion,
    update,
  });
});

test("forwarded HTTPS preserves peer authority and validates the pin before credentials cross the tunnel", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const host = await fixture(t, credentials);
  await host.app.changeSharing(true, "127.0.0.1", await freePort());
  const invitation = parsePairingInvitation(host.app.createInvitation().invitation).identity;
  const sockets = new Set<Socket>();
  const forward = createServer((socket) => {
    const upstream = connect({ host: "127.0.0.1", port: host.app.snapshot().sharing.port });
    for (const stream of [socket, upstream]) {
      sockets.add(stream);
      stream.on("close", () => sockets.delete(stream));
      stream.on("error", () => {
        socket.destroy();
        upstream.destroy();
      });
    }
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise((resolve) => forward.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => forward.close(resolve));
  });
  const tunnelPort = (forward.address() as import("node:net").AddressInfo).port;
  await assert.rejects(
    peerRequest(invitation.origin, "b".repeat(64), "/pair", {
      tunnelPort,
      body: { code: invitation.code, label: "Tunnel fixture", deviceId: randomUUID() },
    }),
    /verify its certificate/,
  );
  assert.equal(host.app.snapshot().sharing.clients.length, 0);
  const paired: any = await peerRequest(invitation.origin, invitation.fingerprint, "/pair", {
    tunnelPort,
    body: { code: invitation.code, label: "Tunnel fixture", deviceId: randomUUID() },
  });
  assert.equal(
    host.app.snapshot().sharing.clients.length,
    1,
    "A failed pin must not consume the one-time code",
  );
  const nonce = randomBytes(32).toString("base64url");
  const evidence: any = await peerRequest(invitation.origin, invitation.fingerprint, "/evidence", {
    tunnelPort,
    token: paired.token,
    nonce,
  });
  assert.equal(evidence.nonce, nonce);
  assert.equal(evidence.snapshot.device.id, host.core.snapshot().device.id);
});

test("a scan requested again within the peer's cooldown reads as recent, not as an unreachable or revoked PC", async (t) => {
  const certificate = await createPeerCertificate();
  let scans = 0;
  const peer = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate,
    snapshot: () => {
      throw new Error("unused");
    },
    pair: () => {
      throw new Error("unused");
    },
    authenticate: (token) => (token === "fixture-token" ? "fixture-client" : null),
    scan: () => {
      scans++;
    },
    revoke: () => {},
    rule: () => {},
    updates: noUpdates,
  });
  t.after(() => peer.close());
  const scan = () =>
    peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, "/scan", {
      token: "fixture-token",
      body: {},
    });
  assert.deepEqual(await scan(), { accepted: true });
  await assert.rejects(scan(), {
    message: "This PC was asked to scan recently. Try again in a minute.",
  });
  assert.equal(scans, 1, "The cooldown must not start a second scan");
  // An ended pairing reads the same whatever was asked, and says what to do about it.
  for (const path of ["/scan", "/rules", "/updates/stop"] as const)
    await assert.rejects(
      peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, path, {
        token: "revoked-token",
        body: {},
      }),
      {
        kind: "unauthorized",
        message:
          "The paired PC revoked or removed this PC's access. Create a pairing link there and add it here.",
      },
    );
  // A pairing link that PC refuses is not "unavailable": it says what can be wrong with the link.
  await assert.rejects(
    peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, "/pair", {
      body: { code: "x".repeat(43), label: "Desk", deviceId: randomUUID() },
    }),
    {
      message:
        "That PC did not accept the pairing link. A link works once and for five minutes, and a PC lists at most 16 paired PCs. Create a new link there.",
    },
  );
});

const updateItem = {
  installationId: "a".repeat(32),
  expectedVersion: "1.0.0",
  targetVersion: "1.1.0",
};

/**
 * A real peer listener whose update routes reach `updates`, and a request to it as the fixture client.
 */
async function updatePeer(
  t: TestContext,
  updates: Partial<Parameters<typeof startPeerServer>[0]["updates"]>,
): Promise<
  (
    path: "/updates" | "/updates/app" | "/updates/stop",
    options?: Parameters<typeof peerRequest>[3],
  ) => Promise<unknown>
> {
  const certificate = await createPeerCertificate();
  const peer = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate,
    snapshot: () => {
      throw new Error("unused");
    },
    pair: () => {
      throw new Error("unused");
    },
    authenticate: (token) => (token === "fixture-token" ? "fixture-client" : null),
    scan: () => {},
    revoke: () => {},
    rule: () => {},
    updates: { ...noUpdates, ...updates },
  });
  t.after(() => peer.close());
  return (path, options = {}) =>
    peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, path, {
      token: "fixture-token",
      ...options,
    });
}

test("the peer update routes pass the host's refusal and its reason to the requesting PC", async (t) => {
  const calls: string[] = [];
  const request = await updatePeer(t, {
    start: async (client, items) => {
      calls.push(`start ${client} ${items.length}`);
      throw new RemoteUpdateRefused(403, "Desk has not allowed updates from this PC.");
    },
    read: (client) => {
      calls.push(`read ${client}`);
      return { allowed: false, appRunning: true, batch: null };
    },
    stop: (client) => {
      calls.push(`stop ${client}`);
    },
  });
  await assert.rejects(request("/updates", { body: { items: [updateItem] } }), {
    message: "Desk has not allowed updates from this PC.",
  });
  assert.deepEqual(await request("/updates"), { allowed: false, appRunning: true, batch: null });
  assert.deepEqual(await request("/updates/stop", { body: {} }), { accepted: true });
  assert.deepEqual(calls, ["start fixture-client 1", "read fixture-client", "stop fixture-client"]);
  await assert.rejects(
    request("/updates", { token: "revoked-token", body: { items: [updateItem] } }),
    {
      message:
        "The paired PC revoked or removed this PC's access. Create a pairing link there and add it here.",
    },
  );
  assert.equal(calls.length, 3, "An unauthenticated client never reaches the app");
});

test("the app update route checks the permission first and passes the host's refusal on", async (t) => {
  const calls: string[] = [];
  let allowed = false;
  const request = await updatePeer(t, {
    checkAllowed: () => {
      if (!allowed)
        throw new RemoteUpdateRefused(403, "Desk has not allowed updates from this PC.");
    },
    startApp: async (client) => {
      calls.push(client);
      if (calls.length > 1)
        throw new RemoteUpdateRefused(409, "Updates are already running on Desk.");
    },
  });
  await assert.rejects(request("/updates/app", { body: {} }), {
    message: "Desk has not allowed updates from this PC.",
  });
  assert.deepEqual(calls, []);
  allowed = true;
  assert.deepEqual(await request("/updates/app", { body: {} }), { accepted: true });
  await assert.rejects(request("/updates/app", { body: {} }), {
    message: "Updates are already running on Desk.",
  });
  assert.deepEqual(calls, ["fixture-client", "fixture-client"]);
});

test("a client without permission is refused before its update request is read", async (t) => {
  let starts = 0;
  const request = await updatePeer(t, {
    checkAllowed: (client) => {
      assert.equal(client, "fixture-client");
      throw new RemoteUpdateRefused(403, "Desk has not allowed updates from this PC.");
    },
    start: async () => {
      starts++;
    },
  });
  // Not a valid update request: the refusal comes first, so the body is never parsed.
  await assert.rejects(request("/updates", { body: {} }), {
    message: "Desk has not allowed updates from this PC.",
  });
  assert.equal(starts, 0);
});

test("a malformed or oversized update request never reaches the app", async (t) => {
  let starts = 0;
  const request = await updatePeer(t, {
    start: async () => {
      starts++;
    },
  });
  const generic = {
    message: "The paired-PC request was rejected. Check the invitation and try again.",
  };
  await assert.rejects(
    request("/updates", { body: { items: [{ ...updateItem, installationId: "../x" }] } }),
    generic,
  );
  await assert.rejects(
    request("/updates", { body: { items: Array.from({ length: 1001 }, () => updateItem) } }),
    generic,
  );
  await assert.rejects(
    request("/updates", { body: { items: [updateItem], padding: "x".repeat(512 * 1024) } }),
    generic,
  );
  assert.equal(starts, 0);
  assert.deepEqual(await request("/updates", { body: { items: [updateItem] } }), {
    accepted: true,
  });
  assert.equal(starts, 1, "A well-formed request within the limit does reach the app");
});

test("a host's long or control-character error reaches the requester as plain text of at most 300 characters", async (t) => {
  const raw = `Desk has not allowed\u0007 updates ${"x".repeat(400)}`.slice(0, 400);
  assert.equal(raw.length, 400);
  const request = await updatePeer(t, {
    start: async () => {
      throw new RemoteUpdateRefused(403, raw);
    },
  });
  const error = await request("/updates", { body: { items: [updateItem] } }).then(
    () => assert.fail("The refusal must reject"),
    (reason: Error) => reason,
  );
  assert.equal(Array.from(error.message).length, 300);
  assert.match(error.message, /^Desk has not allowed updates x+…$/);
});

test("an older host's 404 reads as the notFound message", async (t) => {
  const certificate = await createPeerCertificate();
  // A host from before remote updates: authenticated, but the routes do not exist.
  const server = createHttpsServer({ key: certificate.key, cert: certificate.cert }, (_, res) => {
    res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"Not found"}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `https://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const notFound = "Update Versionstead on Desk to start updates from here.";
  for (const [path, body] of [
    ["/updates", { items: [updateItem] }],
    ["/updates", undefined],
    ["/updates/stop", {}],
    ["/updates/app", {}],
  ] as const)
    await assert.rejects(
      peerRequest(origin, certificate.fingerprint, path, {
        token: "fixture-token",
        body,
        notFound,
      }),
      { message: notFound },
    );
});

test("a stored certificate is a Node PEM pair or an earlier Windows PFX; anything else is refused", () => {
  const fingerprint = "c".repeat(64);
  assert.deepEqual(peerCertificate({ key: "k", cert: "c", fingerprint, extra: 1 }), {
    key: "k",
    cert: "c",
    fingerprint,
  });
  assert.deepEqual(peerCertificate({ pfx: "p", password: "w", fingerprint }), {
    pfx: "p",
    password: "w",
    fingerprint,
  });
  for (const value of [null, [], {}, { key: "k", cert: "c" }, { key: 1, cert: "c", fingerprint }])
    assert.throws(() => peerCertificate(value), /certificate of this PC is invalid/);
});

// The PowerShell that earlier Windows builds ran to create a host certificate.
function legacyWindowsCertificate() {
  const password = randomBytes(32).toString("base64url");
  const script = `$ErrorActionPreference = 'Stop'
$password = [Console]::In.ReadToEnd()
$rsa = [Security.Cryptography.RSACng]::new(2048)
$request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Versionstead paired device', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
$request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
$certificate = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5), [DateTimeOffset]::UtcNow.AddYears(1))
$pfx = [Convert]::ToBase64String($certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $password))
$der = [Convert]::ToBase64String($certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))
[Console]::Out.Write((@{pfx=$pfx; der=$der} | ConvertTo-Json -Compress))`;
  const output = JSON.parse(
    execFileSync(
      join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      {
        input: password,
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        stdio: ["pipe", "pipe", "ignore"],
      },
    ),
  );
  const der = Buffer.from(output.der, "base64");
  return {
    pfx: output.pfx,
    password,
    fingerprint: new X509Certificate(der).fingerprint256.replaceAll(":", "").toLowerCase(),
  };
}

test(
  "an existing Windows host keeps serving its PFX certificate and pin",
  { skip: process.platform !== "win32" },
  async (t) => {
    const certificate = legacyWindowsCertificate();
    assert.deepEqual(peerCertificate(certificate), certificate);
    const peer = await startPeerServer({
      address: "127.0.0.1",
      port: 0,
      certificate,
      snapshot: () => {
        throw new Error("unused");
      },
      pair: () => {
        throw new Error("unused");
      },
      authenticate: (token) => (token === "fixture-token" ? "fixture-client" : null),
      scan: () => {},
      revoke: () => {},
      rule: () => {},
      updates: noUpdates,
    });
    t.after(() => peer.close());
    assert.deepEqual(
      await peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, "/scan", {
        token: "fixture-token",
        body: {},
      }),
      { accepted: true },
    );
  },
);

test("environment endpoints require local authentication and validate fields", async (t) => {
  const { credentials } = await testCredentials(t);
  const { app, core } = await fixture(t, credentials);
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({
    monitoring: core,
    application: app,
    authToken: token,
    port: 0,
  });
  t.after(() => server.close());
  const call = (path, body, authenticated = true, method = "POST") =>
    fetch(server.origin + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(authenticated ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  assert.equal((await call("/api/application/ssh-hosts", undefined, false, "GET")).status, 401);
  assert.equal(
    (
      await call(
        "/api/application/computers/enabled",
        { id: randomUUID(), enabled: "yes" },
        true,
        "PATCH",
      )
    ).status,
    400,
  );
  assert.equal((await call("/api/application/invitation", { mutual: "yes" })).status, 400);
  for (const body of [{ kind: "bitbucket", name: "a/b" }, { kind: "github" }, { name: "a/b" }])
    assert.equal(
      (await call("/api/application/repositories/find", body)).status,
      400,
      JSON.stringify(body),
    );
  // Only a first and a second account exist; any other number is refused before anything is read.
  for (const slot of [1, 3, "2"]) {
    assert.equal(
      (await call("/api/application/repositories/find", { kind: "github", name: "a/b", slot }))
        .status,
      400,
    );
    assert.equal(
      (await call("/api/application/providers/connect", { kind: "github", token: "t", slot }))
        .status,
      400,
    );
  }
  assert.equal(
    (await call("/api/application/computers/scan", { id: randomUUID(), projectId: 5 })).status,
    400,
  );
  assert.equal(
    (await call("/api/application/computers", { invitation: "invalid", back: "yes" })).status,
    400,
  );
  assert.equal(
    (
      await call(
        "/api/application/computers/address",
        { id: randomUUID(), address: "" },
        true,
        "PATCH",
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await call("/api/application/computers", {
        invitation: "invalid",
        ssh: { host: "pc", port: "22" },
      })
    ).status,
    400,
  );
  const state = decodeApplicationSnapshot(
    await (await call("/api/application", undefined, true, "GET")).json(),
  );
  assert.equal(state.localOrigin, server.origin);
});
