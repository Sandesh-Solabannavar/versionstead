import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopProcessTree } from "../dist/adapters/process-tree.js";
import { gone } from "./processes.ts";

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

// The grandchild's parent exits at once, so neither a process group nor taskkill /T reaches it, and it
// keeps the child's output pipes open: the stop must still return instead of waiting for them.
test(
  "a stop returns even when an escaped grandchild holds the output pipes",
  { timeout: 15_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "versionstead-tree-"));
    const pidFile = join(dir, "escaped.pid");
    let pid;
    t.after(async () => {
      if (pid) {
        try {
          process.kill(pid);
        } catch {
          // Already gone.
        }
      }
      await rm(dir, { recursive: true, force: true });
    });
    const escaped = `setInterval(()=>{},1000); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`;
    const middle = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(escaped)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref()`;
    const child = spawn(
      process.execPath,
      [
        "-e",
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(middle)}], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(()=>{},1000)`,
      ],
      {
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exited = new Promise((resolve) => child.once("close", resolve));
    while (!pid) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      pid = Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined;
    }
    const started = performance.now();
    await stopProcessTree(child, exited, 200);
    assert(performance.now() - started < 5000, "the stop did not wait on the held pipes");
    assert(!gone(pid), "the escaped grandchild was out of reach, so the pipes were really held");
  },
);

test("stopProcessTree returns within maxWaitMs even if the exited promise never settles", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const started = performance.now();
  await stopProcessTree(child, new Promise(() => {}), 50, 150);
  assert(performance.now() - started < 2000);
});
