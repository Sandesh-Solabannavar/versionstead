import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { test } from "node:test";

import {
  githubRepository,
  outsideFolder,
  releaseVersion,
  sha256sums,
  stageParent,
} from "./dist-win.mjs";

test("the release version must agree everywhere and with the tag", () => {
  assert.equal(
    releaseVersion({ root: "0.2.0", desktop: "0.2.0", server: "0.2.0" }, "v0.2.0"),
    "0.2.0",
  );
  assert.equal(releaseVersion({ root: "0.2.0", desktop: "0.2.0", server: "0.2.0" }), "0.2.0");
  assert.throws(
    () => releaseVersion({ root: "0.2.0", desktop: "0.2.0", server: "0.2.0" }, "v0.2.1"),
    /tag v0\.2\.1/,
  );
  assert.throws(
    () => releaseVersion({ root: "0.2.0", desktop: "0.2.0", server: "0.2.0" }, "0.2.0"),
    /tag 0\.2\.0/,
  );
  assert.throws(
    () => releaseVersion({ root: "0.2.0", desktop: "0.2.1", server: "0.2.0" }),
    /desktop/,
  );
  assert.throws(
    () => releaseVersion({ root: "0.2.0", desktop: "0.2.0", server: "0.3.0" }),
    /server/,
  );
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
