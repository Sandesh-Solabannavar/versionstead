import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compileCacheDirectory,
  handleStdioError,
  installStdioErrorGuards,
  pruneIdleEngines,
} from "../dist/process-bootstrap.js";

test("handleStdioError ignores EPIPE, ENOSPC, and EDQUOT and rethrows anything else", () => {
  assert.doesNotThrow(() => handleStdioError({ code: "EPIPE" }));
  assert.doesNotThrow(() => handleStdioError({ code: "ENOSPC" }));
  const edquot = osConstants.errno.EDQUOT;
  if (edquot !== undefined) {
    assert.doesNotThrow(() => handleStdioError({ code: "UNKNOWN", errno: -edquot }));
  }
  const unexpected = Object.assign(new Error("boom"), { code: "EACCES" });
  assert.throws(() => handleStdioError(unexpected), /boom/);
});

test("installStdioErrorGuards absorbs broken-pipe errors on stdout and stderr", () => {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  installStdioErrorGuards(stdout as any, stderr as any);
  assert.doesNotThrow(() => stdout.emit("error", { code: "EPIPE" }));
  assert.doesNotThrow(() => stderr.emit("error", { code: "ENOSPC" }));
});

test("compileCacheDirectory keeps Linux caches in per-user XDG cache and uses tmpdir elsewhere", () => {
  assert.equal(
    compileCacheDirectory("linux", { XDG_CACHE_HOME: "/home/u/.xdg" }, "/home/u", "/tmp"),
    "/home/u/.xdg/versionstead/compile-cache",
  );
  assert.equal(
    compileCacheDirectory("linux", {}, "/home/u", "/tmp"),
    "/home/u/.cache/versionstead/compile-cache",
  );
  assert.equal(
    compileCacheDirectory("darwin", {}, "/Users/u", "/var/folders/tmp"),
    "/var/folders/tmp/versionstead/compile-cache",
  );
  assert.equal(
    compileCacheDirectory("win32", {}, "C:\\Users\\u", "C:\\Temp"),
    "C:\\Temp/versionstead/compile-cache".replace(/\//g, process.platform === "win32" ? "\\" : "/"),
  );
});

test("thin bin.js enables the compile cache before dynamic-importing the coordinator graph", async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), "vs-compile-cache-run-"));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const binPath = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
  const env = { ...process.env };
  delete env.NODE_COMPILE_CACHE;
  delete env.APPIMAGE;
  // On Linux, compileCacheDirectory uses XDG_CACHE_HOME; on macOS/Windows it uses TMPDIR/TEMP.
  env.XDG_CACHE_HOME = cacheHome;
  env.TMPDIR = cacheHome;
  env.TEMP = cacheHome;
  env.TMP = cacheHome;
  const run = spawnSync(process.execPath, [binPath, "--help"], {
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(run.status, 0);
  const cacheRoot = join(cacheHome, "versionstead", "compile-cache");
  assert.equal(existsSync(cacheRoot), true, "compile cache directory should be created");
  const entries = await readdir(cacheRoot, { recursive: true, withFileTypes: true });
  const fileCount = entries.filter((entry) => entry.isFile()).length;
  // Static imports in coordinator-entry.js must be compiled after enableCompileCache, producing dozens of cached files.
  assert.ok(fileCount > 20, `expected >20 cached module files, got ${fileCount}`);
});

test("pruneIdleEngines removes engine caches older than 14 days while preserving the active and non-engine entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-compile-cache-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stale = join(root, "v24.0.0-x64-abcdef01");
  const recent = join(root, "v24.1.0-x64-12345678");
  const active = join(root, "v24.2.0-x64-deadbeef");
  const unrelated = join(root, "keep-me");
  for (const dir of [stale, recent, active, unrelated]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "entry"), "x");
  }
  const now = new Date("2026-12-20T00:00:00.000Z");
  const twentyDaysAgo = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1_000);
  const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1_000);
  await utimes(stale, twentyDaysAgo, twentyDaysAgo);
  await utimes(active, twentyDaysAgo, twentyDaysAgo);
  await utimes(recent, twoDaysAgo, twoDaysAgo);
  await utimes(unrelated, twentyDaysAgo, twentyDaysAgo);

  await pruneIdleEngines(root, active, now);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(active), true);
  assert.equal(existsSync(unrelated), true);
  assert.equal((await stat(active)).mtimeMs, now.getTime());
});
