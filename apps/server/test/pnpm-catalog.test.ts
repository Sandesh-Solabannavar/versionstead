import assert from "node:assert/strict";
import test from "node:test";
import { lookupDependencies } from "../dist/adapters/lookups.js";
import { inspectProjectFiles } from "../dist/adapters/projects.js";

// Written by pnpm 10.14.0 on 2026-12-25 for the catalogs below; hashes shortened, chalk's own
// dependencies left out.
const lock = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

catalogs:
  default:
    compat:
      specifier: npm:semver@^7.5.0
      version: 7.8.6
    ms:
      specifier: ^2.1.0
      version: 2.1.3
  dev:
    chalk:
      specifier: ^4.1.0
      version: 4.1.2

importers:

  .:
    dependencies:
      compat:
        specifier: 'catalog:'
        version: semver@7.8.6
      ms:
        specifier: 'catalog:'
        version: 2.1.3
    devDependencies:
      chalk:
        specifier: catalog:dev
        version: 4.1.2

  packages/lib:
    dependencies:
      ms:
        specifier: catalog:default
        version: 2.1.3

packages:

  chalk@4.1.2:
    resolution: {integrity: sha512-oKnbhFyRIXpU==}
    engines: {node: '>=10'}

  ms@2.1.3:
    resolution: {integrity: sha512-6FlzubTLZG3J==}

  semver@7.8.6:
    resolution: {integrity: sha512-9lpSSU4Mly3m==}
    engines: {node: '>=10'}
    hasBin: true

snapshots:

  chalk@4.1.2: {}

  ms@2.1.3: {}

  semver@7.8.6: {}
`;
const files = (lockfile = lock) => ({
  "package.json": JSON.stringify({
    name: "root",
    private: true,
    dependencies: { ms: "catalog:", compat: "catalog:" },
    devDependencies: { chalk: "catalog:dev" },
  }),
  "packages/lib/package.json": JSON.stringify({
    name: "lib",
    dependencies: { ms: "catalog:default" },
  }),
  "pnpm-lock.yaml": lockfile,
});
const read = (given: Record<string, string>) => async (path: string) => given[path] ?? null;
const ranges = (inputs: Awaited<ReturnType<typeof inspectProjectFiles>>) =>
  inputs.dependencies.map((d) => [
    d.importer,
    d.name,
    d.packageName,
    d.requested,
    d.requestedRange,
  ]);

test("a pnpm catalog dependency is checked against the range its catalog names", async () => {
  const inputs = await inspectProjectFiles(read(files()));
  assert.deepEqual(inputs.errors, []);
  assert.deepEqual(ranges(inputs), [
    [".", "compat", "semver", "catalog:", "^7.5.0"],
    [".", "ms", "ms", "catalog:", "^2.1.0"],
    [".", "chalk", "chalk", "catalog:dev", "^4.1.0"],
    ["packages/lib", "ms", "ms", "catalog:default", "^2.1.0"],
  ]);

  const fetcher: typeof fetch = async (url, init = {}) => {
    if (String(url).includes("api.osv.dev")) {
      const queries = JSON.parse(String(init.body)).queries;
      return Response.json({ results: queries.map(() => ({ vulns: [] })) });
    }
    const name = decodeURIComponent(new URL(String(url)).pathname.slice(1));
    const versions = ["2.1.3", "2.2.0", "4.1.2", "4.3.0", "7.8.6", "7.9.0", "9.0.0"];
    return Response.json({
      name,
      "dist-tags": { latest: "9.0.0" },
      versions: Object.fromEntries(versions.map((v) => [v, {}])),
    });
  };
  const result = await lookupDependencies(inputs.dependencies, fetcher);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.dependencies.map((d) => [d.importer, d.name, d.availableVersion, d.latestVersion]),
    [
      [".", "compat", "7.9.0", "9.0.0"],
      [".", "ms", "2.2.0", "9.0.0"],
      [".", "chalk", "4.3.0", "9.0.0"],
      ["packages/lib", "ms", "2.2.0", "9.0.0"],
    ],
  );
});

test("a catalog the lockfile does not record is an error, and no range is guessed", async () => {
  // The dev catalog and the default catalog's ms entry are gone.
  const stale = lock
    .replace(/  dev:\n    chalk:\n      specifier: \^4\.1\.0\n      version: 4\.1\.2\n/, "")
    .replace(/    ms:\n      specifier: \^2\.1\.0\n      version: 2\.1\.3\n/, "");
  assert.notEqual(stale.length, lock.length);
  const inputs = await inspectProjectFiles(read(files(stale)));
  assert.deepEqual(inputs.errors, [
    "A pnpm catalog dependency is missing from the lockfile's catalogs.",
  ]);
  assert.deepEqual(
    ranges(inputs).map((row) => row.at(-1)),
    ["^7.5.0", null, null, null],
  );
});

test("a catalog entry that is not a version range leaves the range unknown", async () => {
  const inputs = await inspectProjectFiles(
    read(files(lock.replace("specifier: ^2.1.0", "specifier: github:vercel/ms"))),
  );
  assert.equal(inputs.dependencies.find((d) => d.name === "ms")!.requestedRange, null);
});
