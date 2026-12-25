import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { GlobalToolSource, Installation } from "@versionstead/contracts/monitoring";
import { inspectGlobalSources, type InventoryResult } from "../dist/adapters/inventory.js";
import { lookupAdvisories, type Advisory } from "../dist/adapters/lookups.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";

// Windows cannot delete a SQLite database that is still open; the directories go after every test.
const directories = [];
after(() =>
  Promise.all(
    directories.map((path) =>
      rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    ),
  ),
);
async function temporary() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "versionstead-tool-advisories-")));
  directories.push(path);
  return path;
}

// An OSV record for `name`, fixed in 1.2.0, as /v1/vulns returns it.
const record = (id: string, name: string) => ({
  id,
  summary: `A flaw in ${name}.`,
  aliases: ["CVE-2026-0001"],
  modified: "2026-12-01T00:00:00Z",
  database_specific: { severity: "HIGH" },
  affected: [
    {
      package: { ecosystem: "npm", name },
      ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.2.0" }] }],
    },
  ],
});
/** A fake OSV: `listed` maps name@version to advisory ids. Records what was asked. */
function osv(listed: Record<string, string[]>, asked: string[][] = []) {
  return async (url, options) => {
    assert.equal(options.redirect, "error");
    if (String(url) === "https://api.osv.dev/v1/querybatch") {
      const queries = JSON.parse(String(options.body)).queries;
      asked.push(queries.map((q) => `${q.package.name}@${q.version}`));
      return Response.json({
        results: queries.map((q) => ({
          vulns: (listed[`${q.package.name}@${q.version}`] ?? []).map((id) => ({
            id,
            modified: "2026-12-01T00:00:00Z",
          })),
        })),
      });
    }
    const id = decodeURIComponent(String(url).split("/").pop());
    const name = Object.keys(listed)
      .find((key) => listed[key].includes(id))
      .split("@")[0];
    return Response.json(record(id, name));
  };
}

test("OSV is asked about plain name and version pairs, once each, and an unanswered pair is failed, never clean", async () => {
  const asked = [];
  const { found, failed, errors } = await lookupAdvisories(
    [
      { name: "tool", version: "1.0.0" },
      { name: "clean", version: "3.0.0" },
      { name: "tool", version: "1.0.0" },
    ],
    osv({ "tool@1.0.0": ["GHSA-tool-0001"] }, asked),
  );
  assert.deepEqual(asked, [["tool@1.0.0", "clean@3.0.0"]]);
  assert.deepEqual(errors, []);
  assert.equal(failed.size, 0);
  assert.deepEqual(found.get("clean@3.0.0"), []);
  const [advisory] = found.get("tool@1.0.0");
  assert.deepEqual(
    [advisory.id, advisory.severity, advisory.fixed, advisory.summary, advisory.aliases],
    ["GHSA-tool-0001", "high", "1.2.0", "A flaw in tool.", ["CVE-2026-0001"]],
  );
  assert.equal(advisory.url, "https://osv.dev/vulnerability/GHSA-tool-0001");

  const down = await lookupAdvisories(
    [{ name: "tool", version: "1.0.0" }],
    async () => new Response("down", { status: 500 }),
  );
  assert.equal(down.found.size, 0);
  assert.deepEqual([...down.failed], ["tool@1.0.0"]);
  assert.deepEqual(down.errors, [
    "Known-advisory lookup failed or returned incomplete data; this is not a clean result.",
  ]);
});

const checkedAt = new Date().toISOString();
const absent = (manager: GlobalToolSource["manager"]): GlobalToolSource => ({
  manager,
  status: "not-installed",
  version: null,
  root: null,
  registry: "unknown",
  blockedScopes: [],
  checkedAt,
  error: null,
});
async function packageAt(root, name, manifest = {}) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name, version: "1.0.0", ...manifest }),
  );
}

test("the installed version of each public npm global tool is asked about at OSV, an up-to-date one included", async () => {
  const npm = join(await temporary(), "npm", "node_modules");
  await mkdir(npm, { recursive: true });
  await packageAt(npm, "tool");
  await packageAt(npm, "current-tool", { version: "2.0.0" });
  await packageAt(npm, "preview-tool", { version: "3.0.0-beta.1" });
  const asked = [];
  const answer = osv({ "tool@1.0.0": ["GHSA-tool-0001"] }, asked);
  const sources = [
    {
      ...absent("npm"),
      status: "detected" as const,
      version: "11.0.0",
      root: npm,
      registry: "public" as const,
    },
    absent("bun"),
  ];
  const fetcher = async (url, options) => {
    if (new URL(url).origin === "https://api.osv.dev") return answer(url, options);
    const name = decodeURIComponent(new URL(url).pathname.slice(1));
    return Response.json({
      name,
      "dist-tags": { latest: "2.0.0" },
      versions: { "1.0.0": {}, "2.0.0": {} },
    });
  };
  const result = await inspectGlobalSources(sources, undefined, undefined, fetcher);
  const id = (name) => result.installations.find((item) => item.name === name).id;
  assert.ok(
    asked.some(
      (batch) =>
        batch.toSorted().join() === "current-tool@2.0.0,preview-tool@3.0.0-beta.1,tool@1.0.0",
    ),
    "Installed versions are asked about, a prerelease included",
  );
  assert.deepEqual(
    result.advisories.get(id("tool")).map((advisory) => [advisory.id, advisory.fixed]),
    [["GHSA-tool-0001", "1.2.0"]],
  );
  assert.deepEqual(result.advisories.get(id("current-tool")), []);
  assert.ok(result.coverage.includes("OSV npm version queries: 3/3 global tools"));
  assert.equal(result.updateChecks, "complete");

  // OSV down: nothing is answered, and the scan says so.
  const offline = await inspectGlobalSources(sources, undefined, undefined, async (url, options) =>
    new URL(url).origin === "https://api.osv.dev"
      ? new Response("down", { status: 500 })
      : fetcher(url, options),
  );
  assert.equal(offline.advisories.size, 0);
  assert.ok(offline.coverage.includes("OSV npm version queries: 0/3 global tools"));
  assert.ok(
    offline.errors.includes(
      "Known-advisory lookup failed or returned incomplete data; this is not a clean result.",
    ),
  );
});

async function waitFor(predicate) {
  const deadline = Date.now() + 6000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for a scan.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
async function finishScan(coordinator, request) {
  const previous = coordinator.snapshot().history[0]?.id;
  coordinator.requestScan(request);
  await waitFor(() => {
    const latest = coordinator.snapshot().history[0];
    return latest?.id !== previous && latest?.status !== "scanning";
  });
}
const globalTool = (extra: Partial<Installation> = {}): Installation => ({
  id: "tool-npm",
  name: "tool",
  packageId: "tool",
  manager: "npm",
  rootId: "root-npm",
  origin: "registry",
  version: "1.0.0",
  source: "npm global",
  scope: "user",
  channel: "Stable",
  availableVersion: null,
  updateStatus: "current",
  updateCheckedAt: new Date().toISOString(),
  ...extra,
});
const inventoryOf = (
  installations: Installation[],
  extra: Partial<InventoryResult> = {},
): InventoryResult => ({
  installations,
  managers: [],
  checkedRoots: ["root-npm"],
  coverage: [],
  errors: [],
  inventoryChecks: "complete",
  updateChecks: "complete",
  ...extra,
});
const flaw: Advisory = {
  id: "GHSA-tool-0001",
  summary: "A flaw in tool.",
  severity: "high",
  url: "https://osv.dev/vulnerability/GHSA-tool-0001",
  fixed: "1.2.0",
  aliases: ["CVE-2026-0001"],
};

test("a global tool's advisory is a finding of This PC that stays while unchecked and goes when a check finds none", async (t) => {
  const root = await temporary();
  let installations = [globalTool()];
  let advisories: Map<string, Advisory[]> | undefined = new Map([["tool-npm", [flaw]]]);
  const coordinator = new MonitoringCoordinator({
    dataDir: join(root, "state"),
    lookup: false,
    inventoryLookup: async () => inventoryOf(installations, advisories ? { advisories } : {}),
  });
  t.after(() => coordinator.close());
  coordinator.changeSettings({ paused: true });
  const found = () => coordinator.snapshot().findings.filter((f) => f.kind === "advisory");
  const scan = () => finishScan(coordinator, { target: "pc" });

  await scan();
  const device = coordinator.snapshot().device;
  const [first] = found();
  assert.deepEqual(
    [
      first.subjectId,
      first.subjectLabel,
      first.name,
      first.packageName,
      first.installedVersion,
      first.availableVersion,
      first.severity,
      first.source,
      first.description,
      first.advisoryUrl,
      first.aliases,
    ],
    [
      device.id,
      device.label,
      "tool",
      "tool",
      "1.0.0",
      "1.2.0",
      "high",
      "OSV",
      "A flaw in tool.",
      "https://osv.dev/vulnerability/GHSA-tool-0001",
      ["CVE-2026-0001"],
    ],
  );
  assert.equal(found().length, 1);

  // Not answered this scan: what the last check found stays, under the same id.
  advisories = new Map();
  await scan();
  assert.deepEqual(
    found().map((f) => f.id),
    [first.id],
  );
  // An older coordinator build's inventory has no advisories at all.
  advisories = undefined;
  await scan();
  assert.equal(found().length, 1);

  // A tool no longer installed from the public registry is not what the finding was about.
  installations = [globalTool({ origin: "local" })];
  advisories = new Map();
  await scan();
  assert.equal(found().length, 0, "A linked checkout is not the published package");

  installations = [globalTool()];
  advisories = new Map([["tool-npm", [flaw]]]);
  await scan();
  assert.equal(found().length, 1);
  // Updated past the fix, with the new version unanswered: the old version's finding does not stay.
  installations = [globalTool({ version: "1.2.0" })];
  advisories = new Map();
  await scan();
  assert.equal(found().length, 0, "The finding was about 1.0.0");

  installations = [globalTool()];
  advisories = new Map([["tool-npm", [flaw]]]);
  await scan();
  assert.equal(found().length, 1);
  // Checked and clean: resolved.
  advisories = new Map([["tool-npm", []]]);
  await scan();
  assert.equal(found().length, 0);

  advisories = new Map([["tool-npm", [flaw]]]);
  await scan();
  assert.equal(found().length, 1);
  // Uninstalled, and its root was read.
  installations = [];
  advisories = new Map();
  await scan();
  assert.equal(found().length, 0);
});
