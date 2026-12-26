import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixPaths, inspectProjectFiles } from "../dist/adapters/projects.js";
import type { DependencyLookup } from "../dist/adapters/lookups.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";

const read = (files: Record<string, string>) => async (name: string) => files[name] ?? null;
const registry = (name: string, version: string) =>
  `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;

// app and tool are declared; app brings leaf 1.0.0 and mid, mid brings its own leaf 2.0.0, and tool
// pins leaf to 1.0.x.
const manifest = JSON.stringify({ dependencies: { app: "^1.0.0", tool: "^1.0.0" } });
const npm = {
  "package.json": manifest,
  "package-lock.json": JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { app: "^1.0.0", tool: "^1.0.0" } },
      "node_modules/app": {
        version: "1.0.0",
        resolved: registry("app", "1.0.0"),
        dependencies: { mid: "^1.0.0", leaf: "^1.0.0" },
      },
      "node_modules/mid": {
        version: "1.0.0",
        resolved: registry("mid", "1.0.0"),
        dependencies: { leaf: "^2.0.0" },
      },
      "node_modules/mid/node_modules/leaf": {
        version: "2.0.0",
        resolved: registry("leaf", "2.0.0"),
      },
      "node_modules/leaf": { version: "1.0.0", resolved: registry("leaf", "1.0.0") },
      "node_modules/tool": {
        version: "1.0.0",
        resolved: registry("tool", "1.0.0"),
        optionalDependencies: { leaf: "~1.0.0" },
      },
    },
  }),
};
const bun = {
  "package.json": manifest,
  "bun.lock": JSON.stringify({
    lockfileVersion: 1,
    workspaces: { "": { name: "fixture", dependencies: { app: "^1.0.0", tool: "^1.0.0" } } },
    packages: {
      app: ["app@1.0.0", "", { dependencies: { mid: "^1.0.0", leaf: "^1.0.0" } }, "sha512-x"],
      mid: ["mid@1.0.0", "", { dependencies: { leaf: "^2.0.0" } }, "sha512-x"],
      "mid/leaf": ["leaf@2.0.0", "", {}, "sha512-x"],
      leaf: ["leaf@1.0.0", "", {}, "sha512-x"],
      tool: ["tool@1.0.0", "", { optionalDependencies: { leaf: "~1.0.0" } }, "sha512-x"],
    },
  }),
};
const pnpm = {
  "package.json": manifest,
  "pnpm-lock.yaml": `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      app: {specifier: ^1.0.0, version: 1.0.0}
      tool: {specifier: ^1.0.0, version: 1.0.0}
packages:
  app@1.0.0: {resolution: {integrity: sha512-x}}
  tool@1.0.0: {resolution: {integrity: sha512-x}}
  mid@1.0.0: {resolution: {integrity: sha512-x}}
  leaf@1.0.0: {resolution: {integrity: sha512-x}}
  leaf@2.0.0: {resolution: {integrity: sha512-x}}
snapshots:
  app@1.0.0:
    dependencies:
      mid: 1.0.0
      leaf: 1.0.0
  tool@1.0.0:
    optionalDependencies:
      leaf: 1.0.0
  mid@1.0.0:
    dependencies:
      leaf: 2.0.0
  leaf@1.0.0: {}
  leaf@2.0.0: {}
`,
};

async function paths(files: Record<string, string>) {
  const inputs = await inspectProjectFiles(read(files));
  assert.deepEqual(inputs.errors, []);
  const full = fixPaths(inputs);
  // Where the copy ends up is checked on its own, below.
  const path = (...asked: Parameters<typeof full>) => {
    const answer = full(...asked);
    delete answer.developmentOnly;
    return answer;
  };
  const developmentOnly = (name: string, version = "1.0.0") =>
    full(copy(name, version), null).developmentOnly;
  const copy = (name: string, version: string) =>
    inputs.dependencies.find((d) => d.name === name && d.resolved === version)!;
  return { path, copy, developmentOnly };
}

for (const [manager, files] of [
  ["npm", npm],
  ["Bun", bun],
] as const)
  test(`${manager}: an indirect package names the declared packages above it and whether they accept the fix`, async () => {
    const { path, copy } = await paths(files);
    const both = { names: ["app", "tool"], total: 2 };
    // Both packages that depend on leaf 1.0.0 accept 1.0.5, so refreshing the lockfile reaches it.
    assert.deepEqual(path(copy("leaf", "1.0.0"), "1.0.5"), {
      broughtInBy: both,
      refreshReachesFix: true,
    });
    // tool stops at 1.0.x.
    assert.deepEqual(path(copy("leaf", "1.0.0"), "1.2.0"), {
      broughtInBy: both,
      refreshReachesFix: false,
    });
    assert.deepEqual(path(copy("leaf", "1.0.0"), null), { broughtInBy: both });
    // The nested copy belongs to mid, which only app brings in.
    assert.deepEqual(path(copy("leaf", "2.0.0"), "2.3.0"), {
      broughtInBy: { names: ["app"], total: 1 },
      refreshReachesFix: true,
    });
    assert.deepEqual(path(copy("leaf", "2.0.0"), "3.0.0").refreshReachesFix, false);
    assert.deepEqual(path(copy("mid", "1.0.0"), "1.0.1"), {
      broughtInBy: { names: ["app"], total: 1 },
      refreshReachesFix: true,
    });
    // A declared package has its own update command.
    assert.deepEqual(path(copy("app", "1.0.0"), "1.0.1"), {});
  });

test("pnpm: an indirect package names the declared packages above it; the lockfile records no ranges", async () => {
  const { path, copy } = await paths(pnpm);
  assert.deepEqual(path(copy("leaf", "1.0.0"), "1.0.5"), {
    broughtInBy: { names: ["app", "tool"], total: 2 },
  });
  assert.deepEqual(path(copy("leaf", "2.0.0"), "2.3.0"), {
    broughtInBy: { names: ["app"], total: 1 },
  });
  assert.deepEqual(path(copy("app", "1.0.0"), "1.0.1"), {});
});

const lockEntry = (name: string, dependencies: Record<string, string> = {}) => [
  `node_modules/${name}`,
  { version: "1.0.0", resolved: registry(name, "1.0.0"), dependencies },
];

test("a package reached only from development dependencies is development-only", async () => {
  const declared = { dependencies: { app: "^1.0.0" }, devDependencies: { tester: "^1.0.0" } };
  const project = (appNeeds: Record<string, string>) => ({
    "package.json": JSON.stringify(declared),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: Object.fromEntries([
        ["", declared],
        lockEntry("app", appNeeds),
        lockEntry("tester", { helper: "^1.0.0", shared: "^1.0.0" }),
        lockEntry("helper"),
        lockEntry("shared"),
      ]),
    }),
  });
  const { developmentOnly } = await paths(project({ shared: "^1.0.0" }));
  assert.equal(developmentOnly("helper"), true);
  assert.equal(developmentOnly("tester"), true);
  // app is shipped and needs it too.
  assert.equal(developmentOnly("shared"), false);
  assert.equal(developmentOnly("app"), false);
  // A development dependency that a shipped package also needs is shipped, with all below it.
  const shipped = await paths(project({ tester: "^1.0.0" }));
  assert.equal(shipped.developmentOnly("tester"), false);
  assert.equal(shipped.developmentOnly("helper"), false);
});

test("a package one workspace ships and another only develops with is not development-only", async () => {
  const { developmentOnly } = await paths({
    "package.json": JSON.stringify({ devDependencies: { tool: "^1.0.0", lint: "^1.0.0" } }),
    "packages/a/package.json": JSON.stringify({ dependencies: { tool: "^1.0.0" } }),
    "pnpm-lock.yaml": `lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      tool: {specifier: ^1.0.0, version: 1.0.0}
      lint: {specifier: ^1.0.0, version: 1.0.0}
  packages/a:
    dependencies:
      tool: {specifier: ^1.0.0, version: 1.0.0}
packages:
  tool@1.0.0: {resolution: {integrity: sha512-x}}
  lint@1.0.0: {resolution: {integrity: sha512-x}}
  leaf@1.0.0: {resolution: {integrity: sha512-x}}
  rule@1.0.0: {resolution: {integrity: sha512-x}}
snapshots:
  tool@1.0.0:
    dependencies:
      leaf: 1.0.0
  lint@1.0.0:
    dependencies:
      rule: 1.0.0
  leaf@1.0.0: {}
  rule@1.0.0: {}
`,
  });
  // Whichever workspace's record is asked about.
  assert.equal(developmentOnly("tool"), false);
  assert.equal(developmentOnly("leaf"), false);
  assert.equal(developmentOnly("lint"), true);
  assert.equal(developmentOnly("rule"), true);
});

test("more than five declared packages above an indirect one are counted, and five are named", async () => {
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  const declared = Object.fromEntries(names.map((name) => [name, "^1.0.0"]));
  const { path, copy } = await paths({
    "package.json": JSON.stringify({ dependencies: declared }),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: declared },
        ...Object.fromEntries(
          names.map((name) => [
            `node_modules/${name}`,
            { version: "1.0.0", resolved: registry(name, "1.0.0"), dependencies: { leaf: "*" } },
          ]),
        ),
        "node_modules/leaf": { version: "1.0.0", resolved: registry("leaf", "1.0.0") },
      },
    }),
  });
  assert.deepEqual(path(copy("leaf", "1.0.0"), "1.0.1"), {
    broughtInBy: { names: ["a", "b", "c", "d", "e"], total: 7 },
    refreshReachesFix: true,
  });
});

test("a range that is not a version range leaves the refresh answer unknown", async () => {
  const { path, copy } = await paths({
    "package.json": JSON.stringify({ dependencies: { app: "^1.0.0" } }),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { app: "^1.0.0" } },
        "node_modules/app": {
          version: "1.0.0",
          resolved: registry("app", "1.0.0"),
          dependencies: { leaf: "github:owner/leaf" },
        },
        "node_modules/leaf": { version: "1.0.0", resolved: registry("leaf", "1.0.0") },
      },
    }),
  });
  assert.deepEqual(path(copy("leaf", "1.0.0"), "1.0.1"), {
    broughtInBy: { names: ["app"], total: 1 },
  });
});

test("an advisory finding in an indirect package carries its fix path; one in a declared package does not", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-fix-path-"));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot);
  for (const [name, text] of Object.entries(npm)) await writeFile(join(projectRoot, name), text);
  const advisory = (fixed: string) => [
    {
      id: "GHSA-fixture",
      summary: "Fixture advisory",
      severity: "high" as const,
      fixed,
      url: "https://osv.dev/vulnerability/GHSA-fixture",
    },
  ];
  const lookup: DependencyLookup = async (dependencies) => {
    const affected = dependencies.filter((d) => d.name === "leaf" || d.name === "app");
    return {
      dependencies: dependencies.map((d) => ({
        ...d,
        versionStatus: d.role === "transitive" ? "unsupported" : "checked",
        advisoryStatus: "checked",
        advisoryIds: affected.includes(d) ? ["GHSA-fixture"] : [],
      })),
      advisories: new Map(
        affected.map((d) => [d.id, advisory(d.resolved === "2.0.0" ? "3.0.0" : "1.0.5")]),
      ),
      coverage: [],
      errors: [],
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
  coordinator.requestScan({ target: "projects", projectId: project.id });
  const deadline = Date.now() + 6000;
  const findings = () => coordinator.snapshot().findings.filter((f) => f.kind === "advisory");
  while (findings().length < 3) {
    assert.ok(Date.now() < deadline, "Timed out waiting for the scan.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const found = (name: string, version: string) => {
    const { broughtInBy, refreshReachesFix, developmentOnly } = findings().find(
      (f) => f.name === name && f.installedVersion === version,
    )!;
    assert.equal(developmentOnly, false, `${name} is shipped`);
    return { broughtInBy, refreshReachesFix };
  };
  assert.deepEqual(found("leaf", "1.0.0"), {
    broughtInBy: { names: ["app", "tool"], total: 2 },
    refreshReachesFix: true,
  });
  assert.deepEqual(found("leaf", "2.0.0"), {
    broughtInBy: { names: ["app"], total: 1 },
    refreshReachesFix: false,
  });
  assert.deepEqual(found("app", "1.0.0"), {
    broughtInBy: undefined,
    refreshReachesFix: undefined,
  });
});

test("many workspaces sharing one lockfile node keep exact roles, aliases, and transitive fix paths", async () => {
  const workspaceCount = 40;
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ devDependencies: { "alias-root": "npm:shared@^1.0.0" } }),
  };
  const importers: string[] = [
    "  .:",
    "    devDependencies:",
    "      alias-root: {specifier: 'npm:shared@^1.0.0', version: shared@1.0.0}",
  ];
  for (let i = 0; i < workspaceCount; i++) {
    const dir = `packages/w${i}`;
    // Workspace 25 ships the package under its own alias; all others are devDependencies.
    const section = i === 25 ? "dependencies" : "devDependencies";
    const depName = i === 25 ? "alias-shipped" : "shared";
    const spec = i === 25 ? "npm:shared@^1.0.0" : "^1.0.0";
    files[`${dir}/package.json`] = JSON.stringify({ [section]: { [depName]: spec } });
    importers.push(
      `  ${dir}:`,
      `    ${section}:`,
      `      ${depName}: {specifier: '${spec}', version: ${i === 25 ? "shared@1.0.0" : "1.0.0"}}`,
    );
  }
  files["pnpm-lock.yaml"] = `lockfileVersion: '9.0'
importers:
${importers.join("\n")}
packages:
  shared@1.0.0: {resolution: {integrity: sha512-x}}
  leaf@1.0.0: {resolution: {integrity: sha512-x}}
snapshots:
  shared@1.0.0:
    dependencies:
      leaf: 1.0.0
  leaf@1.0.0: {}
`;
  const inputs = await inspectProjectFiles(async (name) => files[name] ?? null);
  const full = fixPaths(inputs);
  const leaf = inputs.dependencies.find((d) => d.packageName === "leaf")!;
  assert.deepEqual(full(leaf, null), {
    developmentOnly: false,
    broughtInBy: { names: ["alias-root", "alias-shipped", "shared"], total: 3 },
  });
  for (const dep of inputs.dependencies.filter((d) => d.packageName === "shared")) {
    assert.deepEqual(full(dep, null), { developmentOnly: false });
  }
});
