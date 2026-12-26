import assert from "node:assert/strict";
import test from "node:test";
import { healthChecks, healthLines, windowSandboxCheck } from "@versionstead/contracts/health";

const now = Date.parse("2026-12-26T12:00:00.000Z");
const day = 86_400_000;
const evidence = (status: string) => ({ status }) as never;
const healthy = {
  app: {
    credentialStorageAvailable: true,
    credentialStorageIssue: null,
    sharing: {
      enabled: true,
      address: "192.168.1.10",
      port: 4319,
      fingerprint: "f",
      error: null,
      certificateExpiresAt: new Date(now + 200 * day).toISOString(),
      clients: [],
    },
    computers: [{ id: "a", label: "Work-laptop", enabled: true, error: null }],
    providers: [{ kind: "github", enabled: true, account: "octo-owner", error: null }],
    outbound: { configured: true, lastSentAt: null, error: null },
  } as never,
  monitoring: {
    inventory: {
      evidence: evidence("complete"),
      managers: [{ manager: "npm", status: "detected", nodeVersion: "24.1.0" }],
    },
    projects: [{ evidence: evidence("partial") }],
  } as never,
};
const states = (app: unknown, monitoring: unknown) =>
  Object.fromEntries(
    healthChecks(app as never, monitoring as never, now).map((check) => [check.id, check.state]),
  );

test("every check passes on a PC where everything works, and none names a PC, an account or an address", () => {
  const checks = healthChecks(healthy.app, healthy.monitoring, now);
  assert.deepEqual(
    checks.map((check) => [check.id, check.state]),
    [
      ["credentials", "ok"],
      ["network-access", "ok"],
      ["certificate", "ok"],
      ["connected-pcs", "ok"],
      ["accounts", "ok"],
      ["notifications", "ok"],
      ["tools", "ok"],
      ["scans", "ok"],
    ],
  );
  assert.doesNotMatch(healthLines(checks).join("\n"), /Work-laptop|octo-owner|192\.168|4319/);
});

test("the checks find what used to read as Database: ok", () => {
  // Loosely typed on purpose: each case changes one field of a record the checks only read.
  const app = healthy.app as any;
  const monitoring = healthy.monitoring as any;
  // A locked keyring, with the reason the monitor gives.
  const locked = healthChecks(
    { ...app, credentialStorageAvailable: false, credentialStorageIssue: "Unlock the keyring." },
    monitoring,
    now,
  )[0]!;
  assert.deepEqual(
    [locked.state, locked.detail.startsWith("Unlock the keyring.")],
    ["problem", true],
  );
  // Network access that is on but not listening; its certificate is then not judged.
  const { certificate: _notJudged, ...others } = states(app, monitoring);
  assert.deepEqual(
    states({ ...app, sharing: { ...app.sharing, error: "Port in use" } }, monitoring),
    { ...others, "network-access": "problem" },
  );
  // A certificate inside its last month, and one that has ended.
  for (const days of [20, -1]) {
    const ends = new Date(now + days * day).toISOString();
    const [check] = healthChecks(
      { ...app, sharing: { ...app.sharing, certificateExpiresAt: ends } },
      monitoring,
      now,
    ).filter((item) => item.id === "certificate");
    assert.equal(check!.state, "problem", String(days));
    assert.match(check!.detail, days < 0 ? /has expired/ : /expires in 20 days/);
  }
  // A connected PC that could not be read; one the owner switched off is not counted.
  const pcs = healthChecks(
    {
      ...app,
      computers: [
        ...app.computers,
        { id: "b", label: "Old", enabled: true, error: "Not reachable" },
        { id: "c", label: "Off", enabled: false, error: "Not reachable" },
      ],
    },
    monitoring,
    now,
  ).find((item) => item.id === "connected-pcs")!;
  assert.deepEqual([pcs.state, pcs.detail.startsWith("1 of 2 ")], ["problem", true]);
  assert.equal(
    states({ ...app, providers: [{ ...app.providers[0], error: "Token refused" }] }, monitoring)
      .accounts,
    "problem",
  );
  assert.equal(
    states({ ...app, outbound: { ...app.outbound, error: "Refused" } }, monitoring).notifications,
    "problem",
  );
  // npm without a Node.js to run it, and a package manager that could not be read.
  for (const manager of [
    { manager: "npm", status: "detected", nodeVersion: null },
    { manager: "bun", status: "unavailable" },
  ])
    assert.equal(
      states(app, { ...monitoring, inventory: { ...monitoring.inventory, managers: [manager] } })
        .tools,
      "problem",
      manager.manager,
    );
  const failed = healthChecks(
    app,
    {
      ...monitoring,
      projects: [{ evidence: evidence("failed") }, { evidence: evidence("not-scanned") }],
    },
    now,
  ).find((item) => item.id === "scans")!;
  assert.deepEqual([failed.state, failed.detail.startsWith("1 of 3 ")], ["problem", true]);
});

test("connections that were lost at start are the first problem listed, until the owner has read it", () => {
  const app = healthy.app as any;
  const [first] = healthChecks(
    { ...app, connectionsLostAt: "2026-12-20T08:00:00.000Z" },
    healthy.monitoring,
    now,
  );
  assert.deepEqual([first!.id, first!.state], ["connections", "problem"]);
  assert.match(first!.detail, /could not be read .* started without them/);
  for (const read of [null, undefined])
    assert.equal(
      states({ ...app, connectionsLostAt: read }, healthy.monitoring).connections,
      undefined,
    );
});

test("what is switched off or was never set up is not a problem, and is not judged", () => {
  const app = healthy.app as any;
  const off = states(
    {
      ...app,
      sharing: { ...app.sharing, enabled: false, certificateExpiresAt: null },
      computers: [],
      providers: [{ kind: "github", enabled: false, account: null, error: null }],
      outbound: { configured: false, lastSentAt: null, error: null },
    },
    // An older monitor records no Node.js version: unknown, so nothing is claimed about it.
    { ...(healthy.monitoring as object), inventory: { evidence: evidence("complete") } },
  );
  assert.deepEqual(off, {
    credentials: "ok",
    "network-access": "ok",
    "connected-pcs": "ok",
    accounts: "ok",
    scans: "ok",
  });
});

test("a desktop window without its sandbox is a problem that names the package that keeps it", () => {
  const off = windowSandboxCheck(false)!;
  assert.deepEqual([off.id, off.state, off.title], ["window", "problem", "Window sandbox"]);
  assert.match(off.detail, /^Off\. .*AppImage.*\.deb package keeps the sandbox/);
  assert.deepEqual(windowSandboxCheck(true), {
    id: "window",
    state: "ok",
    title: "Window sandbox",
    detail: "On.",
  });
  // A browser, an older desktop app, or an answer that is not a yes or no: nothing is claimed.
  for (const unknown of [undefined, null, "false", 0])
    assert.equal(windowSandboxCheck(unknown), null);
});
