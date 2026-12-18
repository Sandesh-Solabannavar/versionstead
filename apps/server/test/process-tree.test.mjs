// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopProcessTree } from "../dist/adapters/process-tree.js";
import { gone } from "./processes.mjs";

// A group leader that prints "ready" once its SIGTERM handler is installed and "term" when it runs.
async function leader(onTerm) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `process.on('SIGTERM',()=>{process.stdout.write('term');${onTerm}}); setInterval(()=>{},1000); process.stdout.write('ready')`,
    ],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise((resolve) => child.once("close", resolve));
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  while (!output.includes("ready")) await once(child.stdout, "data");
  return { child, exited, output: () => output };
}

const posix = { skip: process.platform === "win32", timeout: 5000 };

test("a process group that ignores SIGTERM is killed after the grace period", posix, async () => {
  const { child, exited, output } = await leader("");
  const started = performance.now();
  await stopProcessTree(child, exited, 200);
  const elapsed = performance.now() - started;
  assert.match(output(), /term/, "SIGTERM comes first");
  assert(elapsed >= 190 && elapsed < 2000, `stopped after ${elapsed} ms`);
  assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
});

test("a process group that exits on SIGTERM is not held for the grace period", posix, async () => {
  const { child, exited, output } = await leader("process.exit(0)");
  const started = performance.now();
  await stopProcessTree(child, exited, 1000);
  assert.match(output(), /term/);
  assert(performance.now() - started < 900);
});

// Spawned the way both callers spawn: its own group on POSIX, a taskkill /T tree on Windows.
test(
  "a stop ends the whole tree, including a grandchild that holds no pipe",
  { timeout: 15_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "versionstead-tree-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const pidFile = join(dir, "grandchild.pid");
    const grandchild = `setInterval(()=>{},1000); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`;
    const child = spawn(
      process.execPath,
      [
        "-e",
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }); setInterval(()=>{},1000)`,
      ],
      {
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exited = new Promise((resolve) => child.once("close", resolve));
    let pid;
    while (!pid) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      pid = Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined;
    }
    await stopProcessTree(child, exited, 200);
    assert(gone(pid), "the grandchild is gone");
  },
);
