import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Stops a child and everything it started, then waits for `exited`. On POSIX the child must be a
 * group leader (spawned with `detached: true`): SIGTERM first, SIGKILL after `graceMs`, like
 * `taskkill /T` on Windows.
 */
export async function stopProcessTree(
  child: ChildProcess,
  exited: Promise<unknown>,
  graceMs: number,
  maxWaitMs = Math.max(graceMs * 2 + 1000, 3000),
): Promise<void> {
  const pid = child.pid;
  const systemRoot = process.env.SystemRoot;
  // A grandchild that outlives the kill (detached on POSIX, or one taskkill missed) can keep the
  // output pipes open, so `exited` would never settle: let go of them after twice the grace.
  const release = setTimeout(() => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }, graceMs * 2);
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const waitExited = () =>
    Promise.race([
      exited,
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          resolve();
        }, maxWaitMs);
        waitTimer.unref();
      }),
    ]).finally(() => {
      if (waitTimer) clearTimeout(waitTimer);
    });
  if (!pid) child.kill();
  else if (process.platform === "win32") {
    if (systemRoot && isAbsolute(systemRoot))
      await new Promise<void>((resolve) => {
        const killer = spawn(
          join(systemRoot, "System32", "taskkill.exe"),
          ["/PID", String(pid), "/T", "/F"],
          { windowsHide: true, stdio: "ignore", shell: false, timeout: 5000 },
        );
        killer.once("error", () => resolve());
        killer.once("close", () => resolve());
      });
    child.kill();
  } else {
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        // The group has already exited.
      }
    };
    // Signal 0 only asks whether any process is left in the group (EPERM: one that is not ours).
    const groupRunning = () => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Not a group leader (spawned without `detached`), or already gone: stop the child alone.
      child.kill("SIGKILL");
    }
    const giveUp = performance.now() + graceMs * 2;
    const kill = setTimeout(() => signalGroup("SIGKILL"), graceMs);
    await waitExited();
    // A process of the group that ignored SIGTERM and holds no pipe may outlive the child: keep the
    // SIGKILL timer until the group is gone, up to the same limit as the output wait.
    while (groupRunning() && performance.now() < giveUp) await delay(25);
    clearTimeout(kill);
    clearTimeout(release);
    return;
  }
  await waitExited();
  clearTimeout(release);
}
