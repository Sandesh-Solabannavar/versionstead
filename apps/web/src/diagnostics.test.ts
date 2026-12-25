import assert from "node:assert/strict";
import test from "node:test";
import type { Diagnostics } from "@versionstead/contracts/monitoring";
import { databaseText, diagnosticsReport, fileSize } from "./diagnostics.ts";

const checked = (status: Diagnostics["database"]["status"]): Diagnostics => ({
  checkedAt: "2026-12-24T10:00:00.000Z",
  database: { status, schemaVersion: 2, sizeBytes: 5_340_000, reclaimableBytes: 12_400 },
  logBytes: 800,
});

test("a file that holds something never reads as 0 KB, nor as 1000 KB", () => {
  assert.deepEqual([0, 130, 410_000, 999_600, 5_340_000].map(fileSize), [
    "0 KB",
    "1 KB",
    "410 KB",
    "1.0 MB",
    "5.3 MB",
  ]);
});

test("each database result says what it means, and only a passed check says so", () => {
  assert.equal(databaseText(checked("ok").database), "The database passed its check (5.3 MB).");
  assert.match(
    databaseText(checked("damaged").database),
    /damaged.*Quit Versionstead, then run versionstead restore FILE with a backup made by versionstead backup/,
  );
  assert.match(databaseText(checked("unreadable").database), /could not be opened, so it was not/);
  assert.match(databaseText(checked("missing").database), /file is missing/);
});

test("the report holds versions, platform and results, and nothing that names the owner's work", () => {
  const runtime = {
    startedAt: "2026-12-24T08:00:00.000Z",
    mode: "background",
    host: "boot-task",
    platform: "linux",
    nextScanAt: null,
  } as const;
  assert.equal(
    diagnosticsReport(checked("ok"), runtime, "0.4.20", true),
    [
      "Versionstead diagnostics",
      "Version: 0.4.20",
      "Platform: linux",
      "Host: systemd user service",
      "Window: desktop app",
      "Running since: 2026-12-24T08:00:00.000Z",
      "Checked: 2026-12-24T10:00:00.000Z",
      "Database: ok, schema 2, 5.3 MB, 13 KB reclaimable",
      "Log: 1 KB",
    ].join("\n"),
  );
  const empty = { ...checked("damaged"), logBytes: null };
  const report = diagnosticsReport(empty, runtime, "0.4.20", false);
  assert.match(report, /Window: browser\n/);
  assert.match(report, /Database: damaged\nLog: not read$/);
  // What else was checked follows, a problem said in words.
  assert.match(
    diagnosticsReport(empty, runtime, "0.4.20", false, [
      { id: "network-access", state: "problem", title: "Network access", detail: "Not listening." },
      { id: "scans", state: "ok", title: "Last scans", detail: "No target's last scan failed." },
    ]),
    /Log: not read\nNetwork access: problem\. Not listening\.\nLast scans: No target's last scan failed\.$/,
  );
});
