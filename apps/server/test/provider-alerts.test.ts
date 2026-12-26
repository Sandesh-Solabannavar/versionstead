import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { Advisory, DependencyLookup } from "../dist/adapters/lookups.js";
import { inspectProject } from "../dist/adapters/projects.js";
import { repositoryAlerts, type ProviderAlerts } from "../dist/adapters/repositories.js";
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
  const path = await mkdtemp(join(tmpdir(), "versionstead-alerts-"));
  directories.push(path);
  return path;
}

const github = { provider: "github" as const, name: "owner/demo" };
const first = "https://api.github.com/repos/owner/demo/dependabot/alerts?state=open&per_page=100";
// One alert in the shape of GitHub's response schema for API version 2026-03-10, fields this app
// does not read included.
const alert = (changes: Record<string, unknown> = {}) => ({
  number: 7,
  state: "open",
  dependency: {
    package: { ecosystem: "pip", name: "requests" },
    manifest_path: "services/api/requirements.txt",
    scope: "runtime",
    relationship: "direct",
  },
  security_advisory: {
    ghsa_id: "GHSA-9wx4-h78v-vm56",
    cve_id: "CVE-2024-35195",
    summary: "Requests `Session` object does not verify requests after the first one",
    description: "A long description.",
    severity: "medium",
    classification: "general",
    identifiers: [
      { type: "GHSA", value: "GHSA-9wx4-h78v-vm56" },
      { type: "CVE", value: "CVE-2024-35195" },
    ],
    cvss_severities: {
      cvss_v3: { vector_string: "CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:H/I:H/A:N", score: 5.6 },
      cvss_v4: { vector_string: null, score: 0 },
    },
    published_at: "2024-05-20T20:15:00Z",
    updated_at: "2024-06-10T18:30:00Z",
    withdrawn_at: null,
  },
  security_vulnerability: {
    package: { ecosystem: "pip", name: "requests" },
    severity: "medium",
    vulnerable_version_range: "< 2.32.0",
    first_patched_version: { identifier: "2.32.0" },
  },
  url: "https://api.github.com/repos/owner/demo/dependabot/alerts/7",
  html_url: "https://github.com/owner/demo/security/dependabot/7",
  created_at: "2024-06-01T00:00:00Z",
  updated_at: "2024-06-01T00:00:00Z",
  dismissed_at: null,
  fixed_at: null,
  ...changes,
});
const npmAlert = (ghsa: string, name: string) =>
  alert({
    dependency: {
      package: { ecosystem: "npm", name },
      manifest_path: "package-lock.json",
      scope: "development",
    },
    security_advisory: {
      ghsa_id: ghsa,
      cve_id: null,
      summary: "A flaw.",
      severity: "critical",
      cvss_severities: null,
      published_at: "2024-05-20T20:15:00Z",
      updated_at: "2024-06-10T18:30:00Z",
    },
    security_vulnerability: {
      severity: "critical",
      vulnerable_version_range: "< 1.0.1",
      first_patched_version: null,
    },
  });

test("GitHub's open Dependabot alerts are read page by page with the connection's read-only token", async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers });
    return String(url) === first
      ? Response.json([alert()], {
          headers: {
            Link: '<https://api.github.com/repositories/1/dependabot/alerts?state=open&per_page=100&after=abc>; rel="next"',
          },
        })
      : Response.json([npmAlert("GHSA-aaaa-bbbb-cccc", "example")]);
  };
  const result = await repositoryAlerts(github, "read-token", fetcher);
  assert.deepEqual(
    requests.map((request) => request.url),
    [
      first,
      "https://api.github.com/repositories/1/dependabot/alerts?state=open&per_page=100&after=abc",
    ],
  );
  assert.ok(requests.every((request) => request.headers.Authorization === "Bearer read-token"));
  assert.deepEqual(result, {
    source: "GitHub Dependabot alerts",
    note: null,
    alerts: [
      {
        id: "GHSA-9wx4-h78v-vm56",
        aliases: ["CVE-2024-35195"],
        ecosystem: "pip",
        packageName: "requests",
        manifestPath: "services/api/requirements.txt",
        severity: "moderate",
        summary: "Requests `Session` object does not verify requests after the first one",
        fixed: "2.32.0",
        range: "< 2.32.0",
        published: "2024-05-20T20:15:00Z",
        modified: "2024-06-10T18:30:00Z",
        cvss: { vector: "CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:H/I:H/A:N", score: 5.6 },
        developmentOnly: false,
      },
      {
        id: "GHSA-aaaa-bbbb-cccc",
        aliases: [],
        ecosystem: "npm",
        packageName: "example",
        manifestPath: "package-lock.json",
        severity: "critical",
        summary: "A flaw.",
        fixed: null,
        range: "< 1.0.1",
        published: "2024-05-20T20:15:00Z",
        modified: "2024-06-10T18:30:00Z",
        developmentOnly: true,
      },
    ],
  });
});

test("alerts that cannot be read are not checked, never none: a refusal, an outage, or an answer in another shape", async () => {
  const refusals = [
    async () => Response.json({ message: "Requires authentication" }, { status: 401 }),
    async () =>
      Response.json({ message: "Resource not accessible by integration" }, { status: 403 }),
    async () => Response.json({ message: "Not Found" }, { status: 404 }),
    async () => new Response("down", { status: 500 }),
    async () => {
      throw new TypeError("fetch failed");
    },
    async () => Response.json({ alerts: [] }),
    async () => Response.json([alert({ security_advisory: { ghsa_id: "not an id" } })]),
    async () => Response.json([alert({ dependency: { package: { name: "requests" } } })]),
    async () => new Response("<!doctype html>", { status: 200 }),
  ];
  for (const fetcher of refusals) {
    const result = await repositoryAlerts(github, "read-token", fetcher);
    assert.equal(result.alerts, null);
    assert.match(result.note, /^GitHub Dependabot alerts were not checked: .+\.$/);
  }
  // What GitHub says when the token may not read them, or they are off, names what to look at.
  const refused = await repositoryAlerts(github, "read-token", refusals[1]);
  assert.match(refused.note, /may not read them, or Dependabot alerts are off/);
  // An alert that is no longer open is left out, not counted.
  const closed = await repositoryAlerts(github, "read-token", async () =>
    Response.json([alert({ state: "fixed" })]),
  );
  assert.deepEqual(closed.alerts, []);
  // A stopped scan stops; it is not turned into "not checked".
  const controller = new AbortController();
  controller.abort(new Error("stopped"));
  await assert.rejects(
    repositoryAlerts(github, "read-token", async () => Response.json([]), controller.signal),
  );
});

test("GitLab's vulnerability findings are said to be unread, without a request", async () => {
  let requests = 0;
  const result = await repositoryAlerts(
    { provider: "gitlab", name: "owner/demo" },
    "read-token",
    async () => {
      requests += 1;
      return Response.json([]);
    },
  );
  assert.equal(requests, 0);
  assert.equal(result.alerts, null);
  assert.match(result.note, /^GitLab vulnerability findings are not checked/);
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
// A project whose one direct dependency is `example` 1.0.0.
async function fixture(root) {
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", dependencies: { example: "^1.0.0" } }),
  );
  await writeFile(
    join(root, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture", dependencies: { example: "^1.0.0" } },
        "node_modules/example": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
        },
      },
    }),
  );
}
const osv: Advisory = {
  id: "GHSA-aaaa-bbbb-cccc",
  summary: "A flaw.",
  severity: "high",
  url: "https://osv.dev/vulnerability/GHSA-aaaa-bbbb-cccc",
  fixed: "1.0.1",
};
const lookup: DependencyLookup = async (dependencies) => ({
  dependencies: dependencies.map((d) => ({
    ...d,
    availableVersion: null,
    versionStatus: "checked",
    advisoryStatus: "checked",
    advisoryIds: [osv.id],
  })),
  versionChecked: new Set(dependencies.map((d) => d.id)),
  advisories: new Map(dependencies.map((d) => [d.id, [osv]])),
  coverage: [],
  errors: [],
});

test("a repository's alerts join its findings: what OSV already lists is not repeated, an unread answer keeps the earlier alerts, and a closed alert is resolved", async (t) => {
  const root = await temporary();
  const projectRoot = join(root, "project");
  await fixture(projectRoot);
  const [pip, same] = (
    await repositoryAlerts(github, "t", async () =>
      Response.json([alert(), npmAlert("GHSA-aaaa-bbbb-cccc", "example")]),
    )
  ).alerts;
  let reported: ProviderAlerts = {
    source: "GitHub Dependabot alerts",
    note: null,
    // The same alert for a second manifest is one finding that names both.
    alerts: [pip, { ...pip, manifestPath: "tools/requirements.txt" }, same],
  };
  const coordinator = new MonitoringCoordinator({
    dataDir: join(root, "state"),
    dependencyLookup: lookup,
  });
  t.after(() => coordinator.close());
  coordinator.changeSettings({ paused: true });
  coordinator.configureProjectInspection(
    async (project, signal, scopes) => ({
      ...(await inspectProject(project.path, signal, scopes)),
      providerAlerts: reported,
    }),
    () => true,
  );
  const project = await coordinator.addProject({ path: projectRoot, mode: "maintained" });
  const scan = () => finishScan(coordinator, { target: "projects", projectId: project.id });
  const advisories = () => coordinator.snapshot().findings.filter((f) => f.kind === "advisory");
  const coverage = () => coordinator.snapshot().projects[0].evidence.coverage;

  await scan();
  assert.deepEqual(
    advisories().map((f) => [f.source, f.name, f.packageName, f.installedVersion]),
    [
      ["OSV", "example", "example", "1.0.0"],
      ["GitHub Dependabot alerts", "requests (pip)", null, null],
    ],
    "The npm alert OSV already lists for that package is not a second finding",
  );
  const [, finding] = advisories();
  assert.deepEqual(
    {
      severity: finding.severity,
      availableVersion: finding.availableVersion,
      description: finding.description,
      advisoryUrl: finding.advisoryUrl,
      aliases: finding.aliases,
      manifestPath: finding.manifestPath,
      cvss: finding.cvss,
      advisoryPublishedAt: finding.advisoryPublishedAt,
      advisoryModifiedAt: finding.advisoryModifiedAt,
      developmentOnly: finding.developmentOnly,
    },
    {
      severity: "moderate",
      availableVersion: "2.32.0",
      description:
        "Requests `Session` object does not verify requests after the first one Affected versions: < 2.32.0.",
      advisoryUrl: "https://osv.dev/vulnerability/GHSA-9wx4-h78v-vm56",
      aliases: ["CVE-2024-35195"],
      manifestPath: "services/api/requirements.txt, tools/requirements.txt",
      cvss: { vector: "CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:H/I:H/A:N", score: 5.6 },
      advisoryPublishedAt: "2024-05-20T20:15:00Z",
      advisoryModifiedAt: "2024-06-10T18:30:00Z",
      developmentOnly: false,
    },
  );
  assert.ok(
    coverage().includes(
      "GitHub Dependabot alerts read: 3 open, 1 already listed by OSV. GitHub reports them for the default branch.",
    ),
    coverage().join("\n"),
  );
  assert.equal(coordinator.snapshot().projects[0].evidence.status, "complete");
  assert.equal(
    JSON.parse(coordinator.snapshotJson()).findings[1].manifestPath,
    finding.manifestPath,
  );

  // An answer that could not be read: the earlier alert stays, and the scan says it was not checked.
  const note =
    "GitHub Dependabot alerts were not checked: the connection may not read them, or Dependabot alerts are off for this repository.";
  reported = { source: "GitHub Dependabot alerts", note, alerts: null };
  await scan();
  assert.deepEqual(
    advisories()
      .filter((f) => f.source === "GitHub Dependabot alerts")
      .map((f) => f.id),
    [finding.id],
  );
  assert.ok(coverage().includes(note));
  assert.equal(coordinator.snapshot().resolvedFindings?.length ?? 0, 0);
  assert.equal(
    coordinator.snapshot().projects[0].evidence.status,
    "complete",
    "A source the connection may not read is a note, not a failed scan",
  );

  // GitHub no longer reports it: the finding is resolved.
  reported = { source: "GitHub Dependabot alerts", note: null, alerts: [] };
  await scan();
  assert.deepEqual(
    advisories().map((f) => f.source),
    ["OSV"],
  );
  assert.deepEqual(
    coordinator.snapshot().resolvedFindings?.map((f) => f.id),
    [finding.id],
  );
  assert.ok(
    coverage().includes(
      "GitHub Dependabot alerts read: none open. GitHub reports them for the default branch.",
    ),
  );
});
