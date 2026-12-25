import assert from "node:assert/strict";
import test from "node:test";
import { inspectProjectFiles } from "../dist/adapters/projects.js";

const npmLock = JSON.stringify({
  name: "fixture",
  lockfileVersion: 3,
  packages: {
    "": { name: "fixture", dependencies: { ms: "^2.1.0" } },
    "node_modules/ms": {
      version: "2.1.2",
      resolved: "https://registry.npmjs.org/ms/-/ms-2.1.2.tgz",
    },
  },
});
const pnpmLock = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      ms: {specifier: ^2.1.0, version: 2.1.3}
packages:
  ms@2.1.3: {resolution: {integrity: sha512-x}}
snapshots:
  ms@2.1.3: {}
`;
const scan = (manifest: Record<string, unknown>, extra: Record<string, string> = {}) => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "fixture",
      dependencies: { ms: "^2.1.0" },
      ...manifest,
    }),
    "package-lock.json": npmLock,
    "pnpm-lock.yaml": pnpmLock,
    ...extra,
  };
  return inspectProjectFiles(async (name) => files[name] ?? null);
};

test("with two lockfiles, the package manager package.json names is the one scanned", async () => {
  const pnpm = await scan({ packageManager: "pnpm@10.14.0+sha512.abc" });
  assert.deepEqual(pnpm.errors, []);
  assert.equal(pnpm.packageManager, "pnpm");
  assert.equal(pnpm.dependencies.find((d) => d.name === "ms")!.resolved, "2.1.3");
  assert.ok(
    pnpm.coverage.includes(
      "package.json names pnpm as the package manager, so pnpm-lock.yaml was read and package-lock.json was not.",
    ),
  );

  const npm = await scan({ devEngines: { packageManager: { name: "npm", version: "^11" } } });
  assert.equal(npm.packageManager, "npm");
  assert.equal(npm.dependencies.find((d) => d.name === "ms")!.resolved, "2.1.2");

  // The older field is the one Corepack and the package managers act on.
  const both = await scan({
    packageManager: "npm@11.7.0",
    devEngines: { packageManager: { name: "pnpm" } },
  });
  assert.equal(both.packageManager, "npm");
});

test("two lockfiles stay unscanned when package.json does not name one of them", async () => {
  for (const manifest of [
    {},
    { packageManager: "yarn@4.9.2" }, // No yarn.lock here.
    { packageManager: "pnpm-next@10.0.0" },
    { packageManager: 10 },
    { devEngines: { packageManager: [{ name: "pnpm" }, { name: "npm" }] } },
  ])
    await assert.rejects(
      scan(manifest),
      (error: Error & { status?: string }) =>
        /Multiple package-manager lockfiles exist/.test(error.message) &&
        /packageManager/.test(error.message),
      JSON.stringify(manifest),
    );
});

test("one lockfile is scanned whatever package.json names", async () => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "fixture",
      packageManager: "pnpm@10.14.0",
      dependencies: { ms: "^2.1.0" },
    }),
    "package-lock.json": npmLock,
  };
  const inputs = await inspectProjectFiles(async (name) => files[name] ?? null);
  assert.equal(inputs.packageManager, "npm");
  assert.ok(!inputs.coverage.some((line) => line.includes("names pnpm")));
});
