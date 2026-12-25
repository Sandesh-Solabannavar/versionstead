import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectProjectFiles } from "../dist/adapters/projects.js";
import {
  advisoryFacts,
  lookupDependencies,
  type Advisory,
  type DependencyLookup,
} from "../dist/adapters/lookups.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";

const files = {
  "package.json": JSON.stringify({ dependencies: { example: "^1.0.0" } }),
  "package-lock.json": JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { example: "^1.0.0" } },
      "node_modules/example": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      },
    },
  }),
};
const record = {
  id: "GHSA-aaaa-bbbb-cccc",
  summary: "Fixture advisory",
  aliases: ["CVE-2026-12345", "CVE-2026-12345", "not an id", 7, "x".repeat(101)],
  published: "2026-03-01T10:00:00.401815Z",
  modified: "2026-04-02T11:30:00Z",
  severity: [
    { type: "CVSS_V4", score: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N" },
    { type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" },
  ],
  database_specific: { severity: "CRITICAL" },
  affected: [{ package: { ecosystem: "npm", name: "example" }, ranges: [] }],
};
const facts = {
  aliases: ["CVE-2026-12345"],
  published: "2026-03-01T10:00:00.401Z",
  modified: "2026-04-02T11:30:00.000Z",
  cvss: { vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", score: 9.8 },
};

test("an advisory record's other IDs, dates and CVSS are kept, and anything malformed is dropped", () => {
  assert.deepEqual(advisoryFacts(record, "example"), facts);
  assert.deepEqual(advisoryFacts({}, "example"), {});
  assert.deepEqual(
    advisoryFacts(
      { aliases: "CVE-1", published: "yesterday", modified: 5, severity: [{ type: "CVSS_V3" }] },
      "example",
    ),
    {},
  );
  // Version 4 has no formula to compute here: the vector is kept without a score.
  const four = "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N";
  assert.deepEqual(advisoryFacts({ severity: [{ type: "CVSS_V4", score: four }] }, "example"), {
    cvss: { vector: four },
  });
  // A rating for this package replaces the record's own, which OSV then leaves out.
  assert.deepEqual(
    advisoryFacts(
      {
        affected: [
          {
            package: { ecosystem: "npm", name: "other" },
            severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H" }],
          },
          {
            package: { ecosystem: "npm", name: "example" },
            severity: [{ type: "CVSS_V3", score: "CVSS:3.0/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H" }],
          },
        ],
      },
      "example",
    ).cvss,
    { vector: "CVSS:3.0/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H", score: 7.8 },
  );
});

test("CVSS version 3 base scores match the published ones", () => {
  const score = (vector: string) =>
    advisoryFacts({ severity: [{ type: "CVSS_V3", score: `CVSS:3.1/${vector}` }] }, "x").cvss
      ?.score;
  for (const [vector, expected] of [
    ["AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
    ["AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H", 10],
    ["AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H", 8.8],
    ["AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H", 7.8],
    ["AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H", 7.5],
    ["AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N", 6.1],
    ["AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N", 5.3],
    ["AV:N/AC:H/PR:N/UI:N/S:C/C:H/I:N/A:N", 6.8],
    ["AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N", 0],
    // Temporal and environmental metrics after the base ones do not change the base score.
    ["AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:P/RL:O", 9.8],
  ] as const)
    assert.equal(score(vector), expected, vector);
  // A metric missing or with an unknown value: the vector is kept, without a score.
  assert.equal(score("AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H"), undefined);
  assert.equal(score("AV:X/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"), undefined);
});

test("the advisory lookup returns the record's other IDs, dates and CVSS", async () => {
  const inputs = await inspectProjectFiles(
    async (name) => files[name as keyof typeof files] ?? null,
  );
  const result = await lookupDependencies(inputs.dependencies, async (url) =>
    String(url).endsWith("/querybatch")
      ? Response.json({ results: [{ vulns: [{ id: record.id }] }] })
      : String(url).includes("/vulns/")
        ? Response.json(record)
        : Response.json({}),
  );
  const [advisory] = result.advisories.get(inputs.dependencies[0]!.id)!;
  assert.deepEqual(
    { ...advisory },
    {
      id: record.id,
      summary: "Fixture advisory",
      severity: "critical",
      url: `https://osv.dev/vulnerability/${record.id}`,
      fixed: null,
      detailsUnavailable: false,
      ...facts,
    },
  );
});

test("an advisory finding carries those facts and keeps them while the record cannot be read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-advisory-facts-"));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot);
  for (const [name, text] of Object.entries(files)) await writeFile(join(projectRoot, name), text);
  let detailsUnavailable = false;
  const lookup: DependencyLookup = async (dependencies) => {
    const advisory: Advisory = detailsUnavailable
      ? {
          id: record.id,
          summary: `Known advisory ${record.id}`,
          severity: "unknown",
          fixed: null,
          url: `https://osv.dev/vulnerability/${record.id}`,
          detailsUnavailable,
        }
      : {
          id: record.id,
          summary: "Fixture advisory",
          severity: "critical",
          fixed: "1.0.5",
          url: `https://osv.dev/vulnerability/${record.id}`,
          ...facts,
        };
    return {
      dependencies: dependencies.map((d) => ({
        ...d,
        versionStatus: "checked",
        advisoryStatus: "checked",
        advisoryIds: [record.id],
      })),
      advisories: new Map(dependencies.map((d) => [d.id, [advisory]])),
      coverage: [],
      errors: detailsUnavailable ? ["Some advisory details are unavailable."] : [],
    };
  };
  const coordinator = new MonitoringCoordinator({
    dataDir: join(root, "state"),
    dependencyLookup: lookup,
  });
  t.after(async () => {
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  coordinator.changeSettings({ paused: true });
  const project = await coordinator.addProject({ path: projectRoot, mode: "maintained" });
  const scanned = async () => {
    const previous = coordinator.snapshot().history[0]?.id;
    coordinator.requestScan({ target: "projects", projectId: project.id });
    const deadline = Date.now() + 6000;
    for (;;) {
      const latest = coordinator.snapshot().history[0];
      if (latest?.id !== previous && latest?.status !== "scanning") break;
      assert.ok(Date.now() < deadline, "Timed out waiting for the scan.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const { aliases, advisoryPublishedAt, advisoryModifiedAt, cvss } = coordinator
      .snapshot()
      .findings.find((f) => f.kind === "advisory")!;
    return { aliases, advisoryPublishedAt, advisoryModifiedAt, cvss };
  };
  const kept = {
    aliases: facts.aliases,
    advisoryPublishedAt: facts.published,
    advisoryModifiedAt: facts.modified,
    cvss: facts.cvss,
  };
  assert.deepEqual(await scanned(), kept);
  detailsUnavailable = true;
  assert.deepEqual(await scanned(), kept);
});
