import assert from "node:assert/strict";
import test from "node:test";
import type { Diagnostics } from "@versionstead/contracts/monitoring";
import { databaseText, diagnosticsReport } from "./diagnostics.ts";

const checked = (status: Diagnostics["database"]["status"]): Diagnostics => ({
  checkedAt: "2026-12-24T10:00:00.000Z",
  database: { status, schemaVersion: 2, sizeBytes: 5_340_000, reclaimableBytes: 12_400 },
  logBytes: 800,
});

test("each database result says what it means, and only a passed check says so", () => {
  assert.equal(databaseText(checked("ok").database), "The database passed its check (5.3 MB).");
  assert.match(databaseText(checked("damaged").database), /damaged.*Quit Versionstead/);
  assert.match(databaseText(checked("unreadable").database), /could not be opened, so it was not/);
  assert.match(databaseText(checked("missing").database), /file is missing/);
});

test("the report holds versions, platform and results, and nothing that names the owner's work", () => {
  const runtime = {
    startedAt: "2026-12-24T08:00:00.000Z",
    mode: "background",
    host: "boot-task",
    platform: "linux",
    packaged: true,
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
      "Database: ok, schema 2, 5.3 MB, 12 KB reclaimable",
      "Log: 1 KB",
    ].join("\n"),
  );
  const { packaged: _packaged, ...older } = runtime;
  const empty = { ...checked("damaged"), logBytes: null };
  const report = diagnosticsReport(empty, older, "0.4.20", false);
  assert.match(report, /Window: browser\n/);
  assert.match(report, /Database: damaged\nLog: none$/);
});
