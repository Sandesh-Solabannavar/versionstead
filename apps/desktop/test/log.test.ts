import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { keepDesktopLog } from "../dist/log.js";

test("what the desktop process reports is kept in its own log, redacted, and still printed", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "vs-desktop-log-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const printed: string[] = [];
  const output = { error: (...parts: unknown[]) => void printed.push(parts.join(" ")) };
  const events = new EventEmitter();
  keepDesktopLog(dataDir, output, events);
  const file = join(dataDir, "logs", "desktop.log");
  const lines = async () =>
    (await readFile(file, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  // The lines the app already writes for a window crash and an updater error.
  output.error("Renderer process ended: crashed");
  output.error("App updater error: ERR_UPDATER_CHANNEL_FILE_NOT_FOUND");
  // A line that was written carelessly still loses its path and token.
  output.error(
    `Could not read ${join(dataDir, "acme-secret", "x.json")} with ghp_1234567890abcdef`,
  );
  assert.equal(printed.length, 3, "The console still gets every line");
  assert.equal(printed[0], "Renderer process ended: crashed");
  const kept = await lines();
  assert.deepEqual(
    kept.map((line) => [line.level, line.event, line.message]),
    [
      ["error", "desktop.error", "Renderer process ended: crashed"],
      ["error", "desktop.error", "App updater error: ERR_UPDATER_CHANNEL_FILE_NOT_FOUND"],
      ["error", "desktop.error", kept[2].message],
    ],
  );
  assert.doesNotMatch(kept[2].message, /acme-secret|ghp_|vs-desktop-log-/);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(join(dataDir, "logs", "coordinator.log")), false);

  // A crash of the main process is recorded by kind and frame, never by its message.
  const crash = Object.assign(new Error(`ENOENT: no such file ${join(dataDir, "acme-secret")}`), {
    code: "ENOENT",
  });
  events.emit("uncaughtExceptionMonitor", crash, "uncaughtException");
  events.emit(
    "uncaughtExceptionMonitor",
    new TypeError("x is not a function"),
    "unhandledRejection",
  );
  const warning = Object.assign(new Error(`Unhandled promise rejection in /home/acme-secret/x`), {
    name: "UnhandledPromiseRejectionWarning",
  });
  events.emit("warning", warning);
  const after = (await lines()).slice(3);
  assert.deepEqual(
    after.map((line) => [line.level, line.event, line.errorName, line.errorCode]),
    [
      ["error", "process.uncaughtException", "Error", "ENOENT"],
      ["error", "process.unhandledRejection", "TypeError", undefined],
      ["warn", "process.warning", "UnhandledPromiseRejectionWarning", undefined],
    ],
  );
  assert.doesNotMatch(JSON.stringify(after), /acme-secret|not a function/);
  assert.equal(printed.length, 3, "Watching a crash prints nothing of its own");
});
