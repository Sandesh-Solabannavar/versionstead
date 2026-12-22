import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError, ServiceUnavailable } from "../dist/adapters/background-host.js";
import {
  USAGE,
  doctorCommand,
  pairCommand,
  parseCommand,
  statusCommand,
  uninstallEverything,
} from "../dist/cli.js";
import { createCoordinatorLogger } from "../dist/logger.js";
import { acquireCoordinatorLock, writeRuntime } from "../dist/runtime.js";
import { MonitoringStorage } from "../dist/storage.js";

const token = "T".repeat(43);

test("parseCommand knows every command and rejects bad input", () => {
  for (const kind of ["install", "uninstall", "pair", "mcp", "access", "help"])
    assert.deepEqual(parseCommand([kind]), { kind });
  assert.deepEqual(parseCommand(["status"]), { kind: "status", json: false });
  assert.deepEqual(parseCommand(["status", "--json"]), { kind: "status", json: true });
  assert.deepEqual(parseCommand(["doctor"]), { kind: "doctor", compact: false, json: false });
  assert.deepEqual(parseCommand(["doctor", "--compact", "--json"]), {
    kind: "doctor",
    compact: true,
    json: true,
  });
  assert.deepEqual(parseCommand(["service", "start"]), {
    kind: "service",
    action: "start",
    linger: false,
  });
  assert.deepEqual(parseCommand(["service", "install", "--linger", "--data-dir", "/d"]), {
    kind: "service",
    action: "install",
    linger: true,
    dataDir: "/d",
  });
  for (const bad of [
    [],
    ["bogus"],
    ["pair", "x"],
    ["status", "--nope"],
    ["doctor", "--nope"],
    ["service"],
    ["service", "nope"],
    ["service", "start", "--x"],
    ["service", "start", "--data-dir"],
  ])
    assert.equal(parseCommand(bad).kind, "usage", bad.join(" "));
  assert.match(USAGE, /service <install\|start\|stop\|restart\|status\|uninstall>/);
  assert.match(USAGE, /doctor \[--compact\] \[--json\]/);
});

test("parseCommand reads the hidden installer actions and USAGE does not mention them", () => {
  assert.deepEqual(parseCommand(["__installer", "before", "C:\\t\\s.json"]), {
    kind: "installer",
    action: "before",
    stateFile: "C:\\t\\s.json",
  });
  assert.deepEqual(parseCommand(["__installer", "after", "C:\\t\\s.json"]), {
    kind: "installer",
    action: "after",
    stateFile: "C:\\t\\s.json",
  });
  assert.deepEqual(parseCommand(["__installer", "uninstall"]), {
    kind: "installer",
    action: "uninstall",
  });
  for (const bad of [
    ["__installer"],
    ["__installer", "after"],
    ["__installer", "before", "a", "b"],
    ["__installer", "uninstall", "a"],
    ["__installer", "nope", "a"],
  ])
    assert.equal(parseCommand(bad).kind, "usage", bad.join(" "));
  assert.doesNotMatch(USAGE, /__installer/);
});

/** @param {Response | null} reply */
async function harness(reply) {
  const dir = await mkdtemp(join(tmpdir(), "vs-cli-"));
  const lines = [];
  const calls = [];
  const context = {
    dataDir: dir,
    out: (l) => void lines.push(l),
    err: (l) => void lines.push(l),
    service: async (sink) => {
      (sink ?? ((l) => void lines.push(l)))("Unit file: installed");
    },
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return reply;
    },
  };
  return { dir, lines, calls, context };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const runtime: import("../dist/runtime.js").CoordinatorRuntime = {
  origin: "http://127.0.0.1:4318",
  pid: 1,
  mode: "background",
  host: "session",
  token,
};

test("pair prints the link, authenticated, and no token", async () => {
  const h = await harness(
    json({
      invitation: "https://pc:1/#pair=abc",
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    }),
  );
  try {
    await writeRuntime(h.dir, runtime);
    assert.equal(await pairCommand(h.context), 0);
    assert.match(h.lines[0], /^Pairing link, valid until \d\d:\d\d \(5 minutes\):$/);
    assert.equal(h.lines[1], "https://pc:1/#pair=abc");
    assert.equal(h.lines[2], "Paste it into Add environment → Remote link on the other PC.");
    assert.equal(h.calls[0].url, "http://127.0.0.1:4318/api/application/invitation");
    assert.equal(h.calls[0].init.headers.Authorization, `Bearer ${token}`);
    assert.doesNotMatch(h.lines.join("\n"), new RegExp(token));
  } finally {
    await rm(h.dir, { recursive: true });
  }
});

test("pair and status say so when no coordinator runs", async () => {
  const h = await harness(json({}));
  try {
    const line = "Versionstead is not running. Open the app or run versionstead service start.";
    assert.equal(await pairCommand(h.context), 1);
    assert.deepEqual(h.lines, [line]);
    h.lines.length = 0;
    assert.equal(await statusCommand(h.context), 1);
    assert.deepEqual(h.lines, [line, "Unit file: installed"]);
    await writeRuntime(h.dir, runtime);
    h.lines.length = 0;
    h.context.fetch = async () => {
      throw new Error("refused");
    };
    assert.equal(await pairCommand(h.context), 1);
    assert.deepEqual(h.lines, [line]);
  } finally {
    await rm(h.dir, { recursive: true });
  }
});

test("pair with sharing off gives the server message and the next step", async () => {
  const h = await harness(json({ error: "Enable HTTPS sharing on this PC first." }, 400));
  try {
    await writeRuntime(h.dir, runtime);
    assert.equal(await pairCommand(h.context), 1);
    assert.deepEqual(h.lines, [
      "Enable HTTPS sharing on this PC first.",
      "Turn on Network access in Settings › Connections first.",
    ]);
  } finally {
    await rm(h.dir, { recursive: true });
  }
});

test("pair and status give a generic line for an unreadable answer", async () => {
  const h = await harness(json({ surprise: token }));
  try {
    await writeRuntime(h.dir, runtime);
    assert.equal(await pairCommand(h.context), 1);
    assert.equal(await statusCommand(h.context), 1);
    assert.doesNotMatch(h.lines.join("\n"), new RegExp(token));
    assert.doesNotMatch(h.lines.join("\n"), /surprise/);
  } finally {
    await rm(h.dir, { recursive: true });
  }
});

const tool = { available: true, version: null };
const applicationBody = {
  preferences: {
    gitEnabled: true,
    automaticRepositoryScans: true,
    automaticAppUpdateChecks: true,
  },
  providers: [],
  tools: { git: tool, github: tool, gitlab: tool, tailscale: tool },
  networkAddresses: [],
  credentialStorageAvailable: true,
  sharing: {
    enabled: true,
    address: "192.168.1.5",
    port: 4319,
    fingerprint: "f",
    error: null,
    clients: [
      {
        id: "1",
        label: "a",
        deviceId: "d1",
        createdAt: "t",
        canUpdate: true,
      },
      { id: "2", label: "b", deviceId: "d2", createdAt: "t" },
    ],
  },
  computers: [],
  update: {
    status: "idle",
    currentVersion: "1",
    latestVersion: null,
    releaseUrl: null,
    notes: null,
    checkedAt: null,
    error: null,
  },
};

test("status summarizes sharing, clients and PCs without the token", async () => {
  const h = await harness(null);
  try {
    await writeRuntime(h.dir, runtime);
    h.context.fetch = async () => json(applicationBody);
    assert.equal(await statusCommand(h.context), 0);
    assert.deepEqual(h.lines, [
      "Network access: on at 192.168.1.5:4319",
      "Paired clients: 2 (1 may start updates)",
      "PCs this one reads: 0",
      "Unit file: installed",
    ]);
    assert.doesNotMatch(h.lines.join("\n"), new RegExp(token));
  } finally {
    await rm(h.dir, { recursive: true });
  }
});

test("status reports a service it cannot read as a line, without failing", async () => {
  const h = await harness(null);
  try {
    await writeRuntime(h.dir, runtime);
    h.context.fetch = async () => json(applicationBody);
    for (const [failure, line] of [
      [
        new ServiceUnavailable("systemctl is not installed; this system does not run systemd."),
        "Background service: systemctl is not installed; this system does not run systemd.",
      ],
      [new Error("EACCES /home/owner/x"), "Background service: its state could not be read."],
    ]) {
      h.lines.length = 0;
      h.context.service = async () => {
        throw failure;
      };
      assert.equal(await statusCommand(h.context), 0);
      assert.equal(h.lines.at(-1), line);
    }
  } finally {
    await rm(h.dir, { recursive: true });
  }
});

test("uninstall removes the launcher even when the service step fails", async () => {
  for (const [failure, code, lines] of [
    [null, 0, []],
    [
      new HostError("Task Scheduler could not remove the sign-in task."),
      1,
      ["Task Scheduler could not remove the sign-in task."],
    ],
    // No service manager to ask (WSL, containers): nothing was installed there, so nothing failed.
    [
      new ServiceUnavailable("systemctl is not installed; this system does not run systemd."),
      0,
      [
        "No background service was removed: systemctl is not installed; this system does not run systemd.",
      ],
    ],
  ]) {
    const seen = [];
    const err = [];
    const result = await uninstallEverything({
      service: async () => {
        if (failure) throw failure;
      },
      launcher: async () => void seen.push("launcher"),
      err: (l) => void err.push(l),
    });
    assert.equal(result, code);
    assert.deepEqual(seen, ["launcher"]);
    assert.deepEqual(err, lines);
  }
});

test("doctor inspects database and log state, compacts offline, and handles broken state safely", async (t) => {
  const h = await harness(null);
  t.after(() => rm(h.dir, { recursive: true, force: true }));

  // Missing data directory: doctor must not create it or leave a lock file behind.
  const missingDir = join(h.dir, "does-not-exist");
  h.lines.length = 0;
  assert.equal(await doctorCommand({ ...h.context, dataDir: missingDir }, { json: true }), 0);
  assert.equal(existsSync(missingDir), false);
  const missingReport = JSON.parse(h.lines.join("\n"));
  assert.equal(missingReport.dataDirExists, false);
  assert.equal(missingReport.lockStatus, "absent");

  const storage = new MonitoringStorage(h.dir);
  storage.writeApplication({ ok: true });
  storage.close();
  createCoordinatorLogger(h.dir).info("coordinator.started", { pid: 1 });

  h.lines.length = 0;
  assert.equal(await doctorCommand(h.context, { json: true }), 0);
  const report = JSON.parse(h.lines.join("\n"));
  assert.equal(report.running, false);
  assert.equal(report.lockStatus, "free");
  assert.equal(report.lockHeld, false);
  assert.equal(report.database.exists, true);
  assert.equal(report.database.integrityOk, true);
  assert.equal(report.database.schemaVersion, 2);
  assert.equal(report.logFile.exists, true);
  assert.ok(report.logFile.sizeBytes > 0);

  h.lines.length = 0;
  assert.equal(await doctorCommand(h.context, { compact: true, json: true }), 0);
  assert.equal(JSON.parse(h.lines.join("\n")).compacted, true);

  // Refuses offline compaction when the coordinator lock is held.
  const release = acquireCoordinatorLock(h.dir);
  try {
    h.lines.length = 0;
    assert.equal(await doctorCommand(h.context, { compact: true }), 1);
    assert.match(h.lines.join("\n"), /Stop Versionstead before running doctor --compact/);
  } finally {
    release();
  }

  // Corrupt lock file reports lockStatus="unusable" and exits 1 (never "lock held" / exit 0).
  await writeFile(join(h.dir, "coordinator-lock.sqlite"), "not a sqlite database");
  h.lines.length = 0;
  assert.equal(await doctorCommand(h.context, { json: true }), 1);
  const badLock = JSON.parse(h.lines.join("\n"));
  assert.equal(badLock.lockStatus, "unusable");
  assert.match(badLock.lockError, /could not be locked/);

  // Damaged database with --compact returns structured JSON and exits 1 instead of throwing.
  await rm(join(h.dir, "coordinator-lock.sqlite"), { force: true });
  await writeFile(join(h.dir, "monitoring.sqlite"), "corrupt bytes");
  h.lines.length = 0;
  assert.equal(await doctorCommand(h.context, { compact: true, json: true }), 1);
  const damagedReport = JSON.parse(h.lines.join("\n"));
  assert.equal(damagedReport.database.readable, true);
  assert.equal(damagedReport.database.integrityOk, false);
  assert.equal(damagedReport.compacted, false);
  assert.match(damagedReport.error, /damaged/);

  // Unopenable database path (e.g., directory instead of file) returns structured JSON and reports open failure, not corruption.
  await rm(join(h.dir, "monitoring.sqlite"), { force: true });
  await mkdir(join(h.dir, "monitoring.sqlite"));
  h.lines.length = 0;
  assert.equal(await doctorCommand(h.context, { json: true }), 1);
  const unreadableReport = JSON.parse(h.lines.join("\n"));
  assert.equal(unreadableReport.database.exists, true);
  assert.equal(unreadableReport.database.readable, false);
  assert.equal(unreadableReport.database.integrityOk, false);
  h.lines.length = 0;
  assert.equal(await doctorCommand(h.context, { compact: true, json: true }), 1);
  const unreadableCompact = JSON.parse(h.lines.join("\n"));
  assert.match(unreadableCompact.error, /could not be opened/);
  assert.doesNotMatch(unreadableCompact.error, /restore it from a backup/i);
});

test("status --json reports distinct stopped/unreadable/running states, errors, and service lines", async (t) => {
  const h = await harness(null);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  assert.equal(await statusCommand(h.context, { json: true }), 1);
  const stopped = JSON.parse(h.lines.join("\n"));
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.running, false);
  assert.match(stopped.error, /not running/);
  assert.deepEqual(stopped.service, { lines: ["Unit file: installed"], error: null });

  const broken = await harness(json({ error: "boom" }, 500));
  t.after(() => rm(broken.dir, { recursive: true, force: true }));
  await writeRuntime(broken.dir, runtime);
  assert.equal(await statusCommand(broken.context, { json: true }), 1);
  const unreadable = JSON.parse(broken.lines.join("\n"));
  assert.equal(unreadable.state, "unreadable");
  assert.equal(unreadable.running, false);
  assert.match(unreadable.error, /does not understand/);
});
