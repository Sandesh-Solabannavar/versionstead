// @ts-check
import { readFileSync } from "node:fs";

/**
 * Whether a process has exited. A killed process stays a zombie until its parent, or whatever
 * adopted it, reaps it; where nothing reaps orphans (a container whose PID 1 does not), signal 0
 * still finds it, so on Linux its /proc state decides.
 */
export function gone(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === "ESRCH";
  }
  if (process.platform !== "linux") return false;
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).startsWith("Z");
  } catch {
    return true; // Reaped between the two checks.
  }
}
