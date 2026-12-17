import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { stopProcessTree } from "../dist/adapters/process-tree.js";

test(
  "a process group that ignores SIGTERM is killed after the grace period",
  { skip: process.platform === "win32" },
  async () => {
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const exited = new Promise((resolve) => child.once("close", resolve));
    // Let it install its SIGTERM handler, so the grace period is what ends it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = performance.now();
    await stopProcessTree(child, exited, 200);
    assert(performance.now() - started < 2000);
    assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
  },
);
