import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GlobalToolSource } from "@versionstead/contracts/monitoring";
import {
  bunGlobalDirectory,
  decodeBunConfiguration,
  discoverGlobalToolSources,
  inspectInventory,
  inspectGlobalSources,
  pathNodeVersion,
  validateGlobalToolSources,
} from "../dist/adapters/inventory.js";
import type { PnpmGlobals } from "../dist/adapters/pnpm-globals.js";
import { readSystemInventory, readSystemPackages } from "../dist/adapters/system-packages.js";
import { createSourceCache } from "../dist/adapters/lookups.js";

const checkedAt = "2026-10-02T10:00:00.000Z";
test("Bun roots follow explicit config and environment precedence without listing a parent project", () => {
  const home = join(tmpdir(), "Bun owner space"),
    cache = join(tmpdir(), "Bun cache");
  assert.equal(bunGlobalDirectory(null, {}, home), join(home, ".bun", "install", "global"));
  assert.equal(bunGlobalDirectory("~/custom", {}, home), join(home, "custom"));
  assert.equal(
    bunGlobalDirectory(null, { XDG_CACHE_HOME: cache, HOME: home }, home),
    join(cache, ".bun", "install", "global"),
  );
  assert.equal(
    bunGlobalDirectory(null, { BUN_INSTALL: cache }, home),
    join(cache, "install", "global"),
  );
  assert.equal(
    bunGlobalDirectory(home, { BUN_INSTALL_GLOBAL_DIR: cache, BUN_INSTALL: home }, home),
    cache,
  );
});

test("unsupported Bun routing syntax fails closed even beside a supported public setting", () => {
  for (const text of [
    'install.registry = "https://private.example/"',
    '["install"]\nregistry = "https://private.example/"',
    '[install]\nregistry = { url = "https://private.example/" }',
    '[install]\nscopes.company = "https://private.example/"',
    '[install.scopes.company]\nurl = "https://private.example/"',
  ]) {
    assert.equal(
      decodeBunConfiguration(`${text}\n[install]\nregistry = "https://registry.npmjs.org/"`)
        .registry,
      "unknown",
    );
  }
  assert.equal(
    decodeBunConfiguration('[install]\nregistry = "https://private.example/"').registry,
    "unsupported",
  );
  assert.deepEqual(
    decodeBunConfiguration('[install.scopes]\n"@private" = "https://private.example/"')
      .blockedScopes,
    ["@private"],
  );
  assert.equal(decodeBunConfiguration('install.globalDir = "~/custom"').globalDirUnsupported, true);
});
const absent = (manager: GlobalToolSource["manager"]): GlobalToolSource => ({
  manager,
  status: "not-installed",
  version: null,
  root: null,
  registry: "unknown",
  blockedScopes: [],
  checkedAt,
  error: null,
});
const source = (
  manager: GlobalToolSource["manager"],
  root: string | null,
  changes: Partial<GlobalToolSource> = {},
): GlobalToolSource => ({
  ...absent(manager),
  status: "detected",
  version: "1.0.0",
  root,
  registry: "public",
  ...changes,
});
async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "versionstead-global-test-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const npm = join(base, "npm", "node_modules");
  const bun = join(base, "bun", "node_modules");
  await Promise.all([mkdir(npm, { recursive: true }), mkdir(bun, { recursive: true })]);
  return { base, npm, bun };
}
async function packageAt(root, alias, manifest = {}) {
  const directory = join(root, alias);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name: alias, version: "1.0.0", ...manifest }),
  );
}
function registry(calls) {
  return async (url, options) => {
    assert.equal(options.redirect, "error");
    // OSV lists nothing for any version asked about, installed or candidate.
    if (String(url) === "https://api.osv.dev/v1/querybatch")
      return Response.json({ results: JSON.parse(String(options.body)).queries.map(() => ({})) });
    assert.equal(new URL(url).origin, "https://registry.npmjs.org");
    const name = decodeURIComponent(new URL(url).pathname.slice(1));
    calls.push(name);
    return Response.json({
      name,
      versions: { "1.0.0": {}, "2.0.0": {} },
      "dist-tags": { latest: "2.0.0" },
    });
  };
}

test("global inventory uses installed versions, scoped/alias identities, and only Bun direct tools", async (t) => {
  const { npm, bun } = await fixture(t);
  await packageAt(npm, "same");
  await packageAt(npm, "@scope/tool", { version: "3.0.0" });
  await packageAt(npm, "alias", { name: "same" });
  await packageAt(bun, "same");
  await packageAt(bun, "hoisted-transitive");
  await writeFile(
    join(bun, "..", "package.json"),
    JSON.stringify({ dependencies: { same: "^0.5.0" } }),
  );
  const calls = [],
    progress = [];
  const result = await inspectGlobalSources(
    [source("npm", npm), source("bun", bun)],
    undefined,
    (value) => progress.push(value),
    registry(calls),
  );
  assert.equal(result.installations.length, 4);
  assert.equal(new Set(result.installations.map((item) => item.id)).size, 4);
  assert.equal(new Set(result.installations.map((item) => item.rootId)).size, 2);
  assert.deepEqual(calls.sort(), ["@scope/tool", "same"]);
  assert.equal(result.installations.find((item) => item.name === "alias").packageId, "same");
  const bunTool = result.installations.find((item) => item.manager === "bun");
  assert.equal(bunTool.version, "1.0.0");
  assert.equal(bunTool.availableVersion, "2.0.0");
  assert.equal(
    result.installations.find((item) => item.name === "@scope/tool").updateStatus,
    "current",
  );
  assert.equal(result.inventoryChecks, "complete");
  assert.equal(result.updateChecks, "complete");
  assert.equal(result.checkedRoots.length, 2);
  assert.deepEqual(progress.at(-1), { stage: "pc-updates", completed: 2, total: 2 });
  const aliasId = result.installations.find((item) => item.name === "alias").id;
  await packageAt(npm, "alias", { name: "replacement" });
  const replaced = await inspectGlobalSources(
    [source("npm", npm), absent("bun")],
    undefined,
    undefined,
    registry([]),
  );
  assert.notEqual(replaced.installations.find((item) => item.name === "alias").id, aliasId);
});

test("private, local, blocked-scope, unknown and prerelease names never reach public lookups", async (t) => {
  const { npm, bun } = await fixture(t);
  await packageAt(npm, "private-tool", { private: true });
  await packageAt(npm, "local-tool", { _from: "file:../source" });
  await packageAt(npm, "@private/tool");
  await packageAt(npm, "beta", { version: "2.0.0-beta.1" });
  await packageAt(npm, "private-tarball", { _from: "https://private.example/tool.tgz" });
  await packageAt(npm, "copied-npm", { _from: "copied-npm@file:../tool" });
  await packageAt(bun, "copied-local");
  await packageAt(bun, "tarball");
  await packageAt(bun, "git-tool");
  await writeFile(
    join(bun, "..", "package.json"),
    JSON.stringify({
      dependencies: {
        "copied-local": "file:../local",
        tarball: "https://private.example/archive.tgz",
        "git-tool": "owner/repo",
      },
    }),
  );
  const calls = [];
  const result = await inspectGlobalSources(
    [source("npm", npm, { blockedScopes: ["@private"] }), source("bun", bun)],
    undefined,
    undefined,
    registry(calls),
  );
  assert.deepEqual(calls, []);
  assert.equal(result.installations.length, 9);
  assert.ok(result.installations.every((item) => item.updateStatus === "unknown"));
  assert.equal(result.installations.find((item) => item.name === "copied-local").origin, "local");
  assert.equal(result.updateChecks, "unsupported");
});

test("a linked or prerelease tool beside checked ones is a coverage note, not an error", async (t) => {
  const { npm } = await fixture(t);
  await packageAt(npm, "checked");
  await packageAt(npm, "beta", { version: "2.0.0-beta.1" });
  await packageAt(npm, "local-tool", { _from: "file:../source" });
  const result = await inspectGlobalSources(
    [source("npm", npm), absent("bun")],
    undefined,
    undefined,
    registry([]),
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.inventoryChecks, "complete");
  assert.equal(result.updateChecks, "complete");
  assert.ok(
    result.coverage.some((line) => /^2 private, linked, unknown-source or prerelease/.test(line)),
  );
});

test("all global names are checked with bounded concurrency despite individual source failures", async (t) => {
  const { npm } = await fixture(t);
  const names = Array.from({ length: 125 }, (_, index) => `tool-${String(index).padStart(3, "0")}`);
  await Promise.all(names.map((name) => packageAt(npm, name)));
  const calls = [],
    progress = [];
  let active = 0,
    peak = 0;
  const good = registry(calls);
  const result = await inspectGlobalSources(
    [source("npm", npm), absent("bun")],
    undefined,
    (value) => progress.push(value),
    async (url, options) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setImmediate(resolve));
      const name = decodeURIComponent(new URL(url).pathname.slice(1));
      try {
        if (name === "tool-010") {
          calls.push(name);
          return new Response("unavailable", { status: 503 });
        }
        if (name === "tool-011") {
          calls.push(name);
          return Response.json({ name: "another-package", versions: {}, "dist-tags": {} });
        }
        return await good(url, options);
      } finally {
        active--;
      }
    },
    createSourceCache(async () => {}),
  );
  assert.deepEqual(
    calls.sort(),
    [...names, "tool-010"].sort(),
    "Every name once, and the unavailable one retried once",
  );
  assert.equal(peak, 4);
  assert.equal(result.inventoryChecks, "complete");
  assert.equal(result.updateChecks, "partial");
  assert.equal(
    result.installations.filter((item) => item.updateStatus === "available").length,
    123,
  );
  for (const name of ["tool-010", "tool-011"]) {
    const item = result.installations.find((candidate) => candidate.name === name);
    assert.equal(item.updateStatus, "unknown");
    assert.equal(item.availableVersion, null);
    assert.equal(item.updateCheckedAt, null);
  }
  assert.ok(result.installations.find((item) => item.name === "tool-124").updateCheckedAt);
  assert.deepEqual(
    progress.filter((value) => value.stage === "pc-updates"),
    Array.from({ length: 126 }, (_, completed) => ({ stage: "pc-updates", completed, total: 125 })),
  );
  assert.ok(!result.errors.some((error) => /limited to 100/.test(error)));

  const abort = new AbortController(),
    cancelled = [];
  await assert.rejects(
    inspectGlobalSources(
      [source("npm", npm), absent("bun")],
      abort.signal,
      undefined,
      async (url, options) => {
        cancelled.push(url);
        if (cancelled.length === 4) abort.abort();
        options.signal.throwIfAborted();
        return new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), {
            once: true,
          });
        });
      },
    ),
    /interrupted/,
  );
  assert.equal(cancelled.length, 4, "cancellation stops before queued names start");
});

test("missing Bun manifest and malformed npm metadata cannot establish removals", async (t) => {
  const { npm, bun } = await fixture(t);
  await packageAt(npm, "valid");
  await packageAt(npm, "broken", { version: "not-semver" });
  await packageAt(bun, "still-installed");
  const result = await inspectGlobalSources(
    [source("npm", npm), source("bun", bun)],
    undefined,
    undefined,
    registry([]),
  );
  assert.equal(result.installations.length, 1);
  assert.deepEqual(result.checkedRoots, []);
  assert.equal(result.inventoryChecks, "partial");
  assert.equal(result.managers.find((item) => item.manager === "bun").status, "unavailable");
  assert.ok(result.errors.length >= 2);
});

test("unavailable manager capture remains unavailable when previous package metadata is readable", async (t) => {
  const { npm } = await fixture(t);
  await packageAt(npm, "known");
  const calls = [];
  const result = await inspectGlobalSources(
    [
      source("npm", npm, {
        status: "unavailable",
        registry: "unknown",
        error: "npm discovery failed.",
      }),
      absent("bun"),
    ],
    undefined,
    undefined,
    registry(calls),
  );
  assert.equal(result.managers[0].status, "unavailable");
  assert.equal(result.managers[0].error, "npm discovery failed.");
  assert.equal(result.managers[0].checkedAt, checkedAt);
  assert.equal(result.installations.length, 1);
  assert.deepEqual(calls, []);
  assert.equal(result.inventoryChecks, "partial");
});

test("empty or absent managers establish empty inventory without querying or executing packages", async (t) => {
  const { base, npm, bun } = await fixture(t);
  const missingBun = join(base, "uncreated-bun", "node_modules");
  for (const sources of [
    [absent("npm"), absent("bun")],
    [source("npm", npm), absent("bun")],
    [absent("npm"), source("bun", missingBun)],
    [absent("npm"), source("bun", bun)],
  ]) {
    const calls = [];
    const result = await inspectGlobalSources(sources, undefined, undefined, registry(calls));
    assert.equal(result.inventoryChecks, "complete");
    assert.deepEqual(result.installations, []);
    assert.deepEqual(calls, []);
  }
});

test("failed or mismatched public responses preserve unknown updates and attempted progress", async (t) => {
  const { npm } = await fixture(t);
  await packageAt(npm, "known");
  for (const fetcher of [
    async () => {
      throw new Error("offline");
    },
    async () => Response.json({ name: "other", versions: {}, "dist-tags": { latest: "2.0.0" } }),
  ]) {
    const progress = [];
    const result = await inspectGlobalSources(
      [source("npm", npm), absent("bun")],
      undefined,
      (value) => progress.push(value),
      fetcher,
    );
    assert.equal(result.inventoryChecks, "complete");
    assert.equal(result.updateChecks, "failed");
    assert.equal(result.installations[0].updateStatus, "unknown");
    assert.equal(result.installations[0].availableVersion, null);
    assert.equal(result.signals.size, 0, "No signals are reported for an unchecked name");
    assert.deepEqual(progress.at(-1), { stage: "pc-updates", completed: 1, total: 1 });
  }
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(inspectGlobalSources([source("npm", npm)], abort.signal), /interrupted/);
});

test("owner source boundary validates both managers, local roots, versions and bounded config metadata", async (t) => {
  const { npm } = await fixture(t);
  const good = [source("npm", npm), absent("bun")];
  assert.equal((await validateGlobalToolSources(good)).length, 2);
  for (const changes of [
    { root: "relative/node_modules" },
    { root: "\\\\server\\share\\node_modules" },
    { root: npm + "\u0000" },
    { root: join(npm, "..") },
    { version: "unknown" },
    { blockedScopes: ["@private/path"] },
    { checkedAt: "never" },
    { error: "x".repeat(301) },
  ])
    await assert.rejects(validateGlobalToolSources([{ ...good[0], ...changes }, good[1]]));
  await assert.rejects(validateGlobalToolSources([good[0], good[0]]));
  await assert.rejects(validateGlobalToolSources([good[0]]));
  await assert.rejects(
    validateGlobalToolSources([{ ...good[0], status: "not-installed" }, good[1]]),
  );
  const missing = await validateGlobalToolSources([absent("npm"), absent("bun")], good);
  assert.equal(missing[0].status, "unavailable");
  assert.equal(missing[0].root, npm);
  assert.equal(missing[0].registry, "unknown");
});

test("manager discovery reports independent not-installed results without constrained executables", async () => {
  // The platform fallbacks (Homebrew, /usr/local/bin, ...) can hold real tools on this host: search nowhere.
  const sources = await discoverGlobalToolSources(undefined, [], []);
  assert.deepEqual(
    sources.map(({ manager, status, root, version }) => ({ manager, status, root, version })),
    ["npm", "bun"].map((manager) => ({
      manager,
      status: "not-installed",
      root: null,
      version: null,
    })),
  );
  assert.equal(
    sources[0].nodeVersion,
    null,
    "No Node.js on the searched path is unknown, not omitted",
  );
  assert.equal("nodeVersion" in sources[1], false, "Only the npm source carries the PATH Node.js");
});

test("This PC records the Node.js first on the owner's PATH and validates it at the source boundary", async (t) => {
  const { base, npm } = await fixture(t);
  const bin = join(base, "bin");
  await mkdir(bin);
  const executableName = process.platform === "win32" ? "node.exe" : "node";
  await writeFile(join(bin, executableName), "");
  await chmod(join(bin, executableName), 0o755);
  const probed = [];
  const version = await pathNodeVersion([bin], async (candidate) => {
    probed.push(candidate);
    return { version: "20.11.1", execPath: candidate };
  });
  assert.equal(version, "20.11.1");
  assert.equal(probed.length, 1, "One bounded probe per discovery");
  assert.equal(
    await pathNodeVersion([bin], async (c) => ({ version: "20.11.1 (custom)", execPath: c })),
    null,
    "A version that is not semver is unknown, not an error that fails the npm and Bun discovery",
  );
  assert.equal(
    await pathNodeVersion([bin], async (c) => ({ version: "20.11.1+build.5", execPath: c })),
    "20.11.1",
    "Build metadata is dropped, so what is recorded always passes the source boundary",
  );
  assert.equal(await pathNodeVersion([bin], async () => null), null, "A failed probe is unknown");
  assert.equal(
    await pathNodeVersion([join(base, "empty")], async () => assert.fail("Nothing to run")),
    null,
  );
  const captured = await validateGlobalToolSources([
    source("npm", npm, { nodeVersion: "20.11.1" }),
    absent("bun"),
  ]);
  assert.equal(captured[0].nodeVersion, "20.11.1");
  const older = await validateGlobalToolSources([source("npm", npm), absent("bun")]);
  assert.equal(
    "nodeVersion" in older[0],
    false,
    "A desktop that does not capture Node.js is unchanged",
  );
  for (const nodeVersion of ["v20.11.1", "20.x", "latest"])
    await assert.rejects(
      validateGlobalToolSources([source("npm", npm, { nodeVersion }), absent("bun")]),
      /Invalid global tool source/,
    );
  await assert.rejects(
    validateGlobalToolSources([source("npm", npm), { ...absent("bun"), nodeVersion: "20.11.1" }]),
    /Invalid global tool source/,
    "Only the npm source carries the PATH Node.js",
  );
});

test("the PATH Node.js version is what the real bounded probe reports", async () => {
  assert.equal(await pathNodeVersion([dirname(process.execPath)]), process.versions.node);
});

test("global tool checks report deprecation, added install scripts, and deprecated candidates from the same metadata", async (t) => {
  const { npm } = await fixture(t);
  await packageAt(npm, "old-tool");
  await packageAt(npm, "fresh-tool");
  const calls = [];
  const candidates = [];
  const result = await inspectGlobalSources(
    [source("npm", npm), absent("bun")],
    undefined,
    undefined,
    async (url, options) => {
      assert.equal(options.redirect, "error");
      if (String(url) === "https://api.osv.dev/v1/querybatch") {
        const queries = JSON.parse(String(options.body)).queries;
        // The installed versions are asked about on their own, and are clean here.
        if (queries[0].version === "1.0.0")
          return Response.json({ results: queries.map(() => ({})) });
        // The version each tool would update to is asked about, and only that.
        candidates.push(...queries.map((q) => `${q.package.name}@${q.version}`));
        return Response.json({
          results: [{ vulns: [{ id: "GHSA-tool-0001" }] }, {}],
        });
      }
      const name = decodeURIComponent(new URL(url).pathname.slice(1));
      calls.push(name);
      return Response.json({
        name,
        "dist-tags": { latest: "2.0.0" },
        versions:
          name === "old-tool"
            ? {
                "1.0.0": { deprecated: "Use new-tool." },
                "2.0.0": { deprecated: "<b>Use</b>\u202E new-tool.\n".repeat(2000) },
              }
            : { "1.0.0": {}, "2.0.0": { hasInstallScript: true } },
      });
    },
  );
  const id = (name) => result.installations.find((item) => item.name === name).id;
  const old = result.signals.get(id("old-tool"));
  assert.equal(old.deprecated, "Use new-tool.");
  assert.equal(old.installScript, false);
  assert.equal(old.candidateDeprecated.length, 300, "Candidate messages are bounded plain text");
  assert.ok(old.candidateDeprecated.startsWith("<b>Use</b> new-tool. <b>Use</b>"));
  const [affected, clean] = candidates.map((asked) => asked.split("@")[0]);
  assert.deepEqual(candidates.toSorted(), ["fresh-tool@2.0.0", "old-tool@2.0.0"]);
  assert.deepEqual(result.signals.get(id(affected)).candidateAdvisories, ["GHSA-tool-0001"]);
  assert.deepEqual(result.signals.get(id(clean)).candidateAdvisories, []);
  assert.deepEqual(
    { ...result.signals.get(id("fresh-tool")), candidateAdvisories: undefined },
    {
      deprecated: null,
      installScript: true,
      candidateDeprecated: null,
      candidateNode: null,
      candidateAdvisories: undefined,
    },
  );
  assert.ok(result.coverage.includes("Known advisories for update candidates (OSV): 2/2 versions"));
  assert.deepEqual(calls.sort(), ["fresh-tool", "old-tool"]);
  assert.equal(result.updateChecks, "complete");
});

test("a tool that is current has no candidate to check, and an unreadable name records no signals", async (t) => {
  const { npm } = await fixture(t);
  await packageAt(npm, "current-tool");
  await packageAt(npm, "unreadable-tool");
  const result = await inspectGlobalSources(
    [source("npm", npm), absent("bun")],
    undefined,
    undefined,
    async (url) => {
      const name = decodeURIComponent(new URL(url).pathname.slice(1));
      return name === "unreadable-tool"
        ? new Response("unavailable", { status: 500 })
        : Response.json({
            name,
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": { deprecated: "Retired." } },
          });
    },
  );
  const id = (name) => result.installations.find((item) => item.name === name).id;
  assert.deepEqual(result.signals.get(id("current-tool")), {
    deprecated: "Retired.",
    installScript: null,
    candidateDeprecated: null,
  });
  assert.equal(result.signals.has(id("unreadable-tool")), false, "Unknown, never 'not deprecated'");
  assert.equal(result.updateChecks, "partial");
});

// A stand-in pacman over /pc: it owns three packages, two of them in its repositories.
const systemPc = (upgrades = "", changes = {}) => {
  const calls = [];
  // Which package lists each update query read: null for this PC's own, else the refreshed copy.
  const lists = [];
  return {
    calls,
    lists,
    host: {
      omarchy: false,
      checkedAt,
      run: async (args) => {
        const [query] = args;
        calls.push(query);
        if (query === "-Q")
          return { stdout: "npm 1:1.0.0-1\nnode-gyp 1:1.0.0-1\naur-tool 2.0-1\n", stderr: "" };
        if (query === "-Qm") return { stdout: "aur-tool 2.0-1\n", stderr: "" };
        assert.ok(args.includes("--"));
        const names = args.slice(args.indexOf("--") + 1);
        if (query === "-Qu") lists.push(args[1] === "--dbpath" ? args[2] : null);
        if (query === "-Qo") {
          const owner = { npm: "npm", gyp: "node-gyp", aur: "aur-tool" };
          const of = (path) => owner[path.split("/").at(-2)];
          return {
            stdout: names
              .filter(of)
              .map((path) => `${path} is owned by ${of(path)} 1:1.0.0-1\n`)
              .join(""),
            stderr: names
              .filter((path) => !of(path))
              .map((path) => `error: No package owns ${path}\n`)
              .join(""),
          };
        }
        if (query === "-Qn") return { stdout: "npm 1:1.0.0-1\nnode-gyp 1:1.0.0-1\n", stderr: "" };
        return { stdout: upgrades, stderr: "" };
      },
      ...changes,
    },
  };
};
// Windows has no pacman, and its temporary folder is in the owner's home, where nothing is asked.
const noPacman = { skip: process.platform === "win32" };
const systemFiles = (...names) =>
  new Map(names.map((name) => [`/pc/node_modules/${name}/package.json`, "1.0.0"]));

test("a system package's update comes from its repositories; an npm global beside it is not claimed", async () => {
  const { host } = systemPc("node-gyp 1:1.0.0-1 -> 1:1.1.0-2\n");
  const found = await readSystemPackages(systemFiles("npm", "gyp", "aur", "mine"), undefined, host);
  const of = (name) => found.get(`/pc/node_modules/${name}/package.json`);
  assert.deepEqual(of("gyp"), {
    package: "node-gyp",
    updater: "pacman",
    availableVersion: "1.1.0",
    updateStatus: "available",
    checkedAt,
  });
  assert.equal(of("npm").updateStatus, "current");
  assert.equal(of("aur").updateStatus, "unknown", "Not in the repositories: nothing to compare");
  assert.equal(of("aur").checkedAt, null);
  assert.equal(of("mine"), undefined);
});

test("rebuilds, held-back packages, odd versions and unread lists are never shown as updates", async () => {
  const status = async (upgrades, changes = {}) => {
    const { host } = systemPc(upgrades, changes);
    const [found] = (await readSystemPackages(systemFiles("gyp"), undefined, host)).values();
    return [found.updateStatus, found.availableVersion, found.updater];
  };
  assert.deepEqual(await status(""), ["current", null, "pacman"]);
  assert.deepEqual(await status("node-gyp 1:1.0.0-1 -> 1:1.0.0-2\n"), ["current", null, "pacman"]);
  assert.deepEqual(await status("node-gyp 1:1.0.0-1 -> 1:1.1.0-1 [ignored]\n"), [
    "unknown",
    null,
    "pacman",
  ]);
  assert.deepEqual(await status("node-gyp 1:1.0.0-1 -> 1.1.r5.gabc-1\n"), [
    "unknown",
    null,
    "pacman",
  ]);
  assert.deepEqual(await status("", { checkedAt: null, omarchy: true }), [
    "unknown",
    null,
    "omarchy",
  ]);
});

test("a pacman that does not answer for every file is a failed check, and without one nothing is claimed", async () => {
  const failed = { run: async () => ({ stdout: "", stderr: "error: failed to initialize\n" }) };
  await assert.rejects(
    readSystemPackages(systemFiles("gyp"), undefined, systemPc("", failed).host),
    /could not be checked/,
  );
  assert.equal((await readSystemPackages(systemFiles("gyp"), undefined, null)).size, 0);
  const { host, calls } = systemPc();
  assert.equal((await readSystemPackages(systemFiles("mine"), undefined, host)).size, 0);
  assert.deepEqual(calls, ["-Qo"]);
});

test("pacman's package list: how many are installed, which have an update, and how old the lists are", async () => {
  const { host } = systemPc(
    "node-gyp 1:1.0.0-1 -> 1:1.1.0-2\nnpm 1:1.0.0-1 -> 1:2.0.0-1 [ignored]\n",
  );
  assert.deepEqual(await readSystemInventory(undefined, host), {
    updater: "pacman",
    installed: 3,
    foreign: 1,
    held: 1,
    updates: [{ name: "node-gyp", installed: "1:1.0.0-1", available: "1:1.1.0-2" }],
    listsCheckedAt: checkedAt,
    refreshed: false,
  });
  assert.equal(await readSystemInventory(undefined, null), null, "No pacman: nothing to list");
});

test("updates are compared with a refreshed private copy of the lists; a failed refresh falls back to this PC's own", async () => {
  const fresh = systemPc("node-gyp 1:1.0.0-1 -> 1:1.1.0-2\n", { refresh: async () => "/copy" });
  const before = Date.now();
  const list = await readSystemInventory(undefined, fresh.host);
  assert.equal(list.refreshed, true);
  assert.ok(Date.parse(list.listsCheckedAt) >= before);
  const [tool] = (await readSystemPackages(systemFiles("gyp"), undefined, fresh.host)).values();
  assert.equal(tool.availableVersion, "1.1.0");
  assert.ok(
    Date.parse(tool.checkedAt) >= before,
    "A tool pacman owns is compared with the same copy",
  );
  assert.deepEqual(fresh.lists, ["/copy", "/copy"]);

  const offline = systemPc("", {
    refresh: async () => {
      throw new Error("offline");
    },
  });
  const stale = await readSystemInventory(undefined, offline.host);
  assert.deepEqual([stale.refreshed, stale.listsCheckedAt, stale.updates], [false, checkedAt, []]);
  assert.deepEqual(offline.lists, [null]);
});

test("a pacman that fails or prints something else is a failed read, never an empty list", async () => {
  const failed = { run: async () => ({ stdout: "", stderr: "error: failed to initialize\n" }) };
  await assert.rejects(
    readSystemInventory(undefined, systemPc("", failed).host),
    /could not be read/,
  );
  await assert.rejects(
    readSystemInventory(undefined, systemPc("warning: something else\n").host),
    /could not be read/,
  );
});

// What a pnpm read gives a PC scan: no install folder, or the tools named here.
const pnpmRoot = "pnpm-root";
const pnpmTools = (names: string[] = [], changes: Partial<PnpmGlobals> = {}): PnpmGlobals => ({
  installations: names.map((name) => ({
    id: `pnpm-${name}`,
    name,
    packageId: name,
    manager: "pnpm",
    rootId: pnpmRoot,
    origin: "registry",
    version: "1.0.0",
    source: "pnpm global",
    scope: "user",
    channel: "Stable",
    availableVersion: null,
    updateStatus: "unknown",
    updateCheckedAt: null,
  })),
  coverage: ["pnpm coverage"],
  errors: [],
  rootId: pnpmRoot,
  complete: true,
  ...changes,
});
const noPnpm = async () => pnpmTools();

test("pnpm's global tools join the PC scan and get the same public version and advisory checks", async () => {
  const calls = [];
  const scan = (pnpm) =>
    inspectGlobalSources(
      [absent("npm"), absent("bun")],
      undefined,
      undefined,
      registry(calls),
      undefined,
      async () => new Map(),
      pnpm,
    );
  const result = await scan(pnpmTools(["tool"]));
  assert.deepEqual(calls, ["tool"]);
  const [tool] = result.installations;
  assert.deepEqual(
    [tool.manager, tool.updateStatus, tool.availableVersion],
    ["pnpm", "available", "2.0.0"],
  );
  assert.deepEqual(result.advisories.get("pnpm-tool"), []);
  assert.ok(
    result.checkedRoots.includes(pnpmRoot),
    "Read completely: a tool no longer listed is gone",
  );
  assert.ok(result.coverage.includes("pnpm coverage"));
  assert.equal(result.inventoryChecks, "complete");
  assert.equal(result.updateChecks, "complete");

  const unread = await scan(pnpmTools(["tool"], { complete: false, errors: ["pnpm error"] }));
  assert.equal(unread.checkedRoots.includes(pnpmRoot), false, "Earlier rows are kept");
  assert.equal(unread.inventoryChecks, "partial");
  assert.ok(unread.errors.includes("pnpm error"));
});

test("a PC scan reads pnpm's global folder once and hands its tools to the checks", async () => {
  const result = await inspectInventory(
    process.platform,
    "background",
    undefined,
    undefined,
    [absent("npm"), absent("bun")],
    undefined,
    {
      vendors: async (listed) => ({
        installations: [],
        unreadRoots: [],
        coverage: [`vendors saw ${listed.map((item) => item.name).join()}`],
        errors: [],
      }),
      system: async () => null,
      pnpm: async () =>
        pnpmTools(["tool"], {
          installations: pnpmTools(["tool"]).installations.map((item) => ({
            ...item,
            origin: "unknown",
          })),
        }),
    },
  );
  assert.deepEqual(
    result.installations.map((item) => [item.name, item.manager]),
    [["tool", "pnpm"]],
  );
  assert.ok(result.coverage.includes("vendors saw tool"));
});

test("the system package list joins the PC scan; one that cannot be read is an error, not an empty list", async () => {
  const list = {
    updater: "pacman",
    installed: 3,
    foreign: 0,
    held: 0,
    updates: [],
    listsCheckedAt: checkedAt,
    refreshed: true,
  };
  const scan = (system) =>
    inspectInventory(
      process.platform,
      "background",
      undefined,
      undefined,
      [absent("npm"), absent("bun")],
      undefined,
      {
        vendors: async () => ({ installations: [], unreadRoots: [], coverage: [], errors: [] }),
        system,
        pnpm: noPnpm,
      },
    );
  const read = await scan(async () => list);
  assert.deepEqual(read.system, list);
  assert.equal(read.inventoryChecks, "complete");
  assert.equal((await scan(async () => null)).system, null);
  const failed = await scan(async () => {
    throw new Error("pacman");
  });
  assert.equal(failed.system, undefined);
  assert.match(failed.errors.join(), /System packages could not be read/);
  assert.equal(failed.inventoryChecks, "partial");
});

test(
  "npm is neither asked about nor offered for a tool the system installed",
  noPacman,
  async (t) => {
    const { npm } = await fixture(t);
    await packageAt(npm, "gyp");
    await packageAt(npm, "mine");
    const scan = (read) => {
      const calls = [];
      return inspectGlobalSources(
        [source("npm", npm), absent("bun")],
        undefined,
        undefined,
        registry(calls),
        undefined,
        read,
      ).then((result) => ({
        result,
        calls,
        tool: (name) => result.installations.find((item) => item.name === name),
      }));
    };
    const { host } = systemPc();
    const owned = await scan((files, signal) => readSystemPackages(files, signal, host));
    assert.deepEqual(owned.calls, ["mine"]);
    const gyp = owned.tool("gyp");
    assert.deepEqual(gyp.system, { package: "node-gyp", updater: "pacman" });
    assert.equal("origin" in gyp, false, "Nothing may take it for a public npm package");
    assert.deepEqual([gyp.updateStatus, gyp.availableVersion], ["current", null]);
    assert.deepEqual([gyp.source, gyp.scope], ["Arch package", "machine"]);
    assert.equal(owned.tool("mine").availableVersion, "2.0.0");
    assert.equal(owned.result.updateChecks, "complete");
    assert.deepEqual(owned.result.errors, []);

    const failed = await scan(async () => {
      throw new Error("pacman");
    });
    assert.deepEqual(failed.calls, [], "Unknown ownership is not npm's");
    assert.equal(failed.tool("mine").origin, "unknown");
    assert.match(failed.result.errors.join(), /ownership of global tools could not be checked/);
  },
);

test(
  "a PC whose only global tools are system packages has a complete update check",
  noPacman,
  async (t) => {
    const { npm } = await fixture(t);
    await packageAt(npm, "gyp");
    const result = await inspectGlobalSources(
      [source("npm", npm), absent("bun")],
      undefined,
      undefined,
      async () => assert.fail("npm is not asked"),
      undefined,
      (files, signal) => readSystemPackages(files, signal, systemPc().host),
    );
    assert.equal(result.updateChecks, "complete");
  },
);

test("vendor-installed CLIs join the PC scan and soften a failed one", async () => {
  const row = (updateStatus) => ({
    id: "vendor-row",
    rootId: "vendor-root",
    name: "Claude Code",
    version: "2.0.0",
    vendor: "claude",
    source: "Claude installer",
    scope: "user",
    channel: "Stable",
    availableVersion: null,
    updateStatus,
    updateCheckedAt: null,
  });
  const run = async (previous, vendor) => {
    const calls = [];
    const result = await inspectInventory(
      process.platform,
      "background",
      undefined,
      undefined,
      previous,
      undefined,
      {
        vendors: async (listed) => {
          calls.push([...listed]);
          return { installations: [], unreadRoots: [], coverage: [], errors: [], ...vendor };
        },
        system: async () => null,
        pnpm: noPnpm,
      },
    );
    return { result, calls };
  };
  const absentSources = [absent("npm"), absent("bun")];
  const { result, calls } = await run(absentSources, {
    installations: [row("current")],
    unreadRoots: ["unread"],
    coverage: ["vendor coverage"],
    errors: ["vendor error"],
  });
  assert.deepEqual(calls, [[]], "receives the npm and Bun rows as listed");
  assert.deepEqual(result.installations, [row("current")]);
  assert.deepEqual(result.unreadVendorRoots, ["unread"]);
  assert.ok(result.coverage.includes("vendor coverage") && result.errors.includes("vendor error"));
  assert.equal(result.inventoryChecks, "partial");
  assert.equal(result.updateChecks, "partial");

  const noRoot = [{ ...absent("npm"), status: "detected" }, absent("bun")];
  const failed = await run(noRoot, { installations: [row("current")] });
  assert.equal(failed.result.inventoryChecks, "partial");
  assert.equal(failed.result.updateChecks, "partial");
  const unchecked = await run(noRoot, { installations: [row("unknown")] });
  assert.equal(unchecked.result.inventoryChecks, "partial");
  assert.equal(unchecked.result.updateChecks, "failed", "no row was checked");
  const none = await run(noRoot, {});
  assert.equal(none.result.inventoryChecks, "failed");
  assert.equal(none.result.updateChecks, "failed");
});

test("npm and Bun rows reach the vendor search, and a checked vendor row softens an unsupported scan", async (t) => {
  const { npm, bun } = await fixture(t);
  await packageAt(bun, "copied-local");
  await writeFile(
    join(bun, "..", "package.json"),
    JSON.stringify({ dependencies: { "copied-local": "file:../local" } }),
  );
  const listed = [];
  const vendor =
    (updateStatus: "available" | "current" | "unknown") =>
    async (
      rows: readonly import("@versionstead/contracts/monitoring").Installation[],
    ): Promise<import("../dist/adapters/vendor-tools.js").VendorResult> => {
      listed.push(rows.map((row) => `${row.manager}:${row.name}`));
      return {
        installations: [
          {
            id: "v",
            name: "Codex",
            version: "1.0.0",
            vendor: "codex",
            source: "Codex installer",
            scope: "user",
            channel: "Stable",
            availableVersion: null,
            updateStatus,
            updateCheckedAt: null,
          },
        ],
        unreadRoots: [],
        coverage: [],
        errors: [],
      };
    };
  const sources = [source("npm", npm), source("bun", bun)];
  const inspect = (updateStatus) =>
    inspectInventory(process.platform, "background", undefined, undefined, sources, undefined, {
      vendors: vendor(updateStatus),
      system: async () => null,
      pnpm: noPnpm,
    });
  const checked = await inspect("current");
  assert.deepEqual(listed, [["bun:copied-local"]]);
  assert.equal(checked.updateChecks, "partial");
  assert.equal((await inspect("unknown")).updateChecks, "unsupported");
});
