import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupDependencies } from "../dist/adapters/lookups.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";

test("a package is checked at its latest release or a named one, through the public sources, without being recorded", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-package-check-"));
  const asked: string[] = [];
  // The real lookup code over stand-in answers; the coordinator's own would ask the public sources.
  const source: typeof fetch = async (url, init) => {
    const address = String(url);
    if (address === "https://registry.npmjs.org/example")
      return Response.json({
        name: "example",
        "dist-tags": { latest: "2.0.0" },
        versions: { "1.0.0": { deprecated: "Use 2" }, "2.0.0": {} },
      });
    if (address.endsWith("/querybatch")) {
      const { queries } = JSON.parse(String(init?.body)) as {
        queries: { package: { name: string }; version: string }[];
      };
      asked.push(...queries.map((query) => `${query.package.name}@${query.version}`));
      return Response.json({
        results: queries.map((query) =>
          query.version === "1.0.0" ? { vulns: [{ id: "GHSA-aaaa-bbbb-cccc" }] } : {},
        ),
      });
    }
    if (address.includes("/vulns/"))
      return Response.json({
        id: "GHSA-aaaa-bbbb-cccc",
        summary: "Fixture advisory",
        database_specific: { severity: "HIGH" },
        affected: [
          {
            package: { ecosystem: "npm", name: "example" },
            ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
          },
        ],
      });
    return new Response(null, { status: 404 });
  };
  const coordinator = new MonitoringCoordinator({
    dataDir: join(root, "state"),
    sourceFetch: () => Promise.reject(new Error("offline")),
    dependencyLookup: (dependencies, signal) => lookupDependencies(dependencies, source, signal),
  });
  t.after(async () => {
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });

  const latest = await coordinator.checkPackage("example");
  assert.deepEqual(
    [
      latest.version,
      latest.newerVersion,
      latest.advisoryStatus,
      latest.advisories,
      latest.deprecated,
    ],
    ["2.0.0", null, "checked", [], null],
  );
  const older = await coordinator.checkPackage("example", "1.0.0");
  assert.deepEqual(
    [older.version, older.newerVersion, older.advisoryStatus, older.deprecated],
    ["1.0.0", "2.0.0", "checked", "Use 2"],
  );
  assert.deepEqual(older.advisories, [
    {
      id: "GHSA-aaaa-bbbb-cccc",
      severity: "high",
      summary: "Fixture advisory",
      fixedVersion: "1.0.1",
      url: "https://osv.dev/vulnerability/GHSA-aaaa-bbbb-cccc",
    },
  ]);
  // A release the registry does not list does not exist: "checked, no advisories" would be a
  // clean answer about nothing, which an agent that invented the version would trust.
  await assert.rejects(coordinator.checkPackage("example", "1.5.0"), /lists no release 1\.5\.0/);
  assert.ok(asked.includes("example@2.0.0") && asked.includes("example@1.0.0"));

  await assert.rejects(coordinator.checkPackage("missing"), /named no latest release/);
  await assert.rejects(coordinator.checkPackage("Not A Name"), /Name one npm package/);
  await assert.rejects(coordinator.checkPackage("example", "^1.0.0"), /one exact version/);
  const { projects, findings, history } = coordinator.snapshot();
  assert.deepEqual([projects, findings, history], [[], [], []]);
});
