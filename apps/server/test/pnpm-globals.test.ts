import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pnpmGlobalDirectory, readPnpmGlobals } from "../dist/adapters/pnpm-globals.js";

// A global install folder as pnpm writes it: the manifest of what was asked for, and its lockfile.
async function install(directory, tools) {
  await mkdir(directory, { recursive: true });
  const names = Object.keys(tools);
  const real = (name) => tools[name].of ?? name;
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      dependencies: Object.fromEntries(
        names.map((name) => [
          name,
          tools[name].of ? `npm:${real(name)}@${tools[name].version}` : tools[name].version,
        ]),
      ),
    }),
  );
  await writeFile(
    join(directory, "pnpm-lock.yaml"),
    [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  .:",
      "    dependencies:",
      ...names.flatMap((name) => [
        `      '${name}':`,
        `        specifier: ${tools[name].of ? `npm:${real(name)}@` : ""}${tools[name].version}`,
        `        version: ${tools[name].of ? `${real(name)}@` : ""}${tools[name].version}`,
      ]),
      "",
      "packages:",
      "",
      ...names.flatMap((name) => [
        `  '${real(name)}@${tools[name].version}':`,
        "    resolution: {integrity: sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==}",
        "",
      ]),
      "snapshots:",
      "",
      ...names.flatMap((name) => [`  '${real(name)}@${tools[name].version}': {}`, ""]),
    ].join("\n"),
  );
}
async function globalFolder(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "versionstead-pnpm-test-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  return join(base, "global");
}
const rows = (found) =>
  found.installations.map((item) => [item.name, item.packageId, item.version, item.origin]);

test("pnpm's global tools are read from its lockfiles, in the pnpm 10 folder and in pnpm 11's separate ones", async (t) => {
  const directory = await globalFolder(t);
  await install(join(directory, "5"), {
    semver: { version: "7.6.0" },
    numcheck: { of: "is-number", version: "6.0.0" },
  });
  // pnpm 11 and newer: one folder per install, reached through a link named by its hash.
  await install(join(directory, "v11", "abc-target"), {
    "@scope/cli": { version: "2.0.0-beta.1" },
  });
  await symlink(join(directory, "v11", "abc-target"), join(directory, "v11", "abc"), "junction");

  const found = await readPnpmGlobals(directory);
  assert.deepEqual(rows(found), [
    ["numcheck", "is-number", "6.0.0", "registry"],
    ["semver", "semver", "7.6.0", "registry"],
    ["@scope/cli", "@scope/cli", "2.0.0-beta.1", "registry"],
  ]);
  const [tool] = found.installations.filter((item) => item.name === "semver");
  assert.deepEqual(
    {
      ...tool,
      id: typeof tool.id,
    },
    {
      id: "string",
      name: "semver",
      packageId: "semver",
      manager: "pnpm",
      rootId: found.rootId,
      origin: "registry",
      version: "7.6.0",
      source: "pnpm global",
      scope: "user",
      channel: "Stable",
      availableVersion: null,
      updateStatus: "unknown",
      updateCheckedAt: null,
    },
  );
  assert.equal(found.installations[2].channel, "Prerelease");
  assert.equal(new Set(found.installations.map((item) => item.id)).size, 3);
  assert.deepEqual(found.errors, []);
  assert.equal(found.complete, true);
  assert.match(
    found.coverage.join(),
    /pnpm: global tools read from its lockfiles: 3 \(install folders: 2\)/,
  );
});

test("a private default registry or a private scope keeps a pnpm tool away from public lookups", async (t) => {
  const directory = await globalFolder(t);
  await install(join(directory, "5"), {
    semver: { version: "7.6.0" },
    "@corp/cli": { version: "1.0.0" },
  });
  assert.deepEqual(rows(await readPnpmGlobals(directory, { private: false, scopes: ["@corp"] })), [
    ["@corp/cli", "@corp/cli", "1.0.0", "unknown"],
    ["semver", "semver", "7.6.0", "registry"],
  ]);
  assert.deepEqual(
    rows(await readPnpmGlobals(directory, { private: true, scopes: [] })).map((row) => row[3]),
    ["unknown", "unknown"],
  );
});

test("no pnpm global folder is no tools; an install folder that cannot be read is an error, not an empty list", async (t) => {
  const directory = await globalFolder(t);
  const none = await readPnpmGlobals(directory);
  assert.deepEqual([none.installations, none.errors, none.complete], [[], [], true]);
  assert.match(none.coverage.join(), /pnpm: no global install folder/);

  await install(join(directory, "5"), { semver: { version: "7.6.0" } });
  await rm(join(directory, "5", "pnpm-lock.yaml"));
  // An install folder with nothing asked for holds no tools and is not an error.
  await mkdir(join(directory, "v11", "empty-target"), { recursive: true });
  await writeFile(join(directory, "v11", "empty-target", "package.json"), "{}");
  const unread = await readPnpmGlobals(directory);
  assert.deepEqual(unread.installations, []);
  assert.equal(unread.complete, false);
  assert.deepEqual(unread.errors, ["pnpm: a global install folder could not be read."]);
});

test("pnpm's global folder is its configured one, then PNPM_HOME, XDG_DATA_HOME, and the system's default", () => {
  const at = (configured, env, platform: NodeJS.Platform = "linux") =>
    pnpmGlobalDirectory(configured, env, "/home/me", platform);
  assert.equal(at("/custom", { PNPM_HOME: "/pnpm" }), "/custom");
  assert.equal(at(null, { PNPM_HOME: "/pnpm", XDG_DATA_HOME: "/data" }), join("/pnpm", "global"));
  assert.equal(at(null, { XDG_DATA_HOME: "/data" }), join("/data", "pnpm", "global"));
  assert.equal(at(null, {}), join("/home/me", ".local", "share", "pnpm", "global"));
  assert.equal(at(null, {}, "darwin"), join("/home/me", "Library", "pnpm", "global"));
  assert.equal(at(null, { LOCALAPPDATA: "/local" }, "win32"), join("/local", "pnpm", "global"));
});
