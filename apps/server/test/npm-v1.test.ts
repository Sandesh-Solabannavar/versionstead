import assert from "node:assert/strict";
import test from "node:test";
import { fixPaths, inspectProjectFiles } from "../dist/adapters/projects.js";

// Written by npm 6.14.18 on 2026-12-25 (npm 11.17.0 with --lockfile-version 1 writes the same);
// integrity hashes left out.
const lock = `{
  "name": "fx",
  "version": "1.0.0",
  "lockfileVersion": 1,
  "requires": true,
  "dependencies": {
    "@types/node": {
      "version": "20.19.43",
      "resolved": "https://registry.npmjs.org/@types/node/-/node-20.19.43.tgz",
      "requires": {
        "undici-types": "~6.21.0"
      }
    },
    "alias-ms": {
      "version": "npm:ms@2.1.1",
      "resolved": "https://registry.npmjs.org/ms/-/ms-2.1.1.tgz"
    },
    "ansi-styles": {
      "version": "4.3.0",
      "resolved": "https://registry.npmjs.org/ansi-styles/-/ansi-styles-4.3.0.tgz",
      "dev": true,
      "requires": {
        "color-convert": "^2.0.1"
      }
    },
    "chalk": {
      "version": "4.1.2",
      "resolved": "https://registry.npmjs.org/chalk/-/chalk-4.1.2.tgz",
      "dev": true,
      "requires": {
        "ansi-styles": "^4.1.0",
        "supports-color": "^7.1.0"
      }
    },
    "color-convert": {
      "version": "2.0.1",
      "resolved": "https://registry.npmjs.org/color-convert/-/color-convert-2.0.1.tgz",
      "dev": true,
      "requires": {
        "color-name": "~1.1.4"
      }
    },
    "color-name": {
      "version": "1.1.4",
      "resolved": "https://registry.npmjs.org/color-name/-/color-name-1.1.4.tgz",
      "dev": true
    },
    "debug": {
      "version": "2.6.9",
      "resolved": "https://registry.npmjs.org/debug/-/debug-2.6.9.tgz",
      "requires": {
        "ms": "2.0.0"
      },
      "dependencies": {
        "ms": {
          "version": "2.0.0",
          "resolved": "https://registry.npmjs.org/ms/-/ms-2.0.0.tgz"
        }
      }
    },
    "has-flag": {
      "version": "4.0.0",
      "resolved": "https://registry.npmjs.org/has-flag/-/has-flag-4.0.0.tgz",
      "dev": true
    },
    "local": {
      "version": "file:local",
      "requires": {
        "ms": "2.0.0"
      },
      "dependencies": {
        "ms": {
          "version": "2.0.0",
          "resolved": "https://registry.npmjs.org/ms/-/ms-2.0.0.tgz"
        }
      }
    },
    "ms": {
      "version": "2.1.3",
      "resolved": "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz"
    },
    "semver": {
      "version": "6.3.2",
      "resolved": "https://registry.npmjs.org/semver/-/semver-6.3.2.tgz",
      "optional": true
    },
    "supports-color": {
      "version": "7.2.0",
      "resolved": "https://registry.npmjs.org/supports-color/-/supports-color-7.2.0.tgz",
      "dev": true,
      "requires": {
        "has-flag": "^4.0.0"
      }
    },
    "undici-types": {
      "version": "6.21.0",
      "resolved": "https://registry.npmjs.org/undici-types/-/undici-types-6.21.0.tgz"
    }
  }
}`;
const manifest = {
  name: "fx",
  version: "1.0.0",
  dependencies: {
    ms: "^2.1.0",
    "alias-ms": "npm:ms@2.1.1",
    debug: "2.6.9",
    "@types/node": "^20.0.0",
    local: "file:./local",
  },
  devDependencies: { chalk: "^4.0.0" },
  optionalDependencies: { semver: "^6.0.0" },
};
const scan = (lockfile: string = lock, changed: Record<string, unknown> = {}) => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ ...manifest, ...changed }),
    "package-lock.json": lockfile,
  };
  return inspectProjectFiles(async (name) => files[name] ?? null);
};

test("an npm version 1 lockfile gives the declared packages and the ones beneath them", async () => {
  const inputs = await scan();
  assert.deepEqual(inputs.errors, []);
  assert.equal(inputs.packageManager, "npm");
  assert.deepEqual(
    inputs.dependencies
      .filter((d) => d.role !== "transitive")
      .map((d) => [d.name, d.packageName, d.resolved, d.role, d.origin]),
    [
      ["ms", "ms", "2.1.3", "production", "registry"],
      ["alias-ms", "ms", "2.1.1", "production", "registry"],
      ["debug", "debug", "2.6.9", "production", "registry"],
      ["@types/node", "@types/node", "20.19.43", "production", "registry"],
      ["local", "local", "file:local", "production", "local"],
      ["chalk", "chalk", "4.1.2", "development", "registry"],
      ["semver", "semver", "6.3.2", "optional", "registry"],
    ],
  );
  // The two nested copies of ms 2.0.0, under debug and under the local package, and the rest.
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
      "ms@2.0.0",
      "ms@2.0.0",
      "supports-color@7.2.0",
      "undici-types@6.21.0",
    ],
  );
  assert.ok(
    inputs.dependencies.every((d) => d.origin !== "registry" || d.advisoryStatus === "not-checked"),
  );
  const copy = (name: string) => inputs.dependencies.find((d) => d.name === name)!;
  assert.deepEqual(fixPaths(inputs)(copy("undici-types"), "6.21.5"), {
    broughtInBy: { names: ["@types/node"], total: 1 },
    refreshReachesFix: true,
    developmentOnly: false,
  });
  assert.equal(fixPaths(inputs)(copy("has-flag"), null).developmentOnly, true);
  assert.equal(inputs.coverage[0], "npm lockfile v1: requested and resolved dependencies");
  assert.ok(
    inputs.coverage.includes(
      "An npm version 1 lockfile records no deprecations, install scripts or licenses.",
    ),
  );
  assert.ok(!inputs.coverage.some((line) => line.startsWith("Lockfile facts for every package")));
  // The app's advice for an indirect package is an override, which the npm that writes this format ignores.
  assert.ok(
    inputs.coverage.includes(
      "npm 6 and older, which write this lockfile format, do not read overrides: the override advice for indirect packages applies from npm 8.3.",
    ),
  );
});

test("a version 1 lockfile that no longer matches package.json says so", async () => {
  const stale = await scan(lock, {
    dependencies: { ...manifest.dependencies, ms: "^3.0.0", added: "^1.0.0" },
  });
  assert.deepEqual(stale.errors, [
    "A resolved npm version does not satisfy the current manifest range.",
    "A requested dependency is missing from the lockfile.",
    "1 dependency has no usable resolved version in the lockfile and could not be checked.",
  ]);
  assert.equal(stale.dependencies.find((d) => d.name === "added")!.resolved, null);
});

test("a version 1 lockfile lists no workspaces, and coverage says only the root is read", async () => {
  const inputs = await scan(lock, { workspaces: ["packages/*"] });
  assert.ok(
    inputs.coverage.includes(
      "An npm version 1 lockfile lists no workspaces: only the root package.json's dependencies are checked for updates, and the workspaces' own are read as indirect packages.",
    ),
  );
  assert.ok(!(await scan()).coverage.some((line) => line.includes("lists no workspaces")));
});

test("a malformed version 1 lockfile and other versions are refused", async () => {
  const parsed = JSON.parse(lock);
  for (const broken of [
    { ...parsed, dependencies: [] },
    { ...parsed, dependencies: { "not a name": { version: "1.0.0" } } },
    { ...parsed, dependencies: { ms: "2.1.3" } },
    { ...parsed, dependencies: { ms: { version: "2.1.3", dependencies: { "../up": {} } } } },
  ])
    await assert.rejects(scan(JSON.stringify(broken)), /malformed|must be an object|JSON/i);
  for (const version of [0, 4, "1"])
    await assert.rejects(
      scan(JSON.stringify({ ...parsed, lockfileVersion: version })),
      /Only npm package-lock versions 1, 2 and 3 are supported\./,
    );
  // A lockfile nested deeper than any real one is refused before it costs time or memory.
  const deep = (levels: number) =>
    `{"lockfileVersion":1,"dependencies":{"ms":${'{"version":"1.0.0","dependencies":{"ms":'.repeat(levels)}{"version":"1.0.0"}${"}}".repeat(levels)}}}`;
  const none = { dependencies: {}, devDependencies: {}, optionalDependencies: {} };
  assert.equal((await scan(deep(100), none)).dependencies.length, 101);
  const started = Date.now();
  await assert.rejects(scan(deep(101)), /more than 100 deep/);
  await assert.rejects(scan(deep(20000)), /more than 100 deep/);
  assert.ok(Date.now() - started < 1000);
});
