import assert from "node:assert/strict";
import test from "node:test";
import { inspectProjectFiles } from "../dist/adapters/projects.js";

const tooManyPackages =
  "The project has more than 10,000 packages; only the first 10,000 were checked.";
const tooManyWorkspaces =
  "The project has more than 100 workspaces; only the first 100 were read, and the others' own dependencies are checked as indirect packages.";
const names = (count: number) => Array.from({ length: count }, (_, i) => `pkg-${i}`);
const scan = (files: Record<string, string>) =>
  inspectProjectFiles(async (name) => files[name] ?? null);
const manifest = (dependencies: Record<string, string> = { "pkg-0": "^1.0.0" }) =>
  JSON.stringify({ name: "fixture", dependencies });

// 10,050 packages, the first of them declared by the root.
const large: Record<string, Record<string, string>> = {
  "npm version 3": {
    "package.json": manifest(),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture", dependencies: { "pkg-0": "^1.0.0" } },
        ...Object.fromEntries(names(10050).map((n) => [`node_modules/${n}`, { version: "1.0.0" }])),
      },
    }),
  },
  "npm version 1": {
    "package.json": manifest(),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 1,
      dependencies: Object.fromEntries(names(10050).map((n) => [n, { version: "1.0.0" }])),
    }),
  },
  "pnpm 9.0": {
    "package.json": manifest(),
    "pnpm-lock.yaml": `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      pkg-0: {specifier: ^1.0.0, version: 1.0.0}
packages:
${names(10050)
  .map((n) => `  ${n}@1.0.0: {resolution: {integrity: sha512-x}}`)
  .join("\n")}
snapshots:
${names(10050)
  .map((n) => `  ${n}@1.0.0: {}`)
  .join("\n")}
`,
  },
  "pnpm 6.0": {
    "package.json": manifest(),
    "pnpm-lock.yaml": `lockfileVersion: '6.0'
dependencies:
  pkg-0: {specifier: ^1.0.0, version: 1.0.0}
packages:
${names(10050)
  .map((n) => `  /${n}@1.0.0: {resolution: {integrity: sha512-x}}`)
  .join("\n")}
`,
  },
  Bun: {
    "package.json": manifest(),
    "bun.lock": JSON.stringify({
      lockfileVersion: 1,
      workspaces: { "": { name: "fixture", dependencies: { "pkg-0": "^1.0.0" } } },
      packages: Object.fromEntries(
        names(10050).map((n) => [n, [`${n}@1.0.0`, "", {}, "sha512-x"]]),
      ),
    }),
  },
  "Yarn 1": {
    "package.json": manifest(),
    "yarn.lock": `# yarn lockfile v1\n\n\n${names(10050)
      .map(
        (n) =>
          `${n}@^1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/${n}/-/${n}-1.0.0.tgz#abc"\n  integrity sha512-x==\n`,
      )
      .join("\n")}`,
  },
};

for (const [format, files] of Object.entries(large))
  test(`${format}: a project over 10,000 packages is checked up to the limit and says the rest was not`, async () => {
    const inputs = await scan(files);
    assert.deepEqual(inputs.errors, [tooManyPackages]);
    assert.equal(inputs.dependencies.length, 10000);
    const declared = inputs.dependencies.filter((d) => d.role !== "transitive");
    assert.deepEqual(
      declared.map((d) => [d.name, d.resolved, d.advisoryStatus]),
      [["pkg-0", "1.0.0", "not-checked"]],
    );
  });

test("a project at the limit is complete", async () => {
  const lock = JSON.parse(large["npm version 3"]!["package-lock.json"]!);
  for (const name of names(10050).slice(10000)) delete lock.packages[`node_modules/${name}`];
  const inputs = await scan({
    "package.json": manifest(),
    "package-lock.json": JSON.stringify(lock),
  });
  assert.deepEqual(inputs.errors, []);
  assert.equal(inputs.dependencies.length, 10000);
});

// 105 workspaces beside the root, each declaring its own package.
const folders = Array.from({ length: 105 }, (_, i) => `packages/w${String(i).padStart(3, "0")}`);
const workspaceManifests = Object.fromEntries(
  folders.map((folder, i) => [
    `${folder}/package.json`,
    JSON.stringify({ name: `w${i}`, version: "1.0.0", dependencies: { [`pkg-${i}`]: "^1.0.0" } }),
  ]),
);
const wide: Record<string, Record<string, string>> = {
  npm: {
    "package.json": manifest({}),
    ...workspaceManifests,
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture" },
        ...Object.fromEntries(
          folders.map((folder, i) => [
            folder,
            { name: `w${i}`, version: "1.0.0", dependencies: { [`pkg-${i}`]: "^1.0.0" } },
          ]),
        ),
        ...Object.fromEntries(names(105).map((n) => [`node_modules/${n}`, { version: "1.0.0" }])),
      },
    }),
  },
  pnpm: {
    "package.json": manifest({}),
    ...workspaceManifests,
    "pnpm-lock.yaml": `lockfileVersion: '9.0'
importers:
  .: {}
${folders
  .map(
    (folder, i) =>
      `  ${folder}:\n    dependencies:\n      pkg-${i}: {specifier: ^1.0.0, version: 1.0.0}`,
  )
  .join("\n")}
packages:
${names(105)
  .map((n) => `  ${n}@1.0.0: {resolution: {integrity: sha512-x}}`)
  .join("\n")}
snapshots:
${names(105)
  .map((n) => `  ${n}@1.0.0: {}`)
  .join("\n")}
`,
  },
  Bun: {
    "package.json": manifest({}),
    ...workspaceManifests,
    "bun.lock": JSON.stringify({
      lockfileVersion: 1,
      workspaces: {
        "": { name: "fixture" },
        ...Object.fromEntries(
          folders.map((folder, i) => [
            folder,
            { name: `w${i}`, version: "1.0.0", dependencies: { [`pkg-${i}`]: "^1.0.0" } },
          ]),
        ),
      },
      packages: Object.fromEntries(names(105).map((n) => [n, [`${n}@1.0.0`, "", {}, "sha512-x"]])),
    }),
  },
  "modern Yarn": {
    "package.json": manifest({}),
    ...workspaceManifests,
    "yarn.lock": `__metadata:
  version: 8
  cacheKey: 10c0

"fixture@workspace:.":
  version: 0.0.0-use.local
  resolution: "fixture@workspace:."
  languageName: unknown
  linkType: soft

${folders
  .map(
    (folder, i) =>
      `"w${i}@workspace:${folder}":\n  version: 0.0.0-use.local\n  resolution: "w${i}@workspace:${folder}"\n  dependencies:\n    pkg-${i}: "npm:^1.0.0"\n  languageName: unknown\n  linkType: soft\n`,
  )
  .join("\n")}
${names(105)
  .map(
    (n) =>
      `"${n}@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "${n}@npm:1.0.0"\n  checksum: 10c0/abc\n  languageName: node\n  linkType: hard\n`,
  )
  .join("\n")}`,
  },
};

for (const [manager, files] of Object.entries(wide))
  test(`${manager}: a project over 100 workspaces has the first 100 read and says the rest was not`, async () => {
    const inputs = await scan(files);
    assert.deepEqual(inputs.errors, [tooManyWorkspaces]);
    // The root and the first 99 folders are read as workspaces; every package is still checked.
    const declared = inputs.dependencies.filter((d) => d.role !== "transitive");
    assert.equal(declared.filter((d) => d.origin === "registry").length, 99);
    assert.equal(new Set(declared.map((d) => d.importer)).size, 99);
    const packages = inputs.dependencies.filter((d) => d.origin === "registry");
    assert.equal(new Set(packages.map((d) => d.name)).size, 105);
    assert.ok(packages.every((d) => d.advisoryStatus === "not-checked"));
  });
