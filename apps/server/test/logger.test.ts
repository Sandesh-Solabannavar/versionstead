import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createCoordinatorLogger,
  extractSanitizedFrames,
  redactLogText,
  summarizeLogError,
} from "../dist/logger.js";

test("redactLogText strips all local path forms, URL userinfo, provider/npm tokens, and live capabilities", () => {
  const secret = "A".repeat(43);
  const cases = [
    "/data/projects/acme-secret/package-lock.json",
    "/srv/client-app/lockfile.yaml",
    "/Volumes/Work/acme-secret/package.json",
    "/root/.config/versionstead/secret.json",
    "/opt/internal/acme/file.ts",
    "\\\\nas\\share\\acme\\package.json",
    `${homedir()}/clients/acme-secret/package.json`,
    "D:\\My Projects\\acme secret\\package.json",
    "file:///srv/clients/acme/x.js",
    "[/srv/clients/acme/lock.yaml]",
    "</srv/clients/acme/lock.yaml>",
    "https://jane:hunter2secret@git.example.com/org/repo",
    "ssh://jane:hunter2secret@git.example.com/org/repo",
    "npm_1234567890abcdefghij",
    "glpat-abcdef1234567890.01.1a2b3c4d5",
    `Authorization: Bearer ${secret}`,
    `Bearer ${secret}`,
    `Cookie: versionstead_session=${secret}; path=/`,
    secret,
  ];
  for (const sample of cases) {
    const redacted = redactLogText(sample, [], [secret]);
    assert.doesNotMatch(redacted, /acme|hunter2|jane|1a2b3c4d5|abcdefghij|secret\.json/i, sample);
    assert.doesNotMatch(redacted, new RegExp(secret), sample);
    assert.doesNotMatch(redacted, /glpat-|npm_|ghp_|tskey-/, sample);
  }
  assert.match(
    redactLogText("https://jane:hunter2secret@git.example.com/org/repo"),
    /^https:\/\/\[redacted\]@git\.example\.com/,
  );
  assert.match(redactLogText(`Authorization: Bearer ${secret}`), /Authorization: \[redacted\]/);
  assert.match(redactLogText(`Bearer ${secret}`), /Bearer \[redacted\]/);
  assert.match(
    redactLogText(`Cookie: versionstead_session=${secret}; path=/`),
    /versionstead_session=\[redacted\]/,
  );
});

test("summarizeLogError omits raw error.message and keeps only errorName, codes, and basename frames", () => {
  const err = Object.assign(
    new Error("ENOENT: no such file or directory, open '/data/projects/acme-secret/package.json'"),
    { code: "ENOENT", errcode: 11 },
  );
  err.stack =
    "Error: ENOENT: open '/data/projects/acme-secret/package.json'\n" +
    "    at readFile (/data/projects/acme-secret/apps/server/dist/server.js:120:5)\n" +
    "    at main (file:///Users/alice/dev/bin.js:45:3)\n" +
    "    at node:internal/process/task_queues:95:5\n";
  const summary = summarizeLogError(err);
  assert.equal(summary.errorName, "Error");
  assert.equal(summary.errorCode, "ENOENT");
  assert.equal(summary.sqliteCode, 11);
  assert.equal("errorMessage" in summary, false);
  assert.deepEqual(summary.frames, [
    "server.js:120:5",
    "bin.js:45:3",
    "node:internal/process/task_queues:95:5",
  ]);
  assert.doesNotMatch(JSON.stringify(summary), /acme-secret|alice|package\.json/);
  assert.deepEqual(extractSanitizedFrames(undefined), []);

  // Error messages ending in :line:col (single-line or multi-line, even starting with "at ") must never leak into frames.
  const parserErr = new Error("Bad: sup3rsecret:10:20\nat /data/acme-secret.yaml:3:5");
  parserErr.stack =
    "Error: Bad: sup3rsecret:10:20\nat /data/acme-secret.yaml:3:5\n" +
    "    at parse (/data/app/dist/parser.js:88:9)\n";
  const parserSummary = summarizeLogError(parserErr);
  assert.deepEqual(parserSummary.frames, ["parser.js:88:9"]);
  assert.doesNotMatch(JSON.stringify(parserSummary), /sup3rsecret|acme-secret/);

  // Guard against exponential regex backtracking on repeated backslash+space sequences.
  const started = performance.now();
  redactLogText(`C:\\${"\\ ".repeat(40)}tail`);
  redactLogText(`\\\\server\\share\\${"\\ ".repeat(40)}tail`);
  assert.ok(performance.now() - started < 50, "redactLogText should run in linear time");
});

test("createCoordinatorLogger writes owner-only JSONL, scrubs registered secrets, and rotates", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vs-logger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const liveCap = "C".repeat(43);
  const logger = createCoordinatorLogger(dir, { maxBytes: 240, maxBackups: 2 });
  logger.addSecret(liveCap);
  logger.info("coordinator.started", {
    pid: 123,
    detail: `${dir}/secret.sqlite cap=${liveCap}`,
  });
  logger.error(
    "http.unexpected_error",
    new Error(`Bearer ${"B".repeat(43)} at /data/projects/acme-secret/a.ts`),
    { method: "POST" },
  );
  logger.warn("application.retry", { attempt: 2 });
  logger.warn("application.retry", { attempt: 3 });

  assert.ok(existsSync(logger.logPath));
  assert.ok(existsSync(`${logger.logPath}.1`), "log should rotate into .1");
  if (process.platform !== "win32") {
    assert.equal(statSync(logger.logPath).mode & 0o777, 0o600);
  }
  const all = [
    await readFile(logger.logPath, "utf8"),
    await readFile(`${logger.logPath}.1`, "utf8"),
    ...(existsSync(`${logger.logPath}.2`) ? [await readFile(`${logger.logPath}.2`, "utf8")] : []),
  ].join("");
  assert.doesNotMatch(all, /BBBBBBBBBB|CCCCCCCCCC|acme-secret/);
  assert.doesNotMatch(all, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  for (const line of all.trim().split("\n")) {
    const parsed = JSON.parse(line);
    assert.equal(typeof parsed.ts, "string");
    assert.equal(typeof parsed.event, "string");
  }
});

test("another process logs to its own file beside the coordinator's", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vs-log-name-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logger = createCoordinatorLogger(dir, { name: "desktop" });
  logger.warn("desktop.error", { message: "x" });
  assert.equal(logger.logPath, join(dir, "logs", "desktop.log"));
  assert.match(await readFile(logger.logPath, "utf8"), /"event":"desktop.error"/);
  assert.equal(existsSync(join(dir, "logs", "coordinator.log")), false);
});
