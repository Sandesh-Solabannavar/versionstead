import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { releaseVersion, sha256sums } from "./dist-win.mjs";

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
