// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError, ServiceUnavailable } from "../dist/adapters/background-host.js";
import {
  USAGE,
  pairCommand,
  parseCommand,
  statusCommand,
  uninstallEverything,
} from "../dist/cli.js";
import { writeRuntime } from "../dist/runtime.js";

const token = "T".repeat(43);

test("parseCommand knows every command and rejects bad input", () => {
  for (const kind of ["install", "uninstall", "pair", "status", "access", "help"])
    assert.deepEqual(parseCommand([kind]), { kind });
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
    ["service"],
    ["service", "nope"],
    ["service", "start", "--x"],
    ["service", "start", "--data-dir"],
  ])
    assert.equal(parseCommand(bad).kind, "usage", bad.join(" "));
  assert.match(USAGE, /service <install\|start\|stop\|restart\|status\|uninstall>/);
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
    service: async () => void lines.push("Unit file: installed"),
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return reply;
    },
  };
  return { dir, lines, calls, context };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
/** @type {import("../dist/runtime.js").CoordinatorRuntime} */
const runtime = {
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
