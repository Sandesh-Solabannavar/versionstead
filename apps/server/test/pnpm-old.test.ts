import assert from "node:assert/strict";
import test from "node:test";
import { fixPaths, inspectProjectFiles } from "../dist/adapters/projects.js";

// Written on 2026-12-25 by pnpm 7.33.7 (format 5.4) and pnpm 8.15.9 (format 6.0) for the same
// workspace and the same single project; hashes shortened.
const workspace54 = `lockfileVersion: 5.4

importers:

  .:
    specifiers:
      '@types/node': ^20.0.0
      alias-ms: npm:ms@2.1.1
      chalk: ^4.0.0
      debug: 2.6.9
      gitms: github:vercel/ms#2.1.3
      lib: workspace:*
      local: file:./local
      ms: ^2.1.0
      react: ^18.2.0
      semver: ^6.0.0
      use-sync-external-store: ^1.2.0
    dependencies:
      alias-ms: /ms/2.1.1
      debug: 2.6.9
      gitms: github.com/vercel/ms/1c6264b795492e8fdecbc82cb8802fcfbfc08d26
      lib: link:packages/lib
      local: file:local
      ms: 2.1.3
      react: 18.3.1
      use-sync-external-store: 1.7.0_react@18.3.1
    optionalDependencies:
      semver: 6.3.2
    devDependencies:
      '@types/node': 20.19.43
      chalk: 4.1.2

  packages/lib:
    specifiers:
      ms: 2.0.0
      semver: ^7.5.0
    dependencies:
      ms: 2.0.0
      semver: 7.8.6

packages:

  /@types/node/20.19.43:
    resolution: {integrity: sha512-6oYBAi5ikg4P==}
    dependencies:
      undici-types: 6.21.0
    dev: true

  /ansi-styles/4.3.0:
    resolution: {integrity: sha512-zbB9rCJAT1rb==}
    engines: {node: '>=8'}
    dependencies:
      color-convert: 2.0.1
    dev: true

  /chalk/4.1.2:
    resolution: {integrity: sha512-oKnbhFyRIXpU==}
    engines: {node: '>=10'}
    dependencies:
      ansi-styles: 4.3.0
      supports-color: 7.2.0
    dev: true

  /color-convert/2.0.1:
    resolution: {integrity: sha512-RRECPsj7iu/x==}
    engines: {node: '>=7.0.0'}
    dependencies:
      color-name: 1.1.4
    dev: true

  /color-name/1.1.4:
    resolution: {integrity: sha512-dOy+3AuW3a2w==}
    dev: true

  /debug/2.6.9:
    resolution: {integrity: sha512-bC7ElrdJaJnP==}
    peerDependencies:
      supports-color: '*'
    peerDependenciesMeta:
      supports-color:
        optional: true
    dependencies:
      ms: 2.0.0
    dev: false

  /has-flag/4.0.0:
    resolution: {integrity: sha512-EykJT/Q1KjTW==}
    engines: {node: '>=8'}
    dev: true

  /js-tokens/4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUz==}
    dev: false

  /loose-envify/1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhr==}
    hasBin: true
    dependencies:
      js-tokens: 4.0.0
    dev: false

  /ms/2.0.0:
    resolution: {integrity: sha512-Tpp60P6IUJDT==}
    dev: false

  /ms/2.1.1:
    resolution: {integrity: sha512-tgp+dl5cGk28==}
    dev: false

  /ms/2.1.3:
    resolution: {integrity: sha512-6FlzubTLZG3J==}
    dev: false

  /react/18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0K==}
    engines: {node: '>=0.10.0'}
    dependencies:
      loose-envify: 1.4.0
    dev: false

  /semver/6.3.2:
    resolution: {integrity: sha512-GYrCADwpu6yV==}
    hasBin: true
    requiresBuild: true
    dev: false
    optional: true

  /semver/7.8.6:
    resolution: {integrity: sha512-9lpSSU4Mly3m==}
    engines: {node: '>=10'}
    hasBin: true
    dev: false

  /supports-color/7.2.0:
    resolution: {integrity: sha512-qpCAvRl9stuO==}
    engines: {node: '>=8'}
    dependencies:
      has-flag: 4.0.0
    dev: true

  /undici-types/6.21.0:
    resolution: {integrity: sha512-iwDZqg0QAGrg==}
    dev: true

  /use-sync-external-store/1.7.0_react@18.3.1:
    resolution: {integrity: sha512-6L+EeigHMQhd==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0
    dependencies:
      react: 18.3.1
    dev: false

  file:local:
    resolution: {directory: local, type: directory}
    name: local
    version: 0.1.0
    dev: false

  github.com/vercel/ms/1c6264b795492e8fdecbc82cb8802fcfbfc08d26:
    resolution: {tarball: https://codeload.github.com/vercel/ms/tar.gz/1c6264b795492e8fdecbc82cb8802fcfbfc08d26}
    name: ms
    version: 2.1.3
    dev: false
`;
const workspace60 = `lockfileVersion: '6.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      alias-ms:
        specifier: npm:ms@2.1.1
        version: /ms@2.1.1
      debug:
        specifier: 2.6.9
        version: 2.6.9
      gitms:
        specifier: github:vercel/ms#2.1.3
        version: github.com/vercel/ms/1c6264b795492e8fdecbc82cb8802fcfbfc08d26
      lib:
        specifier: workspace:*
        version: link:packages/lib
      local:
        specifier: file:./local
        version: file:local
      ms:
        specifier: ^2.1.0
        version: 2.1.3
      react:
        specifier: ^18.2.0
        version: 18.3.1
      use-sync-external-store:
        specifier: ^1.2.0
        version: 1.7.0(react@18.3.1)
    optionalDependencies:
      semver:
        specifier: ^6.0.0
        version: 6.3.2
    devDependencies:
      '@types/node':
        specifier: ^20.0.0
        version: 20.19.43
      chalk:
        specifier: ^4.0.0
        version: 4.1.2

  packages/lib:
    dependencies:
      ms:
        specifier: 2.0.0
        version: 2.0.0
      semver:
        specifier: ^7.5.0
        version: 7.8.6

packages:

  /@types/node@20.19.43:
    resolution: {integrity: sha512-6oYBAi5ikg4P==}
    dependencies:
      undici-types: 6.21.0
    dev: true

  /ansi-styles@4.3.0:
    resolution: {integrity: sha512-zbB9rCJAT1rb==}
    engines: {node: '>=8'}
    dependencies:
      color-convert: 2.0.1
    dev: true

  /chalk@4.1.2:
    resolution: {integrity: sha512-oKnbhFyRIXpU==}
    engines: {node: '>=10'}
    dependencies:
      ansi-styles: 4.3.0
      supports-color: 7.2.0
    dev: true

  /color-convert@2.0.1:
    resolution: {integrity: sha512-RRECPsj7iu/x==}
    engines: {node: '>=7.0.0'}
    dependencies:
      color-name: 1.1.4
    dev: true

  /color-name@1.1.4:
    resolution: {integrity: sha512-dOy+3AuW3a2w==}
    dev: true

  /debug@2.6.9:
    resolution: {integrity: sha512-bC7ElrdJaJnP==}
    peerDependencies:
      supports-color: '*'
    peerDependenciesMeta:
      supports-color:
        optional: true
    dependencies:
      ms: 2.0.0
    dev: false

  /has-flag@4.0.0:
    resolution: {integrity: sha512-EykJT/Q1KjTW==}
    engines: {node: '>=8'}
    dev: true

  /js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUz==}
    dev: false

  /loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhr==}
    hasBin: true
    dependencies:
      js-tokens: 4.0.0
    dev: false

  /ms@2.0.0:
    resolution: {integrity: sha512-Tpp60P6IUJDT==}
    dev: false

  /ms@2.1.1:
    resolution: {integrity: sha512-tgp+dl5cGk28==}
    dev: false

  /ms@2.1.3:
    resolution: {integrity: sha512-6FlzubTLZG3J==}
    dev: false

  /react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0K==}
    engines: {node: '>=0.10.0'}
    dependencies:
      loose-envify: 1.4.0
    dev: false

  /semver@6.3.2:
    resolution: {integrity: sha512-GYrCADwpu6yV==}
    hasBin: true
    requiresBuild: true
    dev: false
    optional: true

  /semver@7.8.6:
    resolution: {integrity: sha512-9lpSSU4Mly3m==}
    engines: {node: '>=10'}
    hasBin: true
    dev: false

  /supports-color@7.2.0:
    resolution: {integrity: sha512-qpCAvRl9stuO==}
    engines: {node: '>=8'}
    dependencies:
      has-flag: 4.0.0
    dev: true

  /undici-types@6.21.0:
    resolution: {integrity: sha512-iwDZqg0QAGrg==}
    dev: true

  /use-sync-external-store@1.7.0(react@18.3.1):
    resolution: {integrity: sha512-6L+EeigHMQhd==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0
    dependencies:
      react: 18.3.1
    dev: false

  file:local:
    resolution: {directory: local, type: directory}
    name: local
    dev: false

  github.com/vercel/ms/1c6264b795492e8fdecbc82cb8802fcfbfc08d26:
    resolution: {tarball: https://codeload.github.com/vercel/ms/tar.gz/1c6264b795492e8fdecbc82cb8802fcfbfc08d26}
    name: ms
    version: 2.1.3
    dev: false
`;
const single54 = `lockfileVersion: 5.4

specifiers:
  alias-ms: npm:ms@2.1.1
  chalk: ^4.0.0
  ms: ^2.1.0
  react: ^18.2.0
  use-sync-external-store: ^1.2.0

dependencies:
  alias-ms: /ms/2.1.1
  ms: 2.1.3
  react: 18.3.1
  use-sync-external-store: 1.7.0_react@18.3.1

devDependencies:
  chalk: 4.1.2

packages:

  /ansi-styles/4.3.0:
    resolution: {integrity: sha512-zbB9rCJAT1rb==}
    engines: {node: '>=8'}
    dependencies:
      color-convert: 2.0.1
    dev: true

  /chalk/4.1.2:
    resolution: {integrity: sha512-oKnbhFyRIXpU==}
    engines: {node: '>=10'}
    dependencies:
      ansi-styles: 4.3.0
      supports-color: 7.2.0
    dev: true

  /color-convert/2.0.1:
    resolution: {integrity: sha512-RRECPsj7iu/x==}
    engines: {node: '>=7.0.0'}
    dependencies:
      color-name: 1.1.4
    dev: true

  /color-name/1.1.4:
    resolution: {integrity: sha512-dOy+3AuW3a2w==}
    dev: true

  /has-flag/4.0.0:
    resolution: {integrity: sha512-EykJT/Q1KjTW==}
    engines: {node: '>=8'}
    dev: true

  /js-tokens/4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUz==}
    dev: false

  /loose-envify/1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhr==}
    hasBin: true
    dependencies:
      js-tokens: 4.0.0
    dev: false

  /ms/2.1.1:
    resolution: {integrity: sha512-tgp+dl5cGk28==}
    dev: false

  /ms/2.1.3:
    resolution: {integrity: sha512-6FlzubTLZG3J==}
    dev: false

  /react/18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0K==}
    engines: {node: '>=0.10.0'}
    dependencies:
      loose-envify: 1.4.0
    dev: false

  /supports-color/7.2.0:
    resolution: {integrity: sha512-qpCAvRl9stuO==}
    engines: {node: '>=8'}
    dependencies:
      has-flag: 4.0.0
    dev: true

  /use-sync-external-store/1.7.0_react@18.3.1:
    resolution: {integrity: sha512-6L+EeigHMQhd==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0
    dependencies:
      react: 18.3.1
    dev: false
`;
const single60 = `lockfileVersion: '6.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

dependencies:
  alias-ms:
    specifier: npm:ms@2.1.1
    version: /ms@2.1.1
  ms:
    specifier: ^2.1.0
    version: 2.1.3
  react:
    specifier: ^18.2.0
    version: 18.3.1
  use-sync-external-store:
    specifier: ^1.2.0
    version: 1.7.0(react@18.3.1)

devDependencies:
  chalk:
    specifier: ^4.0.0
    version: 4.1.2

packages:

  /ansi-styles@4.3.0:
    resolution: {integrity: sha512-zbB9rCJAT1rb==}
    engines: {node: '>=8'}
    dependencies:
      color-convert: 2.0.1
    dev: true

  /chalk@4.1.2:
    resolution: {integrity: sha512-oKnbhFyRIXpU==}
    engines: {node: '>=10'}
    dependencies:
      ansi-styles: 4.3.0
      supports-color: 7.2.0
    dev: true

  /color-convert@2.0.1:
    resolution: {integrity: sha512-RRECPsj7iu/x==}
    engines: {node: '>=7.0.0'}
    dependencies:
      color-name: 1.1.4
    dev: true

  /color-name@1.1.4:
    resolution: {integrity: sha512-dOy+3AuW3a2w==}
    dev: true

  /has-flag@4.0.0:
    resolution: {integrity: sha512-EykJT/Q1KjTW==}
    engines: {node: '>=8'}
    dev: true

  /js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUz==}
    dev: false

  /loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhr==}
    hasBin: true
    dependencies:
      js-tokens: 4.0.0
    dev: false

  /ms@2.1.1:
    resolution: {integrity: sha512-tgp+dl5cGk28==}
    dev: false

  /ms@2.1.3:
    resolution: {integrity: sha512-6FlzubTLZG3J==}
    dev: false

  /react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0K==}
    engines: {node: '>=0.10.0'}
    dependencies:
      loose-envify: 1.4.0
    dev: false

  /supports-color@7.2.0:
    resolution: {integrity: sha512-qpCAvRl9stuO==}
    engines: {node: '>=8'}
    dependencies:
      has-flag: 4.0.0
    dev: true

  /use-sync-external-store@1.7.0(react@18.3.1):
    resolution: {integrity: sha512-6L+EeigHMQhd==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0
    dependencies:
      react: 18.3.1
    dev: false
`;

const root = {
  name: "fx",
  version: "1.0.0",
  private: true,
  dependencies: {
    ms: "^2.1.0",
    "alias-ms": "npm:ms@2.1.1",
    debug: "2.6.9",
    react: "^18.2.0",
    "use-sync-external-store": "^1.2.0",
    lib: "workspace:*",
    local: "file:./local",
    gitms: "github:vercel/ms#2.1.3",
  },
  devDependencies: { chalk: "^4.0.0", "@types/node": "^20.0.0" },
  optionalDependencies: { semver: "^6.0.0" },
};
const lib = { name: "lib", version: "1.0.0", dependencies: { ms: "2.0.0", semver: "^7.5.0" } };
const one = {
  name: "one",
  version: "1.0.0",
  dependencies: {
    ms: "^2.1.0",
    "alias-ms": "npm:ms@2.1.1",
    react: "^18.2.0",
    "use-sync-external-store": "^1.2.0",
  },
  devDependencies: { chalk: "^4.0.0" },
};
const scan = (lockfile: string, manifest: unknown = root) => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify(manifest),
    "packages/lib/package.json": JSON.stringify(lib),
    "pnpm-lock.yaml": lockfile,
  };
  return inspectProjectFiles(async (name) => files[name] ?? null);
};
const git = "github.com/vercel/ms/1c6264b795492e8fdecbc82cb8802fcfbfc08d26";

for (const [format, lockfile] of [
  ["5.4", workspace54],
  ["6.0", workspace60],
] as const)
  test(`a pnpm ${format} workspace lockfile gives each workspace's packages and the ones beneath them`, async () => {
    const inputs = await scan(lockfile);
    assert.deepEqual(inputs.errors, []);
    assert.equal(inputs.packageManager, "pnpm");
    assert.equal(inputs.pnpmWorkspace, true);
    assert.deepEqual(
      inputs.dependencies
        .filter((d) => d.role !== "transitive")
        .map((d) => [d.importer, d.name, d.packageName, d.resolved, d.role, d.origin]),
      [
        [".", "alias-ms", "ms", "2.1.1", "production", "registry"],
        [".", "debug", "debug", "2.6.9", "production", "registry"],
        [".", "gitms", "ms", git, "production", "git"],
        [".", "lib", "lib", "link:packages/lib", "production", "workspace"],
        [".", "local", "local", "file:local", "production", "local"],
        [".", "ms", "ms", "2.1.3", "production", "registry"],
        [".", "react", "react", "18.3.1", "production", "registry"],
        [
          ".",
          "use-sync-external-store",
          "use-sync-external-store",
          "1.7.0",
          "production",
          "registry",
        ],
        [".", "@types/node", "@types/node", "20.19.43", "development", "registry"],
        [".", "chalk", "chalk", "4.1.2", "development", "registry"],
        [".", "semver", "semver", "6.3.2", "optional", "registry"],
        ["packages/lib", "ms", "ms", "2.0.0", "production", "registry"],
        ["packages/lib", "semver", "semver", "7.8.6", "production", "registry"],
      ],
    );
    assert.deepEqual(
      inputs.dependencies
        .filter((d) => d.role === "transitive")
        .map((d) => `${d.name}@${d.resolved}`)
        .sort(),
      [
        "ansi-styles@4.3.0",
        "color-convert@2.0.1",
        "color-name@1.1.4",
        "has-flag@4.0.0",
        "js-tokens@4.0.0",
        "loose-envify@1.4.0",
        "supports-color@7.2.0",
        "undici-types@6.21.0",
      ],
    );
    const copy = (name: string) => inputs.dependencies.find((d) => d.name === name)!;
    // react is declared, so the path up from js-tokens ends there (as it does for a format 9 lockfile).
    assert.deepEqual(fixPaths(inputs)(copy("js-tokens"), null).broughtInBy, {
      names: ["react"],
      total: 1,
    });
    assert.deepEqual(fixPaths(inputs)(copy("undici-types"), null).broughtInBy, {
      names: ["@types/node"],
      total: 1,
    });
    assert.equal(fixPaths(inputs)(copy("has-flag"), null).developmentOnly, true);
    assert.equal(
      inputs.coverage[0],
      `pnpm lockfile v${format}: workspace importers and resolved packages`,
    );
    assert.equal(inputs.coverage[1], "2 selected workspace importer(s)");
    // The app's advice for an indirect package names pnpm-workspace.yaml, which these pnpm versions do not read for it.
    assert.ok(
      inputs.coverage.includes(
        "pnpm 9 and older, which write this lockfile format, read overrides from pnpm.overrides in package.json, not from pnpm-workspace.yaml as the override advice for indirect packages says.",
      ),
    );
  });

for (const [format, lockfile] of [
  ["5.4", single54],
  ["6.0", single60],
] as const)
  test(`a pnpm ${format} lockfile without workspaces keeps its dependencies at the top level`, async () => {
    const inputs = await scan(lockfile, one);
    assert.deepEqual(inputs.errors, []);
    assert.equal(inputs.pnpmWorkspace, false);
    assert.deepEqual(
      inputs.dependencies
        .filter((d) => d.role !== "transitive")
        .map((d) => [d.importer, d.name, d.packageName, d.resolved, d.role]),
      [
        [".", "alias-ms", "ms", "2.1.1", "production"],
        [".", "ms", "ms", "2.1.3", "production"],
        [".", "react", "react", "18.3.1", "production"],
        [".", "use-sync-external-store", "use-sync-external-store", "1.7.0", "production"],
        [".", "chalk", "chalk", "4.1.2", "development"],
      ],
    );
    assert.equal(inputs.dependencies.length, 12);
  });

test("an older pnpm lockfile that no longer matches package.json says so", async () => {
  for (const lockfile of [single54, single60]) {
    const stale = await scan(lockfile, {
      ...one,
      dependencies: { ...one.dependencies, ms: "^3.0.0", added: "^1.0.0" },
    });
    assert.deepEqual(stale.errors, [
      "A manifest dependency differs from the pnpm importer specifier.",
      "A requested dependency is missing from the pnpm lockfile.",
      "1 dependency has no usable resolved version in the lockfile and could not be checked.",
    ]);
  }
});

test("a package the older lockfile points to but does not hold is an error, and other versions are refused", async () => {
  const missing54 = await scan(single54.replace("  /ms/2.1.3:\n", "  /ms/9.9.9:\n"), one);
  const missing60 = await scan(single60.replace("  /ms@2.1.3:\n", "  /ms@9.9.9:\n"), one);
  for (const inputs of [missing54, missing60])
    assert.ok(inputs.errors.includes("A pnpm importer resolution is missing from packages."));
  for (const version of ["5.2", "'6.1'", "'7.0'", "'8.0'", "4"])
    await assert.rejects(
      scan(single60.replace("lockfileVersion: '6.0'", `lockfileVersion: ${version}`), one),
      /Only pnpm lockfile versions 5\.3, 5\.4, 6\.0 and 9\.0 are supported\./,
    );
  await assert.rejects(scan(single54.replace("specifiers:", "specifiers: []\nold:"), one));
});
