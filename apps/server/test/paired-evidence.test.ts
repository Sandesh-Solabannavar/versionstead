import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Schema from "effect/Schema";
import { decodeRemoteEvidence } from "@versionstead/contracts/application";
import {
  ActiveScan,
  Finding,
  Installation,
  MonitoringSnapshot,
  ScanProgress,
  ScanStage,
} from "@versionstead/contracts/monitoring";
import { features, MonitoringCoordinator } from "../dist/monitoring.js";
import { gzipSync } from "node:zlib";
import {
  createPeerCertificate,
  evidenceDigest,
  peerBody,
  peerRequest,
  sharedEvidence,
  startPeerServer,
} from "../dist/adapters/paired-computers.js";

const v10 = "settings-repositories-connections-v10";
// What a build before Wave 4 knew: a finding's fields and kinds, and the steps of a scan.
const legacyKeys = [
  "advisoryUrl",
  "availableVersion",
  "description",
  "detectedAt",
  "id",
  "installedVersion",
  "kind",
  "lastSeenAt",
  "name",
  "packageName",
  "severity",
  "source",
  "subjectId",
  "subjectLabel",
];
const legacyKinds = ["update", "advisory", "coverage"];
const legacyStages = [
  "inventory",
  "pc-updates",
  "project-inputs",
  "advisories",
  "advisory-details",
  "native-versions",
  "versions",
  "saving",
];
// The strict decoder of such a build (it refuses a value it does not know), from the contract's own fields.
const beforeWave4 = Schema.decodeUnknownSync(
  Schema.Struct({
    ...MonitoringSnapshot.fields,
    features: Schema.optional(
      Schema.Literals(
        [1, 2, 3, 4, 5, 6, 7, 8, 9].map(
          (version) => `settings-repositories-connections-v${version}`,
        ),
      ),
    ),
    findings: Schema.Array(
      Schema.Struct({
        ...Object.fromEntries(legacyKeys.map((key) => [key, Finding.fields[key]])),
        kind: Schema.Literals(legacyKinds),
      }),
    ),
    scanProgress: Schema.optional(
      Schema.Struct({
        ...ScanProgress.fields,
        active: Schema.NullOr(
          Schema.Struct({ ...ActiveScan.fields, stage: Schema.Literals(legacyStages) }),
        ),
      }),
    ),
  }),
);
const wire = (evidence) => JSON.parse(JSON.stringify(evidence));

// A snapshot as this build serves it, with every Wave 4 addition present at once.
async function wave4Snapshot() {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-paired-evidence-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  let base;
  try {
    base = coordinator.snapshot();
  } finally {
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  const finding = (kind, extra = {}) => ({
    id: kind,
    kind,
    subjectId: base.device.id,
    subjectLabel: base.device.label,
    name: "tsx",
    packageName: "tsx",
    installedVersion: "4.0.0",
    availableVersion: "4.1.0",
    severity: "info",
    source: "npm global",
    description: "A fixture finding.",
    advisoryUrl: null,
    detectedAt: "2026-10-08T00:00:00.000Z",
    lastSeenAt: "2026-10-08T00:00:00.000Z",
    ...extra,
  });
  return {
    ...base,
    findings: [
      finding("update", {
        installScript: true,
        candidateDeprecated: null,
        publishedAt: "2026-10-08T06:00:00.000Z",
        license: "MIT",
        provenance: true,
      }),
      finding("advisory", { severity: "high", advisoryUrl: "https://osv.dev/GHSA-0000" }),
      finding("coverage", { packageName: null, severity: "unknown" }),
      finding("lifecycle", {
        name: "Node.js 20",
        packageName: null,
        installedVersion: "20.11.1",
        availableVersion: null,
        severity: "high",
        source: "endoflife.date",
        effectiveDate: "2026-04-30",
      }),
      finding("other"),
    ],
    resolvedFindings: [
      { ...finding("update", { id: "resolved" }), resolvedAt: "2026-10-09T00:00:00.000Z" },
    ],
    scanProgress: {
      active: {
        scanId: "scan",
        targetId: base.device.id,
        targetLabel: base.device.label,
        kind: "pc",
        stage: "release-facts",
        completed: 1,
        total: 2,
        startedAt: "2026-10-08T00:00:00.000Z",
        updatedAt: "2026-10-08T00:00:01.000Z",
      },
      queued: [{ targetId: "queued-project", targetLabel: "Queued project", kind: "project" }],
    },
  };
}

test("a client that declares no marker of v10 or later receives only what a build before Wave 4 can read", async () => {
  const snapshot = await wave4Snapshot();
  const notMarkers = [
    undefined,
    "",
    "settings-repositories-connections-v9",
    "not-a-marker",
    "Settings-Repositories-Connections-V10",
    "settings-repositories-connections-v010",
    "settings-repositories-connections-v10000",
    `x${v10}`,
    `${v10}x`,
    `${v10} `,
    `${v10}, ${v10}`,
  ];
  for (const declared of notMarkers) {
    const shared = sharedEvidence(snapshot, declared);
    assert.deepEqual(
      shared.findings.map((f) => f.kind),
      legacyKinds,
      String(declared),
    );
    for (const f of shared.findings)
      assert.deepEqual(Object.keys(f).sort(), legacyKeys, `${f.kind} for ${declared}`);
    assert.equal("features" in shared, false);
    assert.deepEqual(
      shared.scanProgress,
      { active: null, queued: snapshot.scanProgress.queued },
      "Older clients still receive live progress; only the release-facts step they cannot read is left out",
    );
    const serialized = JSON.stringify(shared);
    for (const text of [
      "lifecycle",
      "connections-v10",
      "release-facts",
      "effectiveDate",
      "installScript",
      "candidateDeprecated",
      "publishedAt",
      "license",
      "provenance",
    ])
      assert.ok(!serialized.includes(text), `${text} for ${declared}`);
  }
  // Every step and kind the contract has now, not a list kept here: a client older than Wave 4 reads
  // the ones it knew, and anything added since must reach it as nothing, or fail here until
  // sharedEvidence and this fixture decide.
  for (const stage of ScanStage.literals) {
    const scanProgress = {
      ...snapshot.scanProgress,
      active: { ...snapshot.scanProgress.active, stage },
    };
    const shared = sharedEvidence({ ...snapshot, scanProgress });
    const known = legacyStages.includes(stage);
    assert.deepEqual(
      shared.scanProgress,
      known ? scanProgress : { ...scanProgress, active: null },
      known
        ? `Older clients keep live scan progress in the ${stage} step`
        : `Older clients read no active step for ${stage}`,
    );
    assert.doesNotThrow(
      () => beforeWave4(wire(shared)),
      `${stage}: a build before Wave 4 reads it`,
    );
  }
  for (const kind of Finding.fields.kind.to.literals) {
    const fixture = snapshot.findings.find((f) => f.kind === kind);
    assert.ok(fixture, `The fixture needs a ${kind} finding`);
    const shared = sharedEvidence({ ...snapshot, findings: [fixture] });
    assert.deepEqual(
      shared.findings.map((f) => f.kind),
      legacyKinds.includes(kind) ? [kind] : [],
      kind,
    );
    assert.doesNotThrow(() => beforeWave4(wire(shared)), `${kind}: a build before Wave 4 reads it`);
  }
  const { scanProgress: _unreported, ...withoutProgress } = snapshot;
  assert.equal(sharedEvidence(withoutProgress).scanProgress, undefined);
});

test("a client that declares v10 or later receives everything except the marker", async () => {
  const snapshot = await wave4Snapshot();
  for (const declared of [
    v10,
    features,
    "settings-repositories-connections-v11",
    "settings-repositories-connections-v9999",
  ]) {
    const shared = sharedEvidence(snapshot, declared);
    assert.deepEqual(shared.findings, snapshot.findings, declared);
    assert.deepEqual(shared.scanProgress, snapshot.scanProgress, declared);
    assert.equal(
      "features" in shared,
      false,
      "The marker is never shared, so a newer host cannot send a value that this client rejects",
    );
    assert.equal(
      "resolvedFindings" in shared,
      false,
      "The resolved history stays on this PC; no receiving PC reads it",
    );
  }
});

test("a build before Wave 4 refuses the full evidence and decodes the reduced evidence", async () => {
  const snapshot = await wave4Snapshot();
  // Either Wave 4 addition alone is enough for that build to refuse the evidence.
  const lifecycleKind = { ...snapshot, scanProgress: { active: null, queued: [] } };
  const releaseFactsStep = { ...snapshot, findings: snapshot.findings.slice(0, 3) };
  assert.throws(
    () => beforeWave4(wire(sharedEvidence(lifecycleKind, v10))),
    /\["findings"\]\[3\]\["kind"\]/,
  );
  assert.throws(
    () => beforeWave4(wire(sharedEvidence(releaseFactsStep, v10))),
    /\["active"\]\["stage"\]/,
  );
  const decoded = beforeWave4(wire(sharedEvidence(snapshot)));
  assert.deepEqual(
    decoded.findings.map((f) => f.kind),
    legacyKinds,
  );
  assert.equal(decoded.scanProgress.active, null);
  assert.deepEqual(decoded.scanProgress.queued, snapshot.scanProgress.queued);
});

test("the evidence endpoint reads the client's declared marker; an undeclared client gets the older shape", async (t) => {
  const snapshot = await wave4Snapshot();
  const certificate = await createPeerCertificate();
  const peer = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate,
    snapshot: () => snapshot,
    pair: () => {
      throw new Error("unused");
    },
    authenticate: (token) => (token === "fixture-token" ? "fixture-client" : null),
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
  t.after(() => peer.close());
  const evidence = async (marker) =>
    (
      (await peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, "/evidence", {
        token: "fixture-token",
        nonce: "n".repeat(43),
        ...(marker ? { features: marker } : {}),
      })) as { snapshot: any }
    ).snapshot;
  for (const declared of [undefined, "not-a-marker", `${v10}x`, "x".repeat(5000)]) {
    const older = await evidence(declared);
    assert.deepEqual(
      older.findings.map((f) => f.kind),
      legacyKinds,
      String(declared).slice(0, 40),
    );
    assert.deepEqual(
      older.scanProgress,
      { active: null, queued: snapshot.scanProgress.queued },
      "Through the endpoint an older client still receives live progress",
    );
    assert.doesNotThrow(() => beforeWave4(older));
  }
  const current = await evidence(features);
  assert.deepEqual(
    current.findings.map((f) => f.kind),
    ["update", "advisory", "coverage", "lifecycle", "other"],
  );
  assert.equal(current.findings[0].publishedAt, "2026-10-08T06:00:00.000Z");
  assert.equal(current.scanProgress.active.stage, "release-facts");
  assert.equal("features" in current, false);

  // The header's name on the wire, spelled out and sent without peerRequest: renaming the constant
  // that the client and the host share must fail here, not only change both sides at once.
  const raw = (headers: Record<string, string>) =>
    new Promise<Array<{ kind: string }>>((resolve, reject) => {
      const request = httpsRequest(
        {
          host: "127.0.0.1",
          port: peer.port,
          path: "/evidence",
          agent: false,
          rejectUnauthorized: false,
          headers: {
            Authorization: "Bearer fixture-token",
            "X-Versionstead-Nonce": "n".repeat(43),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () =>
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")).snapshot.findings),
          );
        },
      );
      request.on("error", reject);
      request.end();
    });
  assert.deepEqual(
    (await raw({ "X-Versionstead-Features": features })).map((f) => f.kind),
    ["update", "advisory", "coverage", "lifecycle", "other"],
  );
  assert.deepEqual(
    (await raw({})).map((f) => f.kind),
    legacyKinds,
  );
});

test("evidence with a vendor row decodes, and an older build keeps the row without the field", async () => {
  const snapshot = await wave4Snapshot();
  const row = {
    id: "vendor-row",
    rootId: "vendor-root",
    name: "Claude Code",
    version: "2.0.0",
    vendor: "claude",
    source: "Claude installer",
    scope: "user",
    channel: "Stable",
    availableVersion: "2.1.0",
    updateStatus: "available",
    updateCheckedAt: null,
  } as const;
  const shared = wire({
    nonce: "n",
    snapshot: sharedEvidence({
      ...snapshot,
      inventory: { ...snapshot.inventory, installations: [row] },
    }),
  });
  assert.deepEqual(decodeRemoteEvidence(shared).snapshot.inventory.installations, [row]);
  const { vendor: _vendor, ...fields } = Installation.fields;
  const older = Schema.decodeUnknownSync(Schema.Array(Schema.Struct(fields)));
  const { vendor: _dropped, ...rest } = row;
  assert.deepEqual(older(shared.snapshot.inventory.installations), [rest]);
});

test("a client older than v11 gets a Yarn project and a pnpm global tool in the form it can read", async () => {
  assert.equal(features, "settings-repositories-connections-v11");
  const base = await wave4Snapshot();
  const evidence = {
    status: "not-scanned",
    lastAttempt: null,
    lastSuccess: null,
    coverage: [],
    errors: [],
  };
  const snapshot = {
    ...base,
    projects: [
      {
        id: "project",
        name: "site",
        path: "/home/owner/site",
        mode: "maintained",
        packageManager: "yarn",
        manifestPath: "/home/owner/site/package.json",
        lockfilePath: "/home/owner/site/yarn.lock",
        evidence,
        dependencies: [],
        createdAt: "2026-10-08T00:00:00.000Z",
      },
    ],
    inventory: {
      ...base.inventory,
      installations: [
        {
          id: "tool",
          name: "tool",
          version: "1.0.0",
          source: "pnpm global",
          scope: "user",
          channel: "Stable",
          availableVersion: null,
          updateStatus: "unknown",
          manager: "pnpm",
        },
      ],
    },
  };
  const seen = (declared?: string) => {
    const shared = sharedEvidence(snapshot, declared);
    return [shared.projects[0].packageManager, shared.inventory.installations[0].manager];
  };
  assert.deepEqual(seen(features), ["yarn", "pnpm"]);
  assert.deepEqual(seen("settings-repositories-connections-v12"), ["yarn", "pnpm"]);
  // A build that knows neither value refuses the whole snapshot over one of them.
  assert.deepEqual(seen(v10), ["unknown", undefined]);
  assert.deepEqual(seen(), ["unknown", undefined]);
  assert.equal(sharedEvidence(snapshot, v10).projects[0].lockfilePath, "yarn.lock");
});

test("MonitoringSnapshot accepts future versioned feature markers and rejects arbitrary strings", async () => {
  const snapshot = await wave4Snapshot();
  const decode = Schema.decodeUnknownSync(MonitoringSnapshot);
  assert.equal(
    decode({ ...snapshot, features: "settings-repositories-connections-v11" }).features,
    "settings-repositories-connections-v11",
  );
  assert.throws(() => decode({ ...snapshot, features: "not-a-valid-marker" }));
});

/** A real listener serving `snapshot`, and a reader's evidence request to it. */
async function evidenceHost(t, snapshot) {
  const certificate = await createPeerCertificate();
  const peer = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate,
    snapshot: () => snapshot,
    pair: () => {
      throw new Error("unused");
    },
    authenticate: (token) => (token === "fixture-token" ? "fixture-client" : null),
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
  t.after(() => peer.close());
  return {
    port: peer.port,
    read: () =>
      peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, "/evidence", {
        token: "fixture-token",
        nonce: "n".repeat(43),
        features,
      }) as Promise<{ snapshot: MonitoringSnapshot }>,
  };
}
const mebibyte = 1024 * 1024;
const withDescription = async (description: string) => {
  const snapshot = await wave4Snapshot();
  return { ...snapshot, findings: [{ ...snapshot.findings[0], description }] };
};

test("evidence over 16 MiB as JSON arrives compressed, and a reader that does not ask for that still gets plain JSON", async (t) => {
  // Evidence is repetitive, like the same fields of many packages: far over the limit, small on the wire.
  const host = await evidenceHost(t, await withDescription("package ".repeat(3 * mebibyte)));
  const evidence = await host.read();
  assert.equal(evidence.snapshot.findings[0].description.length, 24 * mebibyte);

  // A build from before this sends no Accept-Encoding and must keep reading what it always got.
  const plain = await new Promise<{ encoding: unknown; bytes: number }>((resolve, reject) => {
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: host.port,
        path: "/evidence",
        agent: false,
        rejectUnauthorized: false,
        headers: { Authorization: "Bearer fixture-token", "X-Versionstead-Nonce": "n".repeat(43) },
      },
      (response) => {
        let bytes = 0;
        response.on("data", (chunk) => (bytes += chunk.length));
        response.on("end", () =>
          resolve({ encoding: response.headers["content-encoding"], bytes }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });
  assert.equal(plain.encoding, undefined);
  assert.ok(plain.bytes > 24 * mebibyte);
});

test("evidence too large even compressed is refused by the size it declares, with what to do about it", async (t) => {
  // Random text does not compress: 32 MiB of it is still about 24 MiB on the wire.
  const host = await evidenceHost(
    t,
    await withDescription(randomBytes(24 * mebibyte).toString("base64")),
  );
  await assert.rejects(host.read(), (error: Error) => {
    assert.match(error.message, /too large to read here: 2\d MiB, and at most 16 MiB/);
    assert.match(error.message, /Monitor fewer projects on that PC\./);
    return true;
  });
});

test("a host from before compression that sends over 16 MiB is refused with advice to update it", async (t) => {
  const certificate = await createPeerCertificate();
  const server = createServer(
    { key: certificate.key, cert: certificate.cert },
    (_request, response) => {
      // No length and no encoding, as the listener answered before it compressed.
      response.writeHead(200);
      const chunk = Buffer.alloc(mebibyte, "a");
      let sent = 0;
      const more = () => {
        while (sent++ < 18) if (!response.write(chunk)) return void response.once("drain", more);
        response.end();
      };
      response.on("error", () => {});
      more();
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  await assert.rejects(
    peerRequest(`https://127.0.0.1:${port}`, certificate.fingerprint, "/evidence", {
      token: "fixture-token",
      nonce: "n".repeat(43),
    }),
    /too large to read here: more than 16 MiB\. Update Versionstead on that PC, which then sends it compressed, or monitor fewer projects there\./,
  );
});

test("a compressed answer is refused when it unpacks to more than the limit", async () => {
  const packed = gzipSync(Buffer.alloc(mebibyte, "a"));
  assert.equal(await peerBody(packed, "gzip", 2 * mebibyte), "a".repeat(mebibyte));
  await assert.rejects(peerBody(packed, "gzip", mebibyte / 2), /too large to read here/);
  // Anything not marked as compressed is read as it is.
  assert.equal(await peerBody(Buffer.from("{}"), undefined), "{}");
});

test("the listener answers a reader that holds the current evidence with 'unchanged', and anyone else in full", async (t) => {
  let snapshot = await wave4Snapshot();
  const certificate = await createPeerCertificate();
  const peer = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate,
    snapshot: () => snapshot,
    pair: () => {
      throw new Error("unused");
    },
    authenticate: (token) => (token === "fixture-token" ? "fixture-client" : null),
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
  t.after(() => peer.close());
  const nonce = "n".repeat(43);
  const read = (have?: string) =>
    peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, "/evidence", {
      token: "fixture-token",
      nonce,
      features,
      ...(have === undefined ? {} : { have }),
    });
  // What a reader holds after the wire: parsed, validated, and digested as the application does.
  const held = evidenceDigest(decodeRemoteEvidence(await read()).snapshot);
  assert.deepEqual(await read(held), { nonce, unchanged: true });
  assert.ok("snapshot" in ((await read("0".repeat(64))) as object), "Another digest gets it all");

  snapshot = { ...snapshot, settings: { ...snapshot.settings, pcIntervalMinutes: 17 } };
  const changed = decodeRemoteEvidence(await read(held));
  assert.equal(changed.snapshot.settings.pcIntervalMinutes, 17);
});

test("the listener caches unchanged paired-PC evidence by evidenceKey without re-reading the snapshot", async (t) => {
  let snapshot = await wave4Snapshot();
  let key = "rev-1:idle";
  let snapshotReads = 0;
  const certificate = await createPeerCertificate();
  const peer = await startPeerServer({
    address: "127.0.0.1",
    port: 0,
    certificate,
    snapshot: () => {
      snapshotReads++;
      return snapshot;
    },
    evidenceKey: () => key,
    pair: () => {
      throw new Error("unused");
    },
    authenticate: (token) => (token === "fixture-token" ? "fixture-client" : null),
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
  t.after(() => peer.close());
  const read = (nonce: string, have?: string) =>
    peerRequest(`https://127.0.0.1:${peer.port}`, certificate.fingerprint, "/evidence", {
      token: "fixture-token",
      nonce,
      features,
      ...(have === undefined ? {} : { have }),
    });
  const firstNonce = "a".repeat(43);
  const initial = decodeRemoteEvidence(await read(firstNonce));
  assert.equal(snapshotReads, 1);
  const held = evidenceDigest(initial.snapshot);

  const secondNonce = "b".repeat(43);
  assert.deepEqual(await read(secondNonce, held), { nonce: secondNonce, unchanged: true });
  assert.equal(snapshotReads, 1, "Unchanged poll uses cached digest without calling snapshot()");

  // Live progress or revision changes invalidate the cache key.
  snapshot = { ...snapshot, settings: { ...snapshot.settings, pcIntervalMinutes: 42 } };
  key = "rev-2:idle";
  const thirdNonce = "c".repeat(43);
  const updated = decodeRemoteEvidence(await read(thirdNonce, held));
  assert.equal(snapshotReads, 2);
  assert.equal(updated.snapshot.settings.pcIntervalMinutes, 42);
});
