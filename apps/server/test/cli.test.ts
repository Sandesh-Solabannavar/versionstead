import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { HostError, ServiceUnavailable } from "../dist/adapters/background-host.js";
import {
  USAGE,
  backupCommand,
  doctorCommand,
  forgetCredentialsCommand,
  exportCommand,
  findingsCommand,
  openCommand,
  pairCommand,
  parseCommand,
  restoreCommand,
  scanCommand,
  statusCommand,
  uninstallEverything,
} from "../dist/cli.js";
import { parsePairingInvitation } from "@versionstead/contracts/application";
import { ApplicationService } from "../dist/application.js";
import { createCoordinatorLogger } from "../dist/logger.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { startServer } from "../dist/server.js";
import { acquireCoordinatorLock, writeRuntime } from "../dist/runtime.js";
import { MonitoringStorage } from "../dist/storage.js";
import { fakeKeyring } from "./credentials.ts";

const token = "T".repeat(43);

test("parseCommand knows every command and rejects bad input", () => {
  for (const kind of ["install", "uninstall", "pair", "mcp", "access", "help"])
    assert.deepEqual(parseCommand([kind]), { kind });
  assert.deepEqual(parseCommand(["uninstall", "--credentials"]), {
    kind: "uninstall",
    credentials: true,
  });
  assert.equal(parseCommand(["uninstall", "--everything"]).kind, "usage");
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
  assert.deepEqual(parseCommand(["findings"]), { kind: "findings", json: false, wait: false });
  assert.deepEqual(parseCommand(["findings", "this-pc", "--kind", "advisory", "--json"]), {
    kind: "findings",
    target: "this-pc",
    only: "advisory",
    json: true,
    wait: false,
  });
  assert.deepEqual(parseCommand(["backup", "b.sqlite"]), { kind: "backup", file: "b.sqlite" });
  assert.deepEqual(parseCommand(["restore", "/b.sqlite"]), { kind: "restore", file: "/b.sqlite" });
  for (const bad of [["backup"], ["restore"], ["backup", "a", "b"], ["restore", "--force"]])
    assert.equal(parseCommand(bad).kind, "usage");
  assert.deepEqual(parseCommand(["open"]), { kind: "open" });
  assert.deepEqual(parseCommand(["open", "versionstead://open/pc"]), {
    kind: "open",
    target: "versionstead://open/pc",
  });
  assert.equal(parseCommand(["open", "a", "b"]).kind, "usage");
  assert.equal(parseCommand(["open", "--now"]).kind, "usage");
  assert.deepEqual(parseCommand(["export"]), { kind: "export", format: "markdown" });
  assert.deepEqual(
    parseCommand(["export", "this-pc", "--format", "csv", "--output", "report.csv"]),
    { kind: "export", target: "this-pc", format: "csv", output: "report.csv" },
  );
  for (const words of [
    ["export", "--format", "pdf"],
    ["export", "--format"],
    ["export", "--output"],
    ["export", "a", "b"],
    ["export", "--json"],
  ])
    assert.equal(parseCommand(words).kind, "usage", words.join(" "));
  assert.deepEqual(parseCommand(["scan"]), { kind: "scan", json: false, wait: false });
  assert.deepEqual(parseCommand(["scan", "/p", "--wait", "--kind", "update"]), {
    kind: "scan",
    target: "/p",
    only: "update",
    json: false,
    wait: true,
  });
  for (const bad of [
    [],
    ["bogus"],
    ["findings", "--wait"],
    ["findings", "a", "b"],
    ["findings", "--kind"],
    ["findings", "--kind", "nope"],
    ["scan", "--json"],
    ["scan", "--kind", "advisory"],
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
    service: async (sink, report) => {
      (sink ?? ((l) => void lines.push(l)))("Unit file: installed");
      report?.({
        installed: true,
        manager: "active",
        enabled: "enabled",
        lingering: false,
        coordinator: "none",
      });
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

test("pair prints the link the window shows, authenticated, and no token", async () => {
  // What the coordinator sends is a code; the link the other PC is told to paste is made from it.
  const code = Buffer.from(
    JSON.stringify({
      version: 1,
      origin: "https://192.168.1.10:4319",
      fingerprint: "a".repeat(64),
      deviceId: "11111111-1111-4111-8111-111111111111",
      label: "Desk",
      code: "c".repeat(43),
    }),
  ).toString("base64url");
  const h = await harness(
    json({ invitation: code, expiresAt: new Date(Date.now() + 300000).toISOString() }),
  );
  try {
    await writeRuntime(h.dir, runtime);
    assert.equal(await pairCommand(h.context), 0);
    assert.match(h.lines[0], /^Pairing link, valid until \d\d:\d\d \(5 minutes\):$/);
    assert.equal(h.lines[1], `https://192.168.1.10:4319/#pair=${code}`);
    assert.equal(h.lines[2], "Paste it into Add environment → Remote link on the other PC.");
    assert.equal(h.calls[0].url, "http://127.0.0.1:4318/api/application/invitation");
    assert.equal(h.calls[0].init.headers.Authorization, `Bearer ${token}`);
    assert.doesNotMatch(h.lines.join("\n"), new RegExp(token));
  } finally {
    await rm(h.dir, { recursive: true });
  }
});

test("pair prints nothing it cannot turn into a link", async () => {
  const h = await harness(
    json({
      invitation: "not-an-invitation",
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    }),
  );
  try {
    await writeRuntime(h.dir, runtime);
    assert.equal(await pairCommand(h.context), 1);
    assert.doesNotMatch(h.lines.join("\n"), /not-an-invitation/);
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

test("doctor on a running Versionstead says what else is wrong, and says so when it could not look", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vs-doctor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // What a real coordinator answers, with a keyring that is locked.
  const core = new MonitoringCoordinator({ dataDir: dir, lookup: false });
  const service = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    fakeKeyring().options,
  );
  const application = {
    ...service.snapshot(),
    credentialStorageAvailable: false,
    credentialStorageIssue: "Unlock the keyring.",
  };
  const monitoring = core.snapshot();
  await service.close();
  await core.close();
  let answers = true;
  const out: string[] = [];
  const err: string[] = [];
  const context = {
    dataDir: dir,
    out: (line: string) => void out.push(line),
    err: (line: string) => void err.push(line),
    service: async () => {},
    fetch: async (url: string | URL | Request) =>
      !answers
        ? json({ error: "boom" }, 500)
        : String(url).endsWith("/api/application")
          ? json(application)
          : json(monitoring),
  };
  const run = async (options = {}) => {
    out.length = err.length = 0;
    return doctorCommand(context, options);
  };

  // Stopped: the files are checked, and the rest is said to be unchecked rather than left out.
  assert.equal(await run(), 0);
  assert.match(out.join("\n"), /^Other checks: not made\. They read a running Versionstead/m);
  assert.equal(await run({ json: true }), 0);
  assert.equal(JSON.parse(out.join("\n")).checks, null);

  await writeRuntime(dir, runtime);
  const release = acquireCoordinatorLock(dir);
  try {
    // The exit code still answers for the files alone, so a script that reads it is not surprised.
    assert.equal(await run(), 0);
    assert.match(err.join("\n"), /^Saved sign-ins: problem\. Unlock the keyring\./);
    assert.match(out.join("\n"), /^Network access: Off: no other PC can read this one\.$/m);
    assert.match(out.join("\n"), /^Last scans: /m);
    assert.equal(await run({ json: true }), 0);
    const { checks } = JSON.parse(out.join("\n"));
    assert.deepEqual(
      checks
        .filter((check: { state: string }) => check.state === "problem")
        .map((check: { id: string }) => check.id),
      ["credentials"],
    );
    // A running Versionstead that cannot be read is not a pass.
    answers = false;
    assert.equal(await run(), 0);
    assert.match(err.join("\n"), /^Other checks: the running Versionstead could not be read\.$/m);
    assert.doesNotMatch(out.join("\n"), /Saved sign-ins|Network access/);
    assert.equal(await run({ json: true }), 0);
    assert.equal(JSON.parse(out.join("\n")).checks, null);
  } finally {
    release();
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
  assert.equal(
    damagedReport.error,
    "The monitoring database is damaged and cannot be compacted. To fix it, run versionstead restore FILE with a backup made by versionstead backup, or move the database aside to start fresh.",
  );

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
  // The service state as values a script can read, beside the sentences a person reads.
  assert.deepEqual(stopped.service, {
    lines: ["Unit file: installed"],
    error: null,
    installed: true,
    manager: "active",
    enabled: "enabled",
    lingering: false,
    coordinator: "none",
  });

  const broken = await harness(json({ error: "boom" }, 500));
  t.after(() => rm(broken.dir, { recursive: true, force: true }));
  await writeRuntime(broken.dir, runtime);
  assert.equal(await statusCommand(broken.context, { json: true }), 1);
  const unreadable = JSON.parse(broken.lines.join("\n"));
  assert.equal(unreadable.state, "unreadable");
  assert.equal(unreadable.running, false);
  assert.match(unreadable.error, /does not understand/);
});

test("findings and scan --wait print what is open and exit 0 only when nothing is and every check finished", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-cli-findings-"));
  const dataDir = join(root, "state");
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });
  await writeFile(
    join(projectRoot, "package.json"),
    JSON.stringify({ dependencies: { example: "^1.0.0" } }),
  );
  await writeFile(
    join(projectRoot, "pnpm-lock.yaml"),
    `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      example: {specifier: ^1.0.0, version: 1.0.0}
packages:
  example@1.0.0: {resolution: {integrity: sha512-example}}
snapshots:
  example@1.0.0: {}
`,
  );
  const found = { advisory: true, errors: [] as string[] };
  const coordinator = new MonitoringCoordinator({
    dataDir,
    sourceFetch: () => Promise.reject(new Error("offline")),
    dependencyLookup: async (dependencies) => ({
      dependencies: dependencies.map((d) => ({
        ...d,
        versionStatus: "checked",
        advisoryStatus: "checked",
      })),
      advisories: new Map(
        found.advisory
          ? dependencies.map((d) => [
              d.id,
              [
                {
                  id: "GHSA-fixture",
                  // A registry's text must not reach the terminal with its escape sequences.
                  summary: "Fixture \u001b[31madvisory",
                  severity: "high",
                  fixed: "1.0.1",
                  url: "https://osv.dev/vulnerability/GHSA-fixture",
                },
              ],
            ])
          : [],
      ),
      coverage: [],
      errors: found.errors,
    }),
  });
  coordinator.changeSettings({ paused: true, useDepsDev: false });
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  let stopped: Promise<void> | undefined;
  t.after(async () => {
    await (stopped ??= server.close());
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeRuntime(dataDir, { ...runtime, origin: server.origin });
  const project = await coordinator.addProject({ path: projectRoot, mode: "maintained" });
  const run = async (
    command: typeof findingsCommand | typeof scanCommand,
    options: Parameters<typeof scanCommand>[1],
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await command(
      { dataDir, out: (l) => void out.push(l), err: (l) => void err.push(l) },
      options,
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  // Nothing was scanned yet: no finding is listed, and that is not a clean result.
  const unscanned = await run(findingsCommand, {});
  assert.equal(unscanned.code, 3);
  assert.match(unscanned.out, /not scanned yet/);

  // The project is named by its folder, as a Git hook would.
  const first = await run(scanCommand, { target: projectRoot, wait: true });
  assert.equal(first.code, 1);
  assert.match(
    first.out,
    /high +advisory +example 1\.0\.0, fixed in 1\.0\.1: Fixture advisory https:\/\/osv\.dev\/vulnerability\/GHSA-fixture/,
  );
  assert.ok(!first.out.includes("\u001b"));
  assert.doesNotMatch(first.out + first.err, new RegExp(token));
  // A folder reached through a link is the same project: macOS's temporary folder is one.
  if (process.platform !== "win32") {
    await symlink(projectRoot, join(root, "link"));
    assert.equal((await run(findingsCommand, { target: join(root, "link") })).code, 1);
  }

  assert.equal((await run(findingsCommand, { target: project.id, only: "update" })).code, 0);
  // Every target: the open advisory decides, though This PC was never scanned.
  assert.equal((await run(findingsCommand, {})).code, 1);
  const asJson = await run(findingsCommand, { target: project.id, json: true });
  assert.equal(asJson.code, 1);
  const parsed = JSON.parse(asJson.out);
  assert.equal(parsed.exit, 1);
  assert.deepEqual(
    parsed.targets.map((item) => [
      item.target,
      item.path,
      item.evidence.status,
      item.findings.map((f) => f.packageName),
    ]),
    [[project.id, project.path, "complete", ["example"]]],
  );

  // Each target and finding carries the address that opens the app at it.
  assert.equal(parsed.targets[0].address, `versionstead://open/project/${project.id}`);
  assert.equal(
    parsed.targets[0].findings[0].address,
    `versionstead://open/finding/${encodeURIComponent(parsed.targets[0].findings[0].id)}`,
  );
  const opened: string[] = [];
  const open = async (
    target?: string,
    launch: ((address: string) => void) | null = (a) => void opened.push(a),
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await openCommand(
      {
        dataDir,
        out: (l) => void out.push(l),
        err: (l) => void err.push(l),
        ...(launch && { launch }),
      },
      target === undefined ? {} : { target },
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  assert.equal((await open()).code, 0);
  assert.equal((await open("this-pc")).code, 0);
  // A project is named by its folder or its id, as for findings.
  assert.equal((await open(projectRoot)).code, 0);
  const address = parsed.targets[0].findings[0].address;
  assert.deepEqual(await open(address), { code: 0, out: `Opening ${address}`, err: "" });
  assert.deepEqual(opened, [
    "versionstead://open/",
    "versionstead://open/pc",
    `versionstead://open/project/${project.id}`,
    address,
  ]);
  // An address that names no page, a target nobody monitors, and a command with no app beside it.
  for (const target of [
    "versionstead://open/settings/connections",
    "versionstead://app/",
    "nope",
  ]) {
    const refused = await open(target);
    assert.equal(refused.code, 1, target);
    assert.ok(refused.err.length > 0);
  }
  const alone = await open("this-pc", null);
  assert.equal(alone.code, 1);
  assert.match(alone.err, /versionstead:\/\/open\/pc/);
  assert.equal(opened.length, 4, "Nothing was started for a refused request");

  // The files the window saves, from a terminal: printed, or written to a new file.
  const exported = async (options: Parameters<typeof exportCommand>[1]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await exportCommand(
      { dataDir, out: (l) => void out.push(l), err: (l) => void err.push(l) },
      options,
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const printed = await exported({ target: projectRoot, format: "markdown" });
  assert.equal(printed.code, 0);
  assert.match(printed.out, /^# /);
  assert.match(printed.out, /example/);
  assert.match(printed.out, /GHSA-fixture/);
  assert.ok(!printed.out.includes(projectRoot), "An export never carries a local folder path");
  assert.ok(!printed.out.includes("\u001b"));
  const sheet = await exported({ format: "csv" });
  assert.equal(sheet.code, 0);
  // The mark a spreadsheet needs at the start of a file is a stray character in a terminal.
  assert.ok(!sheet.out.startsWith("\ufeff"));
  assert.match(sheet.out, /example/);
  const report = join(root, "report.json");
  const written = await exported({ target: project.id, format: "json", output: report });
  assert.equal(written.code, 0);
  assert.equal(written.out, `Export written to ${report}`);
  assert.equal(
    JSON.parse(await readFile(report, "utf8")).targets[0].findings[0].packageName,
    "example",
  );
  const again = await exported({ format: "json", output: report });
  assert.equal(again.code, 1);
  assert.match(again.err, /already exists/);
  const nowhere = await exported({ format: "csv", output: join(root, "missing", "x.csv") });
  assert.equal(nowhere.code, 1);
  assert.match(nowhere.err, /could not be written/);
  const stranger = await exported({ target: "nope", format: "markdown" });
  assert.equal(stranger.code, 1);
  assert.match(stranger.err, /Unknown target/);

  // What the owner hid is counted, not listed, and does not fail the command.
  const advisory = coordinator.snapshot().findings.find((f) => f.kind === "advisory");
  coordinator.addFindingRule({ findingId: advisory.id, mode: "ignore", reason: "Not reachable" });
  const hidden = await run(findingsCommand, { target: project.id });
  assert.equal(hidden.code, 0);
  assert.match(hidden.out, /No open findings/);
  assert.match(hidden.out, /1 hidden by you/);

  // No advisory, but a lookup failed: not a clean result, and the reason is printed.
  Object.assign(found, { advisory: false, errors: ["Some advisory lookups failed."] });
  const partial = await run(scanCommand, { target: project.id, wait: true });
  assert.equal(partial.code, 3);
  assert.match(partial.out, /partial/);
  assert.match(partial.out, /Some advisory lookups failed\./);

  found.errors = [];
  const clean = await run(scanCommand, { target: project.id, wait: true, only: "advisory" });
  assert.equal(clean.code, 0);
  assert.match(clean.out, /No open findings/);

  // A project whose own settings name a private registry: none of its packages can be checked
  // against public sources, and nothing checked is not a clean result.
  await writeFile(join(projectRoot, ".npmrc"), "registry=https://npm.example.test/\n");
  const unchecked = await run(scanCommand, { target: project.id, wait: true });
  assert.equal(unchecked.code, 3);
  assert.match(
    unchecked.out,
    /1 package is outside public checks \(Git or a private registry\), so nothing here was checked/,
  );
  const uncheckedJson = await run(findingsCommand, { target: project.id, json: true });
  assert.equal(JSON.parse(uncheckedJson.out).targets[0].outsidePublicChecks, 1);
  // The scan itself records it as an incomplete check, so the window and the tools show it too, and
  // neither the target's line nor its history row reads as a clean result.
  const [gap] = JSON.parse(uncheckedJson.out).targets[0].findings;
  assert.equal(gap.kind, "coverage");
  assert.match(gap.description, /^None of this project's packages could be checked/);
  assert.match(
    unchecked.out,
    /complete, last attempt \S+, but none of its packages could be checked/,
  );
  assert.equal(coordinator.snapshot().history[0].findings?.nothingChecked, true);
  await rm(join(projectRoot, ".npmrc"));
  // Checked again from the public registry, the gap is gone.
  const rechecked = await run(scanCommand, { target: project.id, wait: true });
  assert.equal(rechecked.code, 0);
  assert.doesNotMatch(rechecked.out, /could be checked/);
  assert.equal(coordinator.snapshot().history[0].findings?.nothingChecked, undefined);

  const queued = await run(scanCommand, { target: project.id });
  assert.equal(queued.code, 0);
  assert.match(queued.out, /Scan requested/);

  const unknown = await run(findingsCommand, { target: "nope" });
  assert.equal(unknown.code, 3);
  assert.match(unknown.err, /Unknown target/);

  await (stopped = server.close());
  const offline = await run(findingsCommand, { json: true });
  assert.equal(offline.code, 3);
  assert.match(JSON.parse(offline.out).error, /not running/);
  const unreachable = await exported({ format: "markdown" });
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.err, /not running/);
});

test("backup copies the data while monitoring runs, and restore replaces it only when stopped and readable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "versionstead-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lines: string[] = [];
  const context = (dataDir: string) => ({
    dataDir,
    out: (line: string) => void lines.push(line),
    err: (line: string) => void lines.push(line),
  });
  const said = () => lines.splice(0).join("\n");
  const file = join(root, "copy.sqlite");

  // Nothing to copy yet.
  const old = join(root, "old-pc");
  assert.equal(await backupCommand(context(old), { file }), 1);
  assert.match(said(), /no monitoring data/i);
  assert.equal(existsSync(file), false);

  // The other PC: a name this PC does not have, and a setting to recognize.
  const seed = new MonitoringCoordinator({ dataDir: old, lookup: false });
  seed.changeSettings({ paused: true, pcIntervalMinutes: 720 });
  const identity = seed.device.id;
  await seed.close();
  const storage = new MonitoringStorage(old);
  const stored = storage.read()!;
  storage.write({
    ...stored,
    snapshot: {
      ...stored.snapshot,
      device: { ...stored.snapshot.device, label: "OLD-PC\u001b[31m" },
    },
  });
  storage.close();

  // A backup is taken while the coordinator has the database open and holds the lock.
  const running = new MonitoringCoordinator({ dataDir: old, lookup: false });
  const held = acquireCoordinatorLock(old);
  assert.equal(await backupCommand(context(old), { file }), 0);
  assert.match(said(), /Backup written/);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  // An existing file is never overwritten.
  assert.equal(await backupCommand(context(old), { file }), 1);
  assert.match(said(), /already exists/);
  // Restoring needs Versionstead stopped.
  assert.equal(await restoreCommand(context(old), { file }), 1);
  assert.match(said(), /Stop Versionstead/);
  held();
  await running.close();

  // This PC already has data of its own.
  const here = join(root, "new-pc");
  const own = new MonitoringCoordinator({ dataDir: here, lookup: false });
  const ownIdentity = own.device.id;
  await own.close();

  // A file that is not a backup changes nothing.
  const junk = join(root, "junk.sqlite");
  await writeFile(junk, "not a database");
  assert.equal(await restoreCommand(context(here), { file: junk }), 1);
  assert.match(said(), /not a readable Versionstead backup/);
  assert.equal(await restoreCommand(context(here), { file: join(root, "absent.sqlite") }), 1);
  assert.match(said(), /No backup file/);
  const untouched = new MonitoringCoordinator({ dataDir: here, lookup: false });
  assert.equal(untouched.device.id, ownIdentity);
  await untouched.close();
  assert.deepEqual(
    readdirSync(here).filter((name) => name.includes("restore")),
    [],
  );

  assert.equal(await restoreCommand(context(here), { file }), 0);
  const report = said();
  // The other PC's name is printed without its control characters, and reconnecting is said plainly.
  assert.match(report, /OLD-PC/);
  assert.ok(!report.includes("\u001b"));
  assert.match(report, /reconnect/i);
  const restored = new MonitoringCoordinator({ dataDir: here, lookup: false });
  assert.equal(restored.device.id, identity);
  assert.equal(restored.device.label, hostname());
  assert.equal(restored.snapshot().settings.paused, true);
  assert.equal(restored.snapshot().settings.pcIntervalMinutes, 720);
  await restored.close();
  // What was here before is kept beside it, and is still a database of this PC's old identity.
  const kept = readdirSync(here).filter((name) =>
    /^monitoring\.before-restore-.*\.sqlite$/.test(name),
  );
  assert.equal(kept.length, 1);
  assert.match(report, new RegExp(kept[0]!.replaceAll(".", "\\.")));
  const aside = join(root, "aside");
  await mkdir(aside);
  assert.equal(await restoreCommand(context(aside), { file: join(here, kept[0]!) }), 0);
  said();
  const before = new MonitoringCoordinator({ dataDir: aside, lookup: false });
  assert.equal(before.device.id, ownIdentity);
  await before.close();
  assert.deepEqual(
    readdirSync(here).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("the restore a damaged database's message names puts a backup in its place", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-restore-damaged-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const lines: string[] = [];
  const context = {
    dataDir,
    out: (l: string) => void lines.push(l),
    err: (l: string) => void lines.push(l),
  };
  const seed = new MonitoringCoordinator({ dataDir, lookup: false });
  seed.changeSettings({ pcIntervalMinutes: 720 });
  await seed.close();
  const file = join(dataDir, "copy.sqlite");
  assert.equal(await backupCommand(context, { file }), 0);

  await writeFile(join(dataDir, "monitoring.sqlite"), "corrupt bytes");
  assert.throws(
    () => new MonitoringCoordinator({ dataDir, lookup: false }),
    /versionstead restore FILE with a backup made by versionstead backup/,
  );
  assert.equal(await restoreCommand(context, { file }), 0, lines.join("\n"));
  const restored = new MonitoringCoordinator({ dataDir, lookup: false });
  assert.equal(restored.snapshot().settings.pcIntervalMinutes, 720);
  await restored.close();
});

test("a restore never brings back a paired client or Network access that this PC no longer has", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "versionstead-restore-access-"));
  const quiet = (dataDir: string) => ({ dataDir, out: () => {}, err: () => {} });
  const keyring = fakeKeyring().options;
  const open = async (dataDir: string, credentials = keyring) => {
    const core = new MonitoringCoordinator({ dataDir, lookup: false });
    core.changeSettings({ paused: true });
    const service = await ApplicationService.create(
      core,
      undefined,
      undefined,
      undefined,
      credentials,
    );
    return {
      core,
      service,
      close: async () => {
        await service.close();
        await core.close();
      },
    };
  };
  const hostDir = join(root, "host");
  let host = await open(hostDir);
  const reader = await open(join(root, "reader"), fakeKeyring().options);
  let moved: Awaited<ReturnType<typeof open>> | undefined;
  // Everything is closed before the folder goes: Windows cannot delete an open database.
  t.after(async () => {
    await reader.close();
    await host.close();
    await moved?.close();
    await rm(root, { recursive: true, force: true });
  });
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = listener.address() as import("node:net").AddressInfo;
  await new Promise((resolve) => listener.close(resolve));
  await host.service.changeSharing(true, "127.0.0.1", port);
  const link = parsePairingInvitation(host.service.createInvitation().invitation).url;
  const computer = (await reader.service.pairComputer(link)).computers[0]!;
  const reads = async () => {
    await reader.service.refreshComputer(computer.id).catch(() => {});
    return reader.service.snapshot().computers[0]!.error;
  };
  assert.equal(await reads(), null);

  // The backup still lists the client; then the owner ends its access.
  const file = join(root, "with-client.sqlite");
  assert.equal(await backupCommand(quiet(hostDir), { file }), 0);
  const paired = host.service.snapshot().sharing.clients[0]!;
  host.service.changeClientUpdates(paired.id, true);
  const allowed = join(root, "allowed.sqlite");
  assert.equal(await backupCommand(quiet(hostDir), { file: allowed }), 0);
  host.service.changeClientUpdates(paired.id, false);

  // A client still paired stays paired through a restore, with the permissions it has now.
  await host.close();
  assert.equal(await restoreCommand(quiet(hostDir), { file: allowed }), 0);
  host = await open(hostDir);
  assert.equal(host.service.snapshot().sharing.clients[0]?.id, paired.id);
  assert.notEqual(host.service.snapshot().sharing.clients[0]?.canUpdate, true);
  assert.equal(await reads(), null);

  host.service.revokeClient(paired.id);
  assert.notEqual(await reads(), null);
  await host.close();
  assert.equal(await restoreCommand(quiet(hostDir), { file }), 0);
  host = await open(hostDir);
  assert.deepEqual(host.service.snapshot().sharing.clients, []);
  assert.notEqual(await reads(), null, "The revoked client is still refused");

  // Network access the owner turned off stays off.
  await host.service.changeSharing(false, "127.0.0.1", port);
  await host.close();
  assert.equal(await restoreCommand(quiet(hostDir), { file }), 0);
  host = await open(hostDir);
  assert.equal(host.service.snapshot().sharing.enabled, false);

  // On a PC with no data of its own there is nobody paired and nothing listening.
  const fresh = await mkdtemp(join(root, "fresh-"));
  assert.equal(await restoreCommand(quiet(fresh), { file }), 0);
  moved = await open(fresh, fakeKeyring().options);
  assert.equal(moved.service.snapshot().sharing.enabled, false);
  assert.deepEqual(moved.service.snapshot().sharing.clients, []);
});

test("uninstall --credentials removes this data folder's saved credentials from the keychain, and only while Versionstead is stopped", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "versionstead-forget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "state");
  const keyring = fakeKeyring();
  const lines: string[] = [];
  const context = {
    dataDir,
    out: (line: string) => void lines.push(line),
    err: (line: string) => void lines.push(line),
    credentials: keyring.options,
  };
  const saved = () => {
    const storage = new MonitoringStorage(dataDir);
    try {
      return (storage.readApplication() as { secrets: { key: string }[] }).secrets;
    } finally {
      storage.close();
    }
  };
  // Nothing was ever saved here: nothing to remove, and no database is made to find that out.
  assert.equal(await forgetCredentialsCommand(context), 0);
  assert.equal(existsSync(dataDir), false);

  const core = new MonitoringCoordinator({ dataDir, lookup: false });
  core.changeSettings({ paused: true });
  const service = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    keyring.options,
  );
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = listener.address() as import("node:net").AddressInfo;
  await new Promise((resolve) => listener.close(resolve));
  // Network access keeps this PC's certificate and private key as a credential.
  await service.changeSharing(true, "127.0.0.1", port);
  assert.equal(keyring.items.size, 1);
  const release = acquireCoordinatorLock(dataDir);
  lines.length = 0;
  assert.equal(await forgetCredentialsCommand(context), 1);
  assert.match(lines.join("\n"), /Stop Versionstead/);
  assert.equal(keyring.items.size, 1, "A running Versionstead keeps what it is using");
  release();
  await service.close();
  await core.close();

  // A locked keyring removes nothing, and the record keeps the reference for the next try.
  keyring.lock();
  lines.length = 0;
  assert.equal(await forgetCredentialsCommand(context), 1);
  assert.match(lines.join("\n"), /1 saved credential could not be removed/);
  assert.equal(saved().length, 1);
  keyring.unlock();
  lines.length = 0;
  assert.equal(await forgetCredentialsCommand(context), 0);
  assert.match(lines.join("\n"), /^Removed 1 saved credential/);
  assert.equal(keyring.items.size, 0);
  assert.deepEqual(saved(), []);
  assert.doesNotMatch(lines.join("\n"), /keychain:v1|BEGIN/);
  // The evidence and settings are untouched, and the app starts without the credentials.
  const again = new MonitoringCoordinator({ dataDir, lookup: false });
  assert.equal(again.snapshot().settings.paused, true);
  await again.close();
});
