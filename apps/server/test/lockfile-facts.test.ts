import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectProjectFiles } from "../dist/adapters/projects.js";
import type { DependencyLookup } from "../dist/adapters/lookups.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";

const read = (files: Record<string, string>) => async (name: string) => files[name] ?? null;
const registry = (name: string, version: string) =>
  `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
const manifest = JSON.stringify({ dependencies: { app: "^1.0.0" } });
const facts = (inputs: Awaited<ReturnType<typeof inspectProjectFiles>>, name: string) => {
  const { deprecated, installScript, license } = inputs.dependencies.find((d) => d.name === name)!;
  return { deprecated, installScript, license };
};

// app is declared and brings in leaf, odd and plain.
const npm = {
  "package.json": manifest,
  "package-lock.json": JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { app: "^1.0.0" } },
      "node_modules/app": {
        version: "1.0.0",
        resolved: registry("app", "1.0.0"),
        license: "MIT",
        // Publisher text: hidden characters and line breaks do not reach the page.
        deprecated: "Use other-app.\u202E\nReally.",
        dependencies: { leaf: "^1.0.0", odd: "^1.0.0", plain: "^1.0.0" },
      },
      "node_modules/leaf": {
        version: "1.0.0",
        resolved: registry("leaf", "1.0.0"),
        license: "ISC",
        hasInstallScript: true,
      },
      "node_modules/odd": {
        version: "1.0.0",
        resolved: "https://user:secret@evil.example/odd/-/odd-1.0.0.tgz",
        // Not the shapes npm writes: left out, not guessed at.
        license: { type: "MIT" },
        hasInstallScript: "yes",
        deprecated: false,
      },
      "node_modules/plain": {
        version: "1.0.0",
        resolved: "http://registry.npmjs.org/plain/-/plain-1.0.0.tgz",
      },
    },
  }),
};

test("an npm lockfile gives every package's deprecation, install script and license, indirect ones included", async () => {
  const inputs = await inspectProjectFiles(read(npm));
  assert.deepEqual(inputs.errors, []);
  assert.deepEqual(facts(inputs, "app"), {
    deprecated: "Use other-app. Really.",
    installScript: undefined,
    license: "MIT",
  });
  assert.deepEqual(facts(inputs, "leaf"), {
    deprecated: undefined,
    installScript: true,
    license: "ISC",
  });
  assert.deepEqual(facts(inputs, "odd"), {
    deprecated: undefined,
    installScript: undefined,
    license: undefined,
  });
  assert.equal("license" in inputs.dependencies.find((d) => d.name === "odd")!, false);
  assert.ok(
    inputs.coverage.includes(
      "Lockfile facts for every package: deprecation, install scripts and license (1 deprecated, 1 with an install script).",
    ),
  );
});

test("a download address outside the public npm registry is named by host, without what the address carries", async () => {
  const inputs = await inspectProjectFiles(read(npm));
  const note = inputs.coverage.find((line) => line.includes("outside the public npm registry"));
  assert.equal(
    note,
    "2 packages are downloaded from outside the public npm registry (evil.example, http://registry.npmjs.org). They are not checked; make sure each address is one you expect.",
  );
  assert.ok(!inputs.coverage.join(" ").includes("secret"), "Credentials in an address stay out");
  const clean = await inspectProjectFiles(
    read({
      "package.json": manifest,
      "package-lock.json": JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { app: "^1.0.0" } },
          "node_modules/app": { version: "1.0.0", resolved: registry("app", "1.0.0") },
        },
      }),
    }),
  );
  assert.ok(!clean.coverage.some((line) => line.includes("outside the public npm registry")));
});

test("a pnpm lockfile gives deprecation only, and says what it does not record", async () => {
  const inputs = await inspectProjectFiles(
    read({
      "package.json": manifest,
      "pnpm-lock.yaml": `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      app: {specifier: ^1.0.0, version: 1.0.0}
packages:
  app@1.0.0: {resolution: {integrity: sha512-x}}
  leaf@1.0.0:
    resolution: {integrity: sha512-x, tarball: 'https://npm.corp.example/leaf-1.0.0.tgz'}
    deprecated: Old versions of leaf are not supported.
snapshots:
  app@1.0.0:
    dependencies:
      leaf: 1.0.0
  leaf@1.0.0: {}
`,
    }),
  );
  assert.deepEqual(inputs.errors, []);
  assert.deepEqual(facts(inputs, "leaf"), {
    deprecated: "Old versions of leaf are not supported.",
    installScript: undefined,
    license: undefined,
  });
  assert.equal(facts(inputs, "app").deprecated, undefined);
  assert.ok(
    inputs.coverage.includes(
      "Lockfile facts for every package: deprecation (1 deprecated). pnpm's lockfile records no install scripts or licenses.",
    ),
  );
  assert.ok(
    inputs.coverage.includes(
      "1 package is downloaded from outside the public npm registry (npm.corp.example). It is not checked; make sure the address is one you expect.",
    ),
  );
});

test("a Bun lockfile records none of these facts, and coverage says so", async () => {
  const inputs = await inspectProjectFiles(
    read({
      "package.json": manifest,
      "bun.lock": JSON.stringify({
        lockfileVersion: 1,
        workspaces: { "": { name: "fixture", dependencies: { app: "^1.0.0" } } },
        packages: {
          app: ["app@1.0.0", "", { dependencies: { leaf: "^1.0.0" } }, "sha512-x"],
          leaf: ["leaf@1.0.0", "", {}, "sha512-x"],
        },
      }),
    }),
  );
  assert.deepEqual(inputs.errors, []);
  assert.ok(
    inputs.coverage.includes(
      "Bun's lockfile records no deprecation, install script or license for its packages; those are unknown here.",
    ),
  );
  for (const record of inputs.dependencies)
    assert.deepEqual(
      ["deprecated" in record, "installScript" in record, "license" in record],
      [false, false, false],
    );
});

test("the lockfile's facts stay on the project's dependency records after a scan, and the API sends them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "versionstead-lockfile-facts-"));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });
  for (const [name, text] of Object.entries(npm)) await writeFile(join(projectRoot, name), text);
  const lookup: DependencyLookup = async (dependencies) => ({
    dependencies: dependencies.map((d) => ({
      ...d,
      versionStatus: "checked",
      advisoryStatus: "checked",
    })),
    versionChecked: new Set(dependencies.map((d) => d.id)),
    advisories: new Map(),
    coverage: [],
    errors: [],
  });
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
  coordinator.requestScan({ target: "projects", projectId: project.id });
  const deadline = Date.now() + 6000;
  while (coordinator.snapshot().projects[0].evidence.lastSuccess === null) {
    assert.ok(Date.now() < deadline, "Timed out waiting for the scan.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const sent = JSON.parse(coordinator.snapshotJson()).projects[0];
  const leaf = sent.dependencies.find((d) => d.name === "leaf");
  assert.deepEqual([leaf.installScript, leaf.license, leaf.role], [true, "ISC", "transitive"]);
  assert.equal(
    sent.dependencies.find((d) => d.name === "app").deprecated,
    "Use other-app. Really.",
  );
  assert.ok(
    sent.evidence.coverage.some((line) => line.startsWith("Lockfile facts for every package")),
  );
});
