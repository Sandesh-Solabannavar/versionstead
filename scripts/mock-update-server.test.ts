import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseByteRange, startMockUpdateServer } from "./mock-update-server.mjs";

test("parseByteRange handles explicit, open-ended, suffix, and invalid byte ranges", () => {
  assert.deepEqual(parseByteRange("bytes=0-3", 10), { start: 0, end: 3 });
  assert.deepEqual(parseByteRange("bytes=4-", 10), { start: 4, end: 9 });
  assert.deepEqual(parseByteRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(parseByteRange("bytes=0-99", 10), { start: 0, end: 9 });
  assert.equal(parseByteRange("bytes=10-12", 10), null);
  assert.equal(parseByteRange("bytes=5-2", 10), null);
  assert.equal(parseByteRange("bytes=-", 10), null);
  assert.equal(parseByteRange("items=0-3", 10), null);
});

test("mock update server serves files, supports HTTP byte ranges, and blocks traversal or symlink escapes", async (t) => {
  const outer = await mkdtemp(join(tmpdir(), "vs-mock-update-"));
  const root = join(outer, "release-mock");
  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(outer, "secret.txt"), "top-secret");
  await writeFile(join(root, "latest.yml"), "version: 0.5.0\n");
  await writeFile(join(root, "installer.bin"), "0123456789");
  if (process.platform !== "win32") {
    await symlink(join(outer, "secret.txt"), join(root, "escape.txt"));
  }
  const server = await startMockUpdateServer({ rootDir: root, port: 0 });
  t.after(async () => {
    await server.close();
    await rm(outer, { recursive: true, force: true });
  });

  // Full GET and HEAD.
  const full = await fetch(`${server.origin}/latest.yml`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(await full.text(), "version: 0.5.0\n");

  const head = await fetch(`${server.origin}/latest.yml`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "15");
  assert.equal(await head.text(), "");

  // Partial 206 range for differential blockmaps, plus 416 for out-of-bounds range.
  const partial = await fetch(`${server.origin}/installer.bin`, {
    headers: { Range: "bytes=2-5" },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(await partial.text(), "2345");

  const badRange = await fetch(`${server.origin}/installer.bin`, {
    headers: { Range: "bytes=20-30" },
  });
  assert.equal(badRange.status, 416);

  // Method enforcement.
  const post = await fetch(`${server.origin}/latest.yml`, { method: "POST" });
  assert.equal(post.status, 405);

  // Traversal, directory, and symlink escape must all return 404.
  for (const path of ["/%2e%2e/secret.txt", "/sub", "/missing.yml", "/%00"]) {
    const res = await fetch(`${server.origin}${path}`);
    assert.equal(res.status, 404, path);
  }
  if (process.platform !== "win32") {
    const escaped = await fetch(`${server.origin}/escape.txt`);
    assert.equal(escaped.status, 404);
  }
});
