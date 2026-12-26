import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MOCK_UPDATE_PORT,
  githubRepository,
  outsideFolder,
  releaseVersion,
  removeSharedWrite,
  resolvePublishConfig,
  sha256sums,
  stageParent,
  validateMockUpdateOptions,
} from "./dist.mjs";

test("the release version must agree everywhere and with the tag", () => {
  const all = {
    root: "0.2.0",
    desktop: "0.2.0",
    server: "0.2.0",
    web: "0.2.0",
    contracts: "0.2.0",
  };
  assert.equal(releaseVersion(all, "v0.2.0"), "0.2.0");
  assert.equal(releaseVersion(all), "0.2.0");
  assert.throws(() => releaseVersion(all, "v0.2.1"), /tag v0\.2\.1/);
  assert.throws(() => releaseVersion(all, "0.2.0"), /tag 0\.2\.0/);
  assert.throws(() => releaseVersion({ ...all, desktop: "0.2.1" }), /desktop/);
  assert.throws(() => releaseVersion({ ...all, server: "0.3.0" }), /server/);
  assert.throws(() => releaseVersion({ ...all, web: "0.3.0" }), /web/);
  assert.throws(() => releaseVersion({ ...all, contracts: "0.3.0" }), /contracts/);
});

test("SHA256SUMS lists each file's hash and name", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "versionstead-sums-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "a.txt"), "abc");
  await writeFile(join(dir, "b.txt"), "");
  assert.equal(
    await sha256sums([join(dir, "a.txt"), join(dir, "b.txt")]),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  a.txt\n" +
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  b.txt\n",
  );
});

test(
  "packaged files lose group and other write access and keep the rest",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "versionstead-modes-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "app"), "");
    await chmod(join(dir, "sub", "app"), 0o777);
    await removeSharedWrite(dir);
    assert.equal((await stat(join(dir, "sub", "app"))).mode & 0o7777, 0o755);
  },
);

test("the stage counts as outside the repository on another drive, a sibling path or another folder", () => {
  const repo = "D:\\a\\vs\\vs";
  const stage = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\versionstead-stage-ab\\app";
  assert.equal(outsideFolder(repo, stage, win32), true);
  assert.equal(outsideFolder(repo, "D:\\Temp\\versionstead-stage-ab\\app", win32), true);
  assert.equal(outsideFolder(repo, "D:\\a\\vs\\vs-stage\\app", win32), true);
  assert.equal(outsideFolder(repo, "D:\\a\\vs\\vs\\..stage\\app", win32), false);
  assert.equal(outsideFolder(repo, "d:\\A\\VS\\vs\\stage\\app", win32), false);
  assert.equal(outsideFolder(repo, repo, win32), false);
  assert.equal(outsideFolder("/repo", "/tmp/versionstead-stage-ab/app", posix), true);
  assert.equal(outsideFolder("/repo", "/repo/stage/app", posix), false);
});

test("the GitHub repository comes from an owner/repo slug or a github.com remote, else a fixed error", () => {
  const expected = { owner: "Sandesh-Solabannavar", repo: "versionstead" };
  for (const value of [
    "Sandesh-Solabannavar/versionstead",
    "https://github.com/Sandesh-Solabannavar/versionstead.git",
    "https://github.com/Sandesh-Solabannavar/versionstead",
    "git@github.com:Sandesh-Solabannavar/versionstead.git",
    "ssh://git@github.com/Sandesh-Solabannavar/versionstead.git",
  ])
    assert.deepEqual(githubRepository(value), expected, value);
  assert.deepEqual(githubRepository("o/my.repo_1"), { owner: "o", repo: "my.repo_1" });
  for (const value of [
    undefined,
    "",
    "versionstead",
    "o/..",
    "-o/r",
    "o/r/extra",
    "o/r;rm -rf",
    "https://gitlab.com/o/r.git",
    "https://token@github.com/o/r.git",
    "o/r\n",
  ])
    assert.throws(
      () => githubRepository(value),
      (error) =>
        error instanceof Error &&
        !error.message.includes("token") &&
        /GITHUB_REPOSITORY/.test(error.message),
      String(value),
    );
});

test("the stage sits on the repository's drive, since pnpm deploy cannot target another one", () => {
  const temp = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp";
  assert.equal(stageParent("D:\\a\\vs\\vs", temp, win32), "D:\\a\\vs");
  assert.equal(stageParent("c:\\src\\vs", temp, win32), temp);
  assert.equal(stageParent("/home/me/vs", "/tmp", posix), "/tmp");
});

test("resolvePublishConfig chooses GitHub for releases and loopback generic feed for --mock-updates", () => {
  assert.deepEqual(
    resolvePublishConfig({
      mockUpdates: false,
      repository: "Sandesh-Solabannavar/versionstead",
    }),
    {
      outputDir: "release",
      publish: { provider: "github", owner: "Sandesh-Solabannavar", repo: "versionstead" },
    },
  );
  assert.deepEqual(resolvePublishConfig({ mockUpdates: true }), {
    outputDir: "release-mock",
    publish: {
      provider: "generic",
      url: `http://127.0.0.1:${DEFAULT_MOCK_UPDATE_PORT}`,
      useMultipleRangeRequest: false,
    },
  });
  assert.deepEqual(resolvePublishConfig({ mockUpdates: true, mockUpdatePort: "5555" }), {
    outputDir: "release-mock",
    publish: {
      provider: "generic",
      url: "http://127.0.0.1:5555",
      useMultipleRangeRequest: false,
    },
  });
  assert.throws(
    () => validateMockUpdateOptions({ mockUpdates: false, mockUpdatePort: "5555" }),
    /--mock-update-port requires --mock-updates/,
  );
  assert.throws(
    () => resolvePublishConfig({ mockUpdates: true, tag: "v0.4.0" }),
    /--mock-updates cannot be combined with --tag/,
  );
  assert.throws(
    () => resolvePublishConfig({ mockUpdates: true, mockUpdatePort: "0" }),
    /port must be an integer/,
  );
});

test("a failure exits with 1 even when a dependency ends the process with 0", () => {
  // What electron-builder's async-exit-hook does once it is loaded.
  const hook = "data:text/javascript,process.on('beforeExit', () => process.exit(0))";
  const script = fileURLToPath(new URL("./dist.mjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", hook, script, "no-such-target"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.match(result.stderr, /name one target/);
  assert.equal(result.status, 1);
});
