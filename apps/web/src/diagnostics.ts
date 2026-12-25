import { healthLines, type HealthCheck } from "@versionstead/contracts/health";
import type { Diagnostics, MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { hostLabel } from "./monitoring-view.ts";

/** Kilobytes round up, so a file that holds something never reads as 0 KB. */
export const fileSize = (bytes: number) =>
  bytes <= 999_000 ? `${Math.ceil(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;

/** What the database check found, and what to do when it did not pass. */
export function databaseText({ status, sizeBytes }: Diagnostics["database"]): string {
  switch (status) {
    case "ok":
      return `The database passed its check (${fileSize(sizeBytes)}).`;
    case "damaged":
      return "The database is damaged, so changes may not be saved. Quit Versionstead, then run versionstead restore FILE with a backup made by versionstead backup, or move the database aside to start fresh.";
    case "unreadable":
      return "The database could not be opened, so it was not checked. Check its file permissions.";
    case "missing":
      return "The database file is missing, so what Versionstead records now may be lost when it quits.";
  }
}

/** Plain text to share: versions, platform and results, without paths, project, package or PC names. */
export function diagnosticsReport(
  { checkedAt, database, logBytes }: Diagnostics,
  runtime: MonitoringSnapshot["runtime"],
  version: string,
  desktop: boolean,
  checks: readonly HealthCheck[] = [],
): string {
  return [
    "Versionstead diagnostics",
    `Version: ${version}`,
    `Platform: ${runtime.platform}`,
    `Host: ${hostLabel(runtime.host, runtime.platform)}`,
    `Window: ${desktop ? "desktop app" : "browser"}`,
    `Running since: ${runtime.startedAt}`,
    `Checked: ${checkedAt}`,
    `Database: ${database.status}${
      database.status === "ok"
        ? `, schema ${database.schemaVersion}, ${fileSize(database.sizeBytes)}, ${fileSize(database.reclaimableBytes)} reclaimable`
        : ""
    }`,
    `Log: ${logBytes === null ? "not read" : fileSize(logBytes)}`,
    ...healthLines(checks),
  ].join("\n");
}
