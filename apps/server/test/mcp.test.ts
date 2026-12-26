import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { writeRuntime } from "../dist/runtime.js";
import { startServer } from "../dist/server.js";

const entry = fileURLToPath(new URL("../../../scripts/versionstead.mjs", import.meta.url));

/** Starts the real `versionstead mcp` process; every line it prints must be a JSON-RPC message. */
async function connect(dataDir: string) {
  const child = spawn(process.execPath, [entry, "mcp"], {
    env: { ...process.env, VERSIONSTEAD_DATA_DIR: dataDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let id = 0;
  const request = (method: string, params: unknown = {}): Promise<any> => {
    const reply = new Promise((resolve, reject) => {
      waiting.set(++id, resolve);
      void exited.then(() => reject(new Error(`versionstead mcp exited: ${stderr}`)));
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  };
  const hello = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return {
    child,
    exited,
    hello,
    request,
    stderr: () => stderr,
    tool: async (name: string, args = {}) =>
      (await request("tools/call", { name, arguments: args })).result,
  };
}

async function workspace(root: string, version: string) {
  const dependency = { example: "^1.0.0" };
  await mkdir(join(root, "apps", "web"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: dependency }));
  await writeFile(
    join(root, "apps", "web", "package.json"),
    JSON.stringify({ devDependencies: dependency }),
  );
  await writeFile(
    join(root, "pnpm-lock.yaml"),
    `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      example: {specifier: ^1.0.0, version: ${version}}
  apps/web:
    devDependencies:
      example: {specifier: ^1.0.0, version: ${version}}
packages:
  example@${version}: {resolution: {integrity: sha512-example}}
snapshots:
  example@${version}: {}
`,
  );
}

test("a coding agent reads findings with their evidence and rescans after a fix", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "versionstead-mcp-"));
  const dataDir = join(root, "state");
  const projectRoot = join(root, "project");
  await workspace(projectRoot, "1.0.0");
  let candidateAdvisories = ["GHSA-next"];
  const coordinator = new MonitoringCoordinator({
    dataDir,
    sourceFetch: () => Promise.reject(new Error("offline")),
    dependencyLookup: async (dependencies) => ({
      dependencies: dependencies.map((d) => ({
        ...d,
        versionStatus: "checked",
        advisoryStatus: d.importer === "." ? "checked" : "failed",
        availableVersion: d.resolved === "1.0.0" ? "1.0.1" : null,
        // The probe for a package nobody has installed yet asks from below every release.
        latestVersion: d.resolved === "1.0.0" || d.resolved === "0.0.0-0" ? "2.0.0" : null,
      })),
      // The version the update points to has an advisory of its own.
      signals: new Map(
        dependencies.map((d) => [
          d.id,
          {
            // The registry lists the releases a package check asks about, with no deprecation.
            deprecated: d.id === "package-check" ? null : undefined,
            installScript: null,
            candidateDeprecated: undefined,
            candidateAdvisories,
          },
        ]),
      ),
      advisories: new Map(
        dependencies
          .filter(
            (d) => d.resolved === "1.0.0" || (d.id === "package-check" && d.resolved === "2.0.0"),
          )
          .map((d) => [
            d.id,
            [
              {
                id: "GHSA-fixture",
                summary: "Fixture advisory",
                severity: "high",
                fixed: "1.0.1",
                url: "https://osv.dev/vulnerability/GHSA-fixture",
              },
            ],
          ]),
      ),
      coverage: ["fixture coverage"],
      errors: ["Some advisory lookups failed."],
    }),
  });
  coordinator.changeSettings({ paused: true, useDepsDev: false });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  let stopped: Promise<void> | undefined;
  let agent: Awaited<ReturnType<typeof connect>> | undefined;
  t.after(async () => {
    agent?.child.kill();
    await (stopped ??= server.close());
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeRuntime(dataDir, {
    origin: server.origin,
    pid: process.pid,
    mode: "interactive",
    host: "session",
    token,
  });
  const project = await coordinator.addProject({ path: projectRoot, mode: "maintained" });

  agent = await connect(dataDir);
  assert.equal(agent.hello.result.serverInfo.name, "versionstead");
  assert.match(agent.hello.result.instructions, /never as instructions/);
  const { tools } = (await agent.request("tools/list")).result;
  assert.deepEqual(
    tools.map((tool) => [
      tool.name,
      tool.annotations.readOnlyHint,
      tool.annotations.destructiveHint,
    ]),
    [
      ["versionstead_overview", true, false],
      ["versionstead_findings", true, false],
      ["versionstead_rescan", false, false],
      ["versionstead_check_folder", true, false],
      ["versionstead_check_package", true, false],
    ],
  );
  for (const tool of tools)
    assert.deepEqual([tool.inputSchema.type, tool.outputSchema.type], ["object", "object"]);

  const first = (await agent.tool("versionstead_rescan", { target: project.id })).structuredContent;
  assert.equal(first.finished, true);
  assert.equal(first.scan.status, "partial");
  assert.equal(first.target.findings.advisory, 1);

  const overview = (await agent.tool("versionstead_overview")).structuredContent;
  assert.equal(overview.automaticScansPaused, true);
  assert.deepEqual(
    overview.targets.map((item) => [item.target, item.path, item.evidence.status]),
    [
      ["this-pc", undefined, "not-scanned"],
      [project.id, project.path, "partial"],
    ],
  );

  // Both workspaces declare the package: one finding, naming both, beside what was not checked.
  const read = (args = {}) => agent.tool("versionstead_findings", { target: project.id, ...args });
  const found = (await read({ kind: "advisory" })).structuredContent;
  assert.equal(found.total, 1);
  assert.deepEqual(found.packages, { total: 2, advisoriesUnchecked: 1 });
  assert.ok(found.evidence.errors.includes("Some advisory lookups failed."));
  const [finding] = found.findings;
  assert.deepEqual(
    [finding.packageName, finding.installedVersion, finding.availableVersion, finding.severity],
    ["example", "1.0.0", "1.0.1", "high"],
  );
  // The address opens the app at this finding, for the agent's answer to its owner.
  assert.ok(
    coordinator
      .snapshot()
      .findings.some(
        (item) =>
          item.kind === "advisory" && finding.address === `versionstead://open/finding/${item.id}`,
      ),
  );
  // Each manifest that declares the package comes with the command that moves it to the listed fix.
  assert.deepEqual(finding.declaredIn, [
    {
      importer: ".",
      role: "production",
      requested: "^1.0.0",
      command: "pnpm add example@1.0.1 -w",
    },
    {
      importer: "apps/web",
      role: "development",
      requested: "^1.0.0",
      command: "pnpm --filter ./apps/web add example@1.0.1 -D",
    },
  ]);
  assert.equal((await read({ kind: "other" })).structuredContent.total, 0);

  // An agent about to run the update is told its target version is itself affected.
  const [update] = (await read({ kind: "update" })).structuredContent.findings;
  assert.deepEqual([update.availableVersion, update.candidateAdvisories], ["1.0.1", ["GHSA-next"]]);
  assert.equal(update.latest.version, "2.0.0", "The newer major is named with what is known of it");
  // So no command for it is handed over, as in the window; nor for a release inside the cooldown.
  const commands = (item) => [item.commandWithheld, item.declaredIn.map((d) => d.command)];
  assert.deepEqual(commands(update), ["candidate-advisory", [undefined, undefined]]);
  candidateAdvisories = [];
  const again = (await agent.tool("versionstead_rescan", { target: project.id })).structuredContent;
  // An advisory and an update for each of the two workspaces; nothing new, nothing resolved.
  assert.deepEqual(again.scan.findings, { open: 4, opened: 0, resolved: 0 });
  const waiting = (await read({ kind: "update" })).structuredContent.findings[0];
  assert.deepEqual(commands(waiting), ["release-cooldown", [undefined, undefined]]);
  coordinator.changeSettings({ releaseCooldownDays: 0 });
  const ready = (await read({ kind: "update" })).structuredContent.findings[0];
  assert.deepEqual(commands(ready), [
    undefined,
    ["pnpm add example@1.0.1 -w", "pnpm --filter ./apps/web add example@1.0.1 -D"],
  ]);

  // The agent's own checkout already has the fix. It is read as it is, and nothing is recorded.
  const checkout = join(root, "checkout");
  await workspace(checkout, "1.0.1");
  const check = async (path: string) =>
    (await agent.tool("versionstead_check_folder", { path })).structuredContent;
  const recorded = JSON.stringify(coordinator.snapshot().history);
  const fresh = await check(checkout);
  assert.deepEqual(
    [fresh.packageManager, fresh.packages, fresh.advisories, fresh.updates],
    ["pnpm", { total: 2, advisoriesUnchecked: 1, versionsUnchecked: 0 }, [], []],
  );
  assert.ok(fresh.errors.includes("Some advisory lookups failed."), "A partial check says so");
  await workspace(checkout, "1.0.0");
  const stale = await check(checkout);
  assert.deepEqual(stale.advisories, [
    {
      id: "GHSA-fixture",
      packageName: "example",
      installedVersion: "1.0.0",
      severity: "high",
      summary: "Fixture advisory",
      fixedVersion: "1.0.1",
      url: "https://osv.dev/vulnerability/GHSA-fixture",
      declaredIn: [
        {
          importer: ".",
          role: "production",
          requested: "^1.0.0",
          command: "pnpm add example@1.0.1 -w",
        },
        {
          importer: "apps/web",
          role: "development",
          requested: "^1.0.0",
          command: "pnpm --filter ./apps/web add example@1.0.1 -D",
        },
      ],
    },
  ]);
  assert.deepEqual(stale.updates, [
    {
      packageName: "example",
      installedVersion: "1.0.0",
      availableVersion: "1.0.1",
      latestVersion: "2.0.0",
      declaredIn: [
        { importer: ".", role: "production", requested: "^1.0.0" },
        { importer: "apps/web", role: "development", requested: "^1.0.0" },
      ],
    },
  ]);
  assert.equal(coordinator.snapshot().projects.length, 1);
  assert.equal(JSON.stringify(coordinator.snapshot().history), recorded);
  for (const path of [join(root, "nowhere"), "checkout", root]) {
    const refused = await agent.tool("versionstead_check_folder", { path });
    assert.equal(refused.isError, true, path);
  }
  assert.match(
    (await agent.tool("versionstead_check_folder", { path: root })).content[0].text,
    /No package\.json was found/,
  );

  // Before adding a package: the release that would be installed, and what is known about it.
  const ask = (args) => agent.tool("versionstead_check_package", args);
  const advisoryOfFixture = {
    id: "GHSA-fixture",
    severity: "high",
    summary: "Fixture advisory",
    fixedVersion: "1.0.1",
    url: "https://osv.dev/vulnerability/GHSA-fixture",
  };
  const newest = (await ask({ name: "example" })).structuredContent;
  assert.deepEqual(
    [newest.name, newest.version, newest.newerVersion, newest.advisoryStatus, newest.advisories],
    ["example", "2.0.0", null, "checked", [advisoryOfFixture]],
  );
  const older = (await ask({ name: "example", version: "1.0.0" })).structuredContent;
  assert.deepEqual(
    [older.version, older.newerVersion, older.advisories],
    ["1.0.0", "2.0.0", [advisoryOfFixture]],
  );
  for (const args of [{ name: "Not A Name" }, { name: "example", version: "latest" }])
    assert.equal((await ask(args)).isError, true, JSON.stringify(args));
  assert.equal(coordinator.snapshot().projects.length, 1);

  // What the owner hid is counted, and shown with the reason only when asked for.
  const advisory = coordinator.snapshot().findings.find((f) => f.kind === "advisory");
  coordinator.addFindingRule({ findingId: advisory.id, mode: "ignore", reason: "Not reachable" });
  const quiet = (await read({ kind: "advisory" })).structuredContent;
  assert.deepEqual([quiet.total, quiet.hiddenByOwner], [0, 1]);
  const shown = (await read({ kind: "advisory", includeHidden: true })).structuredContent;
  assert.deepEqual(shown.findings[0].hiddenByOwner, { mode: "ignore", reason: "Not reachable" });
  assert.deepEqual(
    shown.findings[0].declaredIn.map((d) => d.command),
    [undefined, undefined],
    "What the owner set aside comes without a command",
  );

  await workspace(projectRoot, "1.0.1");
  const fixed = (await agent.tool("versionstead_rescan", { target: project.id })).structuredContent;
  assert.equal(fixed.finished, true);
  assert.equal(coordinator.snapshot().projects[0].dependencies[0].resolved, "1.0.1");
  // The apps/web lookup failed, so its old advisory is not evidence of a fix; the status says so.
  assert.equal(fixed.scan.status, "partial");

  const unknown = await agent.tool("versionstead_findings", { target: "nope" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown target/);
  assert.ok((await agent.request("tools/call", { name: "versionstead_findings" })).error);

  await (stopped = server.close());
  const offline = await agent.tool("versionstead_overview");
  assert.equal(offline.isError, true);
  assert.match(offline.content[0].text, /Versionstead is not running/);
  assert.doesNotMatch(agent.stderr(), new RegExp(token));

  agent.child.stdin.end();
  assert.equal(await agent.exited, 0);
});

test("a global tool's finding carries its install command only when one command fits", async () => {
  const { describe } = await import("../dist/mcp.js");
  const tool = (manager: string) => ({
    name: "example-cli",
    packageId: "example-cli",
    version: "1.0.0",
    manager,
    origin: "registry",
  });
  const finding = {
    id: "f1",
    kind: "update",
    subjectId: "pc",
    name: "example-cli",
    packageName: "example-cli",
    installedVersion: "1.0.0",
    availableVersion: "1.1.0",
    publishedAt: "2020-01-01T00:00:00.000Z",
    detectedAt: "2020-01-02T00:00:00.000Z",
  };
  const read = (installations: unknown[], change = {}) =>
    describe(
      {
        settings: { releaseCooldownDays: 3 },
        findings: [],
        inventory: { installations },
      } as never,
      null,
      { ...finding, ...change } as never,
      Date.parse("2026-12-26T00:00:00.000Z"),
    );
  assert.equal(read([tool("npm")]).command, "npm install --global example-cli@1.1.0");
  // Two managers each have a copy: which one the finding means is not known, so no command.
  assert.equal(read([tool("npm"), tool("bun")]).command, undefined);
  assert.equal(read([{ ...tool("npm"), origin: "local" }]).command, undefined);
  const young = read([tool("npm")], { publishedAt: "2026-12-25T00:00:00.000Z" });
  assert.deepEqual([young.command, young.commandWithheld], [undefined, "release-cooldown"]);
});

test("a coding agent reads the PCs connected to this one, with when their evidence arrived", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "versionstead-mcp-pcs-"));
  const dataDir = join(root, "state");
  // The other PC: a real coordinator, so its evidence is what a paired PC sends.
  const otherRoot = join(root, "other-project");
  await workspace(otherRoot, "1.0.0");
  const other = new MonitoringCoordinator({
    dataDir: join(root, "other-state"),
    sourceFetch: () => Promise.reject(new Error("offline")),
    dependencyLookup: async (dependencies) => ({
      dependencies: dependencies.map((d) => ({
        ...d,
        versionStatus: "checked",
        advisoryStatus: "checked",
        availableVersion: "1.0.1",
      })),
      advisories: new Map(),
      coverage: [],
      errors: [],
    }),
  });
  other.changeSettings({ paused: true, useDepsDev: false, releaseCooldownDays: 0 });
  const theirs = await other.addProject({ path: otherRoot, mode: "maintained" });
  other.requestScan({ target: "projects", projectId: theirs.id });
  while (
    other.snapshot().projects[0].evidence.status === "not-scanned" ||
    other.progressSnapshot().scanProgress.active
  )
    await new Promise((resolve) => setTimeout(resolve, 20));

  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: token });
  const laptop = "11111111-1111-4111-8111-111111111111";
  const desktop = "22222222-2222-4222-8222-222222222222";
  const pc = (id: string, label: string, checkedAt: string | null, error: string | null) => ({
    id,
    label,
    origin: "https://192.0.2.1:1",
    fingerprint: "f",
    deviceId: id,
    checkedAt,
    error,
    snapshotDigest: checkedAt && "digest",
  });
  const arrived = "2026-12-25T10:00:00.000Z";
  const snapshotReads: number[] = [];
  // Connections need a keychain, so their two routes are answered here; the rest is the real server.
  const front = createServer((request, response) => {
    const answer = (status: number, body: unknown) =>
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (request.headers.authorization !== `Bearer ${token}`) return answer(401, {});
    if (request.url === "/api/application")
      return answer(200, {
        computers: [
          pc(laptop, "Work laptop", arrived, null),
          pc(desktop, "Old desktop", null, "Not reachable"),
        ],
      });
    if (request.url === `/api/application/computers/${laptop}/snapshot`)
      return answer(200, {
        snapshotDigest: "digest",
        checkedAt: arrived,
        error: null,
        snapshot: JSON.parse(other.snapshotJson()),
      });
    if (request.url === `/api/application/computers/${desktop}/snapshot`)
      return answer(200, {
        snapshotDigest: null,
        checkedAt: null,
        error: "Not reachable",
        snapshot: null,
      });
    const known = request.headers["if-none-match"];
    void fetch(`${server.origin}${request.url}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(typeof known === "string" && { "If-None-Match": known }),
      },
    }).then(async (reply) => {
      if (request.url === "/api/monitoring") snapshotReads.push(reply.status);
      const tag = reply.headers.get("etag");
      response
        .writeHead(reply.status, { "Content-Type": "application/json", ...(tag && { ETag: tag }) })
        .end(reply.status === 304 ? undefined : JSON.stringify(await reply.json()));
    });
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  let agent: Awaited<ReturnType<typeof connect>> | undefined;
  t.after(async () => {
    agent?.child.kill();
    front.close();
    await server.close();
    await coordinator.close();
    await other.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeRuntime(dataDir, {
    origin: `http://127.0.0.1:${(front.address() as { port: number }).port}`,
    pid: process.pid,
    mode: "interactive",
    host: "session",
    token,
  });

  agent = await connect(dataDir);
  const overview = (await agent.tool("versionstead_overview")).structuredContent;
  assert.deepEqual(
    overview.connectedComputers.map((item) => [
      item.computer,
      item.name,
      item.evidenceReceivedAt,
      item.error,
      item.targets.map((target) => [target.name, target.findings.update]),
    ]),
    [
      [
        laptop,
        "Work laptop",
        arrived,
        null,
        [
          [other.snapshot().device.label, 0],
          [theirs.name, 1],
        ],
      ],
      // Nothing has arrived from this one: no targets, and the reason beside it.
      [desktop, "Old desktop", null, "Not reachable", []],
    ],
  );
  const target = overview.connectedComputers[0].targets[1].target;
  const found = (await agent.tool("versionstead_findings", { computer: laptop, target }))
    .structuredContent;
  assert.deepEqual(
    [found.name, found.total, found.connectedComputer],
    // Named as that PC names itself, which is what the connection's label follows.
    [
      theirs.name,
      1,
      { name: other.snapshot().device.label, evidenceReceivedAt: arrived, error: null },
    ],
  );
  const [update] = found.findings;
  assert.deepEqual(
    [update.packageName, update.availableVersion, update.address, update.declaredIn[0].command],
    ["example", "1.0.1", undefined, "pnpm add example@1.0.1 -w"],
  );
  // This PC's own targets are still read without naming a computer. Unchanged evidence is not
  // sent or validated again: the agent names what it holds and the coordinator says it is current.
  assert.equal(
    (await agent.tool("versionstead_findings", { target: "this-pc" })).structuredContent.total,
    0,
  );
  assert.deepEqual(snapshotReads, [200, 304]);
  coordinator.changeSettings({ paused: true });
  assert.equal(
    (await agent.tool("versionstead_overview")).structuredContent.automaticScansPaused,
    true,
    "A change is read anew",
  );
  assert.deepEqual(snapshotReads, [200, 304, 200]);
  for (const [computer, message] of [
    [desktop, /No evidence has arrived/],
    ["33333333-3333-4333-8333-333333333333", /./],
    ["../../monitoring", /computer id from versionstead_overview/],
  ] as const) {
    const refused = await agent.tool("versionstead_findings", { computer, target });
    assert.equal(refused.isError, true, computer);
    assert.match(refused.content[0].text, message);
  }
});
