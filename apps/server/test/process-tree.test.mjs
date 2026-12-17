import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { stopProcessTree } from "../dist/adapters/process-tree.js";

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
