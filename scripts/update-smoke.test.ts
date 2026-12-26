import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { feedRelease } from "./update-smoke.mjs";

test("the update smoke reads the version and file a feed names", () => {
  const yml = [
    "version: 0.4.22",
    "files:",
    "  - url: Versionstead-x86_64.AppImage",
    "    sha512: abc==",
    "    size: 10",
    "path: Versionstead-x86_64.AppImage",
    "sha512: abc==",
    "releaseDate: '2026-12-25T20:49:19.069Z'",
    "",
  ].join("\n");
  assert.deepEqual(feedRelease(yml), { version: "0.4.22", path: "Versionstead-x86_64.AppImage" });
  // A file outside the folder, or a feed with a field missing, is refused.
  for (const wrong of [
    yml.replace("path: Versionstead-x86_64.AppImage", "path: ../other.AppImage"),
    yml.replace("version: 0.4.22\n", ""),
    yml.replace("version: 0.4.22", "version: latest"),
    "",
  ])
    assert.throws(() => feedRelease(wrong), /names no version and file/);
});

test("the update smoke refuses to run outside CI or a machine marked as throwaway", () => {
  const run = spawnSync(process.execPath, ["scripts/update-smoke.mjs", "a", "b"], {
    cwd: new URL("..", import.meta.url),
    env: { PATH: process.env.PATH },
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /runs only on/);
});
