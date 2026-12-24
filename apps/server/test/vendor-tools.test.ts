// @ts-check
import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import test from "node:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runBounded } from "../dist/adapters/tool-paths.js";
import {
  inspectVendorTools,
  latestVendorVersion,
  readVendorInstallation,
  vendorHost,
  vendorLocation,
} from "../dist/adapters/vendor-tools.js";

/** @typedef {import("@versionstead/contracts/monitoring").Installation} Installation */

const windows = process.platform === "win32";
const exe = (name) => (windows ? `${name}.exe` : name);
const antigravityFeed =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const claudeFeed = "https://downloads.claude.ai/claude-code-releases";
const codexFeed = "https://releases.openai.com/codex/channels/latest";

async function temporary(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "versionstead-vendor-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function standIn(path) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "");
  await chmod(path, 0o755);
  return path;
}

/** A host whose files are stand-ins: `outputs` answers --version by path, `feeds` answers requests by URL. */
async function fixture(t, { home = undefined, env = {} } = {}) {
  const base = home ?? (await temporary(t));
  const outputs = new Map();
  const feeds = new Map();
  const runs = [];
  const requests = [];
  /** Files the system package manager owns, by path; never this machine's own pacman. */
  const owned = new Map();
  const host = vendorHost({
    system: async (files) =>
      new Map(
        [...files.keys()].filter((path) => owned.has(path)).map((path) => [path, owned.get(path)]),
      ),
    env: { LOCALAPPDATA: join(base, "AppData", "Local"), ...env },
    home: base,
    directories: [],
    // Never this machine's own administrator settings.
    managedSettings: join(base, "managed"),
    run: async (file, args, options) => {
      runs.push({ file, args, options });
      if (!outputs.has(file)) throw new Error(`failed: ${file}`);
      return outputs.get(file);
    },
    fetcher: async (url, options) => {
      requests.push({ url, options });
      if (!feeds.has(url)) return new Response("missing", { status: 404 });
      return new Response(feeds.get(url));
    },
  });
  return { base, host, outputs, feeds, runs, requests, owned };
}
async function installClaude(base, version, data = join(base, ".local", "share")) {
  const launcher = join(base, ".local", "bin", exe("claude"));
  if (windows) return standIn(launcher);
  const target = await standIn(join(data, "claude", "versions", version));
  await mkdir(dirname(launcher), { recursive: true });
  await symlink(target, launcher);
  return launcher;
}
async function installCodex(base, version, codexHome = join(base, ".codex")) {
  const standalone = join(codexHome, "packages", "standalone");
  await standIn(join(standalone, "releases", version, "bin", exe("codex")));
  await symlink(join(standalone, "releases", version), join(standalone, "current"), "junction");
  return join(standalone, "current", "bin", exe("codex"));
}
const installAntigravity = (base) =>
  standIn(
    windows
      ? join(base, "AppData", "Local", "agy", "bin", "agy.exe")
      : join(base, ".local", "bin", "agy"),
  );

test("each vendor location follows its platform and environment", () => {
  const location = (tool, platform, env = {}) =>
    vendorLocation(
      tool,
      vendorHost({ platform, env, home: platform === "win32" ? "C:\\Users\\o" : "/home/o" }),
    );
  for (const platform of ["linux", "darwin"])
    assert.deepEqual(location("claude", platform), {
      executable: "/home/o/.local/bin/claude",
      codexHome: null,
    });
  assert.equal(location("claude", "win32")?.executable, "C:\\Users\\o\\.local\\bin\\claude.exe");
  const codex = {
    executable: "/home/o/.codex/packages/standalone/current/bin/codex",
    codexHome: "/home/o/.codex",
  };
  assert.deepEqual(location("codex", "linux"), codex);
  assert.deepEqual(location("codex", "linux", { CODEX_HOME: "relative/codex" }), codex);
  assert.deepEqual(location("codex", "win32", { CODEX_HOME: "D:\\cx" }), {
    executable: "D:\\cx\\packages\\standalone\\current\\bin\\codex.exe",
    codexHome: "D:\\cx",
  });
  assert.equal(location("antigravity", "linux")?.executable, "/home/o/.local/bin/agy");
  assert.equal(
    location("antigravity", "win32", { LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local" })?.executable,
    "C:\\Users\\o\\AppData\\Local\\agy\\bin\\agy.exe",
  );
  assert.equal(location("antigravity", "win32"), null);
});

test("Claude is proven by a launcher that links into its versions folder", async (t) => {
  const { base, host, outputs } = await fixture(t);
  assert.equal(await readVendorInstallation("claude", host), null);
  const launcher = await installClaude(base, "2.1.353");
  outputs.set(launcher, "2.1.353 (Claude Code)\n");
  assert.equal((await readVendorInstallation("claude", host))?.source, "Claude installer");
});

test("Claude's versions folder follows XDG_DATA_HOME", { skip: windows }, async (t) => {
  const data = await temporary(t);
  const { base, host, outputs } = await fixture(t, { env: { XDG_DATA_HOME: data } });
  outputs.set(await installClaude(base, "2.1.353", data), "2.1.353\n");
  assert.equal((await readVendorInstallation("claude", host))?.version, "2.1.353");
  // The same link is not the vendor's once its data lives elsewhere.
  assert.equal(await readVendorInstallation("claude", { ...host, env: {} }), null);
});

test("a regular file at Claude's location is another copy", { skip: windows }, async (t) => {
  const { base, host, outputs, requests } = await fixture(t);
  const path = await standIn(join(base, ".local", "bin", "claude"));
  outputs.set(path, "2.1.353\n");
  assert.equal(await readVendorInstallation("claude", host), null);
  const { installations } = await inspectVendorTools([], undefined, host);
  assert.deepEqual(
    installations.map((item) => [item.source, item.origin, item.updateStatus]),
    [["Other install", "unknown", "unknown"]],
  );
  assert.deepEqual(requests, []);
});

test("Codex is proven only inside its standalone packages folder", async (t) => {
  const { base, host, outputs } = await fixture(t);
  const path = await installCodex(base, "0.179.0");
  outputs.set(path, "codex-cli 0.179.0\n");
  assert.equal((await readVendorInstallation("codex", host))?.source, "Codex installer");

  const elsewhere = await fixture(t);
  await standIn(join(elsewhere.base, "build", "bin", exe("codex")));
  const standalone = join(elsewhere.base, ".codex", "packages", "standalone");
  await mkdir(standalone, { recursive: true });
  await symlink(join(elsewhere.base, "build"), join(standalone, "current"), "junction");
  assert.equal(await readVendorInstallation("codex", elsewhere.host), null);
  assert.deepEqual(elsewhere.runs, []);
});

test("Antigravity is proven by a regular file, not a link", async (t) => {
  const { base, host, outputs } = await fixture(t);
  const path = await installAntigravity(base);
  outputs.set(path, "1.6.1\n");
  assert.equal(
    (await readVendorInstallation("antigravity", host))?.source,
    "Antigravity installer",
  );
  if (windows) return; // File links need a privilege there.
  await rm(path);
  await symlink(await standIn(join(base, "elsewhere", "agy")), path);
  assert.equal(await readVendorInstallation("antigravity", host), null);
});

test("installs are proven in a home with a space that is reached through a link", async (t) => {
  const base = await temporary(t);
  await mkdir(join(base, "real"));
  const home = join(base, "owner home");
  await symlink(join(base, "real"), home, "junction");
  const { host, outputs } = await fixture(t, { home });
  outputs.set(await installClaude(home, "2.1.353"), "2.1.353\n");
  outputs.set(await installCodex(home, "0.179.0"), "0.179.0\n");
  assert.equal((await readVendorInstallation("claude", host))?.version, "2.1.353");
  assert.equal((await readVendorInstallation("codex", host))?.version, "0.179.0");
});

test("the id changes with the version and the root id does not", async (t) => {
  const { base, host, outputs, runs } = await fixture(t);
  const path = await installClaude(base, "2.1.340");
  outputs.set(path, "2.1.340\n");
  const before = await readVendorInstallation("claude", host);
  outputs.set(path, "2.1.353\n");
  const after = await readVendorInstallation("claude", host);
  assert.match(before?.id ?? "", /^[0-9a-f]{32}$/);
  assert.match(before?.rootId ?? "", /^[0-9a-f]{32}$/);
  assert.notEqual(after?.id, before?.id);
  assert.equal(after?.rootId, before?.rootId);
  assert.deepEqual(runs[0], {
    file: path,
    args: ["--version"],
    options: {
      timeout: 15000,
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", DISABLE_AUTOUPDATER: "1" },
    },
  });
});

test("the bounded probe applies a caller's time limit and environment", async () => {
  const print = "process.stdout.write(process.env.DISABLE_AUTOUPDATER ?? 'unset')";
  assert.equal(
    await runBounded(process.execPath, ["-e", print], { env: { DISABLE_AUTOUPDATER: "1" } }),
    "1",
  );
  await assert.rejects(
    runBounded(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { timeout: 200 }),
  );
});

test("a version is read from each CLI's own output", async (t) => {
  const { base, host, outputs } = await fixture(t);
  const path = await installClaude(base, "any");
  for (const [output, version] of [
    ["2.1.353 (Claude Code)\n", "2.1.353"],
    ["codex-cli 0.179.0\n", "0.179.0"],
    ["1.6.1\n", "1.6.1"],
  ]) {
    outputs.set(path, output);
    assert.equal((await readVendorInstallation("claude", host))?.version, version);
  }
  const unread = { message: "Claude Code: the installed version could not be read." };
  outputs.set(path, "no version here");
  await assert.rejects(readVendorInstallation("claude", host), unread);
  outputs.delete(path);
  await assert.rejects(readVendorInstallation("claude", host), unread);
});

test("Claude's feed follows the owner's update channel", async (t) => {
  const { base, host, feeds, requests } = await fixture(t);
  feeds.set(`${claudeFeed}/latest`, "2.1.353\n");
  feeds.set(`${claudeFeed}/stable`, "2.1.340");
  const requested = async (changes = {}) => {
    requests.length = 0;
    await latestVendorVersion("claude", { ...host, ...changes });
    return requests.map((request) => request.url);
  };
  const settings = join(base, ".claude", "settings.json");
  assert.deepEqual(await requested(), [`${claudeFeed}/latest`]);
  assert.equal(requests[0]?.options.headers, undefined);
  await mkdir(dirname(settings));
  await writeFile(settings, '{"autoUpdatesChannel":"stable"}');
  assert.deepEqual(await requested(), [`${claudeFeed}/stable`]);
  for (const text of ["{", "null", '{"autoUpdatesChannel":"../other"}']) {
    await writeFile(settings, text);
    assert.deepEqual(await requested(), [`${claudeFeed}/latest`]);
  }
  const custom = join(base, "custom config");
  await mkdir(custom);
  await writeFile(join(custom, "settings.json"), '{"autoUpdatesChannel":"stable"}');
  const env = { ...host.env, CLAUDE_CONFIG_DIR: custom };
  assert.deepEqual(await requested({ env }), [`${claudeFeed}/stable`]);
  const managed = join(base, "managed", "managed-settings.json");
  await mkdir(dirname(managed));
  await writeFile(managed, '{"autoUpdatesChannel":"latest"}');
  assert.deepEqual(await requested({ env }), [`${claudeFeed}/latest`]);
  await writeFile(managed, "{}");
  assert.deepEqual(await requested({ env }), [`${claudeFeed}/stable`]);
  if (windows) return; // File links need a privilege there.
  // Settings kept in a dotfiles folder are linked into place.
  await rm(settings);
  await symlink(join(custom, "settings.json"), settings);
  assert.deepEqual(await requested(), [`${claudeFeed}/stable`]);
});

test("Codex and Antigravity versions come from their own feeds", async (t) => {
  const { host, feeds, requests } = await fixture(t);
  feeds.set(codexFeed, '{"assets":[],"tag_name":"rust-v0.179.0"}');
  feeds.set(`${antigravityFeed}/linux_amd64.json`, '{"version":"1.6.1"}');
  feeds.set(`${antigravityFeed}/windows_arm64.json`, '{"version":"1.6.1"}');
  assert.equal(await latestVendorVersion("codex", host), "0.179.0");
  /** @type {[NodeJS.Platform, string][]} */
  const machines: readonly [NodeJS.Platform, string][] = [
    ["linux", "x64"],
    ["win32", "arm64"],
  ];
  for (const [platform, arch] of machines)
    assert.equal(await latestVendorVersion("antigravity", { ...host, platform, arch }), "1.6.1");
  assert.deepEqual(
    requests.map((request) => request.url),
    [codexFeed, `${antigravityFeed}/linux_amd64.json`, `${antigravityFeed}/windows_arm64.json`],
  );
});

test("anything but a plain x.y.z release fails the feed check", async (t) => {
  const { host, feeds } = await fixture(t);
  const machine = { ...host, platform: "linux" as const, arch: "x64" };
  const large = " ".repeat(1024 * 1024);
  for (const body of ["<!doctype html><p>2.1.353</p>", "2.1.353-beta.1", "", `2.1.353${large}`]) {
    feeds.set(`${claudeFeed}/latest`, body);
    await assert.rejects(latestVendorVersion("claude", host));
  }
  for (const body of [
    "<!doctype html>",
    "null",
    "{}",
    '{"tag_name":"rust-v0.179.0-alpha.1"}',
    `{"tag_name":"rust-v0.179.0"}${large}`,
  ]) {
    feeds.set(codexFeed, body);
    await assert.rejects(latestVendorVersion("codex", host));
  }
  for (const body of ["{}", '{"version":"1.6.1-beta.1"}', '{"version":16}']) {
    feeds.set(`${antigravityFeed}/linux_amd64.json`, body);
    await assert.rejects(latestVendorVersion("antigravity", machine));
  }
});

test("a vendor install is compared with its vendor's latest release", async (t) => {
  const { base, host, outputs, feeds, requests } = await fixture(t);
  const path = await installClaude(base, "2.1.340");
  outputs.set(path, "2.1.340 (Claude Code)\n");
  feeds.set(`${claudeFeed}/latest`, "2.1.353");
  const behind = await inspectVendorTools([], undefined, host);
  const [row] = behind.installations;
  const { id, rootId, updateCheckedAt, ...rest } = /** @type {Installation} */ (row);
  assert.deepEqual(rest, {
    name: "Claude Code",
    version: "2.1.340",
    source: "Claude installer",
    scope: "user",
    channel: "Stable",
    vendor: "claude",
    availableVersion: "2.1.353",
    updateStatus: "available",
  });
  assert.ok(id && rootId && Number.isFinite(Date.parse(updateCheckedAt ?? "")));
  assert.deepEqual(
    { ...behind, installations: [] },
    {
      installations: [],
      unreadRoots: [],
      coverage: [],
      errors: [],
    },
  );

  for (const version of ["2.1.353", "2.2.0"]) {
    outputs.set(path, version);
    const [current] = (await inspectVendorTools([], undefined, host)).installations;
    assert.equal(current?.updateStatus, "current");
    assert.equal(current?.availableVersion, null);
  }

  requests.length = 0;
  outputs.set(path, "2.2.0-beta.1");
  const [prerelease] = (await inspectVendorTools([], undefined, host)).installations;
  assert.equal(prerelease?.channel, "Prerelease");
  assert.equal(prerelease?.updateStatus, "unknown");
  assert.deepEqual(requests, []);
});

test("a failed check is reported and never reads as current", async (t) => {
  const { base, host, outputs } = await fixture(t);
  const path = await installClaude(base, "2.1.340");
  outputs.set(path, "2.1.340");
  const unchecked = await inspectVendorTools([], undefined, host);
  assert.deepEqual(
    unchecked.installations.map((item) => [item.version, item.updateStatus]),
    [["2.1.340", "unknown"]],
  );
  assert.deepEqual(unchecked.errors, ["Claude Code: the latest version could not be checked."]);
  assert.deepEqual(unchecked.unreadRoots, []);

  outputs.delete(path);
  const unread = await inspectVendorTools([], undefined, host);
  assert.deepEqual(unread, {
    installations: [],
    unreadRoots: [unchecked.installations[0]?.rootId],
    coverage: [],
    errors: ["Claude Code: the installed version could not be read."],
  });
});

test(
  "an install that cannot be inspected is unread, not missing or another copy",
  { skip: windows || process.getuid?.() === 0 },
  async (t) => {
    const { base, host, outputs, runs } = await fixture(t);
    const path = await installClaude(base, "2.1.340");
    outputs.set(path, "2.1.340");
    const rootId = (await readVendorInstallation("claude", host))?.rootId;
    runs.length = 0;
    const versions = join(base, ".local", "share", "claude", "versions");
    await chmod(versions, 0o000);
    try {
      const directories = [dirname(path)];
      assert.deepEqual(await inspectVendorTools([], undefined, { ...host, directories }), {
        installations: [],
        unreadRoots: [rootId],
        coverage: [],
        errors: ["Claude Code: the installed version could not be read."],
      });
    } finally {
      await chmod(versions, 0o755);
    }
    assert.deepEqual(runs, []);
  },
);

test("a launcher whose target is missing is unread, and other copies are still listed", async (t) => {
  const { base, host, outputs, feeds } = await fixture(t);
  const codex = await installCodex(base, "0.179.0");
  outputs.set(codex, "0.179.0");
  feeds.set(codexFeed, '{"tag_name":"rust-v0.179.0"}');
  const rootIds = [(await readVendorInstallation("codex", host))?.rootId];
  const names = ["Codex"];
  await rm(join(base, ".codex", "packages", "standalone", "releases"), { recursive: true });
  if (!windows) {
    const claude = await installClaude(base, "2.1.340");
    outputs.set(claude, "2.1.340");
    rootIds.unshift((await readVendorInstallation("claude", host))?.rootId);
    names.unshift("Claude Code");
    await rm(join(base, ".local", "share", "claude", "versions", "2.1.340"));
  }
  const errors = names.map((name) => `${name}: the installed version could not be read.`);
  assert.deepEqual(await inspectVendorTools([], undefined, host), {
    installations: [],
    unreadRoots: rootIds,
    coverage: [],
    errors,
  });
  await assert.rejects(readVendorInstallation("codex", host), { message: errors.at(-1) });

  const other = await standIn(join(base, "other", exe("codex")));
  outputs.set(other, "0.170.0");
  const directories = [dirname(other)];
  const result = await inspectVendorTools([], undefined, { ...host, directories });
  assert.deepEqual(
    result.installations.map((item) => [item.version, item.source]),
    [["0.170.0", "Other install"]],
  );
  assert.deepEqual(result.unreadRoots, rootIds);
});

test("an update that lands during the search does not list the vendor install twice", async (t) => {
  const { base, host, outputs, feeds } = await fixture(t);
  const path = await installCodex(base, "0.178.0");
  const standalone = join(base, ".codex", "packages", "standalone");
  const next = join(standalone, "releases", "0.179.0");
  await standIn(join(next, "bin", exe("codex")));
  const bin = join(base, "bin");
  await symlink(dirname(path), bin, "junction");
  for (const file of [path, join(bin, exe("codex")), join(next, "bin", exe("codex"))])
    outputs.set(file, "0.179.0");
  feeds.set(codexFeed, '{"tag_name":"rust-v0.179.0"}');
  let relinked = 0;
  const updating = {
    ...host,
    // Read when the search starts, after the install was proven.
    get directories() {
      relinked++;
      rmSync(join(standalone, "current"));
      symlinkSync(next, join(standalone, "current"), "junction");
      return [bin];
    },
  };
  const result = await inspectVendorTools([], undefined, updating);
  assert.ok(relinked);
  assert.deepEqual(
    result.installations.map((item) => [item.version, item.source]),
    [["0.179.0", "Codex installer"]],
  );
  assert.deepEqual([...result.coverage, ...result.errors, ...result.unreadRoots], []);
});

test("two unreadable copies of one tool give one error and both roots", async (t) => {
  const { base, host } = await fixture(t);
  await installClaude(base, "2.1.340");
  const other = await standIn(join(base, "other", exe("claude")));
  const directories = [dirname(other)];
  const result = await inspectVendorTools([], undefined, { ...host, directories });
  assert.equal(new Set(result.unreadRoots).size, 2);
  assert.deepEqual(result.errors, ["Claude Code: the installed version could not be read."]);
});

test("nothing installed reports nothing and requests nothing", async (t) => {
  const { base, host, runs, requests } = await fixture(t);
  const directories = [join(base, "missing"), base];
  assert.deepEqual(await inspectVendorTools([], undefined, { ...host, directories }), {
    installations: [],
    unreadRoots: [],
    coverage: [],
    errors: [],
  });
  assert.deepEqual([...runs, ...requests], []);
});

test("another copy is listed once and not checked", async (t) => {
  const { base, host, outputs, requests } = await fixture(t);
  const first = await standIn(join(base, "one", exe("claude")));
  const second = await standIn(join(base, "two", exe("claude")));
  outputs.set(first, "2.1.300");
  outputs.set(second, "2.1.200");
  const searching = { ...host, directories: [join(base, "one"), join(base, "two")] };
  const result = await inspectVendorTools([], undefined, searching);
  assert.deepEqual(
    result.installations.map((item) => [
      item.name,
      item.version,
      item.source,
      item.origin,
      item.vendor,
      item.updateStatus,
    ]),
    [["Claude Code", "2.1.300", "Other install", "unknown", "claude", "unknown"]],
  );
  assert.deepEqual(result.coverage, [
    "Claude Code: another copy is listed but not checked or updated.",
  ]);
  assert.deepEqual([...result.errors, ...requests], []);

  outputs.delete(first);
  const unread = await inspectVendorTools([], undefined, searching);
  assert.deepEqual(unread, {
    installations: [],
    unreadRoots: [result.installations[0]?.rootId],
    coverage: [],
    errors: ["Claude Code: the installed version could not be read."],
  });
});

const checkedAt = "2026-12-20T00:00:00.000Z";
const systemPackage = (name, availableVersion = null) => ({
  package: name,
  updater: "pacman",
  availableVersion,
  updateStatus: availableVersion ? "available" : "current",
  checkedAt,
});

test("a copy the system package manager owns is a system package with that check", async (t) => {
  const { base, host, outputs, owned, requests } = await fixture(t);
  const path = await standIn(join(base, "usr", "bin", exe("agy")));
  outputs.set(path, "1.6.4\n");
  owned.set(path, systemPackage("antigravity-cli", "1.7.0"));
  const result = await inspectVendorTools([], undefined, { ...host, directories: [dirname(path)] });
  assert.equal(result.installations.length, 1);
  const [item] = result.installations;
  assert.deepEqual(
    [item.source, item.scope, item.system, item.availableVersion, item.updateStatus],
    [
      "Arch package",
      "machine",
      { package: "antigravity-cli", updater: "pacman" },
      "1.7.0",
      "available",
    ],
  );
  assert.equal(item.updateCheckedAt, checkedAt);
  // Never the vendor's own install: its updater must not replace the system's files.
  assert.equal(item.origin, "unknown");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.coverage, [
    "Antigravity: installed as the Arch package antigravity-cli; compared with this PC's synced package lists, which a scan does not refresh.",
  ]);
  assert.deepEqual(requests, [], "The vendor's feed says nothing about a system package");
});

test(
  "a launcher script in front of a system package's copy is not the install",
  { skip: windows },
  async (t) => {
    const { base, host, outputs, owned, runs } = await fixture(t);
    const launcher = await standIn(join(base, "launchers", "claude"));
    await writeFile(launcher, "#!/bin/bash\nexec somewhere claude\n");
    const real = await standIn(join(base, "usr", "bin", "claude"));
    outputs.set(launcher, "2.1.358 (Claude Code)\n");
    outputs.set(real, "2.1.358 (Claude Code)\n");
    owned.set(real, systemPackage("claude-code"));
    const directories = [dirname(launcher), dirname(real)];
    const result = await inspectVendorTools([], undefined, { ...host, directories });
    assert.deepEqual(
      result.installations.map((item) => [item.system?.package, item.updateStatus]),
      [["claude-code", "current"]],
    );
    assert.deepEqual(
      runs.map((run) => run.file),
      [real],
    );
    assert.ok(result.coverage.some((line) => line.includes("a launcher script comes first")));

    // With nothing owned behind it, the launcher is all there is to list.
    owned.clear();
    const alone = await inspectVendorTools([], undefined, { ...host, directories });
    assert.deepEqual(
      alone.installations.map((item) => [item.source, item.updateStatus]),
      [["Other install", "unknown"]],
    );

    // A program in front is the copy in use, whatever comes later.
    owned.set(real, systemPackage("claude-code"));
    await writeFile(launcher, "\x7fELF");
    const shadowed = await inspectVendorTools([], undefined, { ...host, directories });
    assert.deepEqual(
      shadowed.installations.map((item) => item.source),
      ["Other install"],
    );
  },
);

test("winget's links folder is searched", { skip: !windows }, async (t) => {
  const { base, host, outputs } = await fixture(t);
  const links = join(base, "AppData", "Local", "Microsoft", "WinGet", "Links");
  outputs.set(await standIn(join(links, "codex.exe")), "0.170.0");
  const { installations } = await inspectVendorTools([], undefined, host);
  assert.deepEqual(
    installations.map((item) => [item.name, item.source]),
    [["Codex", "Other install"]],
  );
});

test("a link to the proven Codex is not another copy", async (t) => {
  const { base, host, outputs, feeds } = await fixture(t);
  const path = await installCodex(base, "0.179.0");
  outputs.set(path, "0.179.0");
  feeds.set(codexFeed, '{"tag_name":"rust-v0.179.0"}');
  const bin = join(base, "bin");
  // A folder link, so that Windows can make it too.
  await symlink(dirname(path), bin, "junction");
  const directories = [bin];
  if (!windows) {
    await mkdir(join(base, ".local", "bin"), { recursive: true });
    await symlink(path, join(base, ".local", "bin", "codex"));
    directories.push(join(base, ".local", "bin"));
  }
  const result = await inspectVendorTools([], undefined, { ...host, directories });
  assert.deepEqual(
    result.installations.map((item) => [item.source, item.updateStatus]),
    [["Codex installer", "current"]],
  );
  assert.deepEqual(result.coverage, []);
});

const npmCodex: import("@versionstead/contracts/monitoring").Installation = {
  id: "npm-codex",
  name: "@openai/codex",
  packageId: "@openai/codex",
  manager: "npm",
  version: "0.170.0",
  source: "npm global",
  scope: "user",
  channel: "Stable",
  availableVersion: null,
  updateStatus: "unknown",
};

test("an npm or Bun copy already in the inventory is not listed twice", async (t) => {
  const { base, host, outputs } = await fixture(t);
  const modules = join(base, "lib", "node_modules", "@openai", "codex", "bin");
  outputs.set(await standIn(join(modules, exe("codex"))), "0.170.0");
  const shims = join(base, "bun");
  outputs.set(await standIn(join(shims, exe("codex"))), "0.170.0");
  // Bun's Windows launcher is an .exe with its metadata beside it, outside node_modules.
  await writeFile(join(shims, "codex.bunx"), "");
  for (const directory of [modules, shims]) {
    const searching = { ...host, directories: [directory] };
    assert.deepEqual(
      (await inspectVendorTools([npmCodex], undefined, searching)).installations,
      [],
    );
    assert.deepEqual(
      (await inspectVendorTools([], undefined, searching)).installations.map((item) => item.source),
      ["Other install"],
    );
  }
});

test("a listed npm copy and the vendor's install of one CLI have one row each", async (t) => {
  const { base, host, outputs, feeds } = await fixture(t);
  outputs.set(await installCodex(base, "0.179.0"), "0.179.0");
  feeds.set(codexFeed, '{"tag_name":"rust-v0.179.0"}');
  const npm = await standIn(
    join(base, "lib", "node_modules", "@openai", "codex", "bin", exe("codex")),
  );
  outputs.set(npm, "0.170.0");
  const directories = [dirname(npm)];
  const result = await inspectVendorTools([npmCodex], undefined, { ...host, directories });
  assert.deepEqual(
    result.installations.map((item) => [item.version, item.source, item.updateStatus]),
    [["0.179.0", "Codex installer", "current"]],
  );
  assert.deepEqual([...result.coverage, ...result.errors], []);
});

test("a mise shim is reported and never run", async (t) => {
  const { base, host, runs } = await fixture(t);
  const shims = join(base, "mise", "shims");
  await standIn(join(shims, exe("codex")));
  const result = await inspectVendorTools([], undefined, { ...host, directories: [shims] });
  assert.deepEqual(result, {
    installations: [],
    unreadRoots: [],
    coverage: ["Codex: a mise shim was found and not run."],
    errors: [],
  });
  assert.deepEqual(runs, []);
});

test("an aborted scan is interrupted, not reported as a failed check", async (t) => {
  const { base, host, outputs, runs } = await fixture(t);
  outputs.set(await installClaude(base, "2.1.340"), "2.1.340");
  const interrupted = { message: "The global tool scan was interrupted." };
  await assert.rejects(inspectVendorTools([], AbortSignal.abort(), host), interrupted);
  assert.deepEqual(runs, []);
  const controller = new AbortController();
  const fetcher = async () => {
    controller.abort();
    throw new Error("aborted");
  };
  await assert.rejects(
    inspectVendorTools([], controller.signal, { ...host, fetcher }),
    interrupted,
  );
  // Aborting during `--version` forwards the signal to `host.run` and interrupts immediately.
  const runController = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  await assert.rejects(
    inspectVendorTools([], runController.signal, {
      ...host,
      run: async (_file, _args, options) => {
        receivedSignal = options?.signal;
        runController.abort();
        throw new Error("aborted");
      },
    }),
    interrupted,
  );
  assert.equal(receivedSignal, runController.signal);
});
