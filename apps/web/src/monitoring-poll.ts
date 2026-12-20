import type {
  MonitoringProgress,
  MonitoringSnapshot,
  ScanProgress,
} from "@versionstead/contracts/monitoring";

/** The bare snapshot revision from an ETag header such as `"<revision>"`. */
export function etagRevision(header: string | null): string | null {
  return /^(?:W\/)?"([^"]*)"$/.exec(header ?? "")?.[1] ?? null;
}

/**
 * Headers for the full snapshot read a poll needs, or null when the snapshot matches the progress
 * revision. Explicit refreshes revalidate with the ETag; older coordinators without progress
 * (or an ETag) read unconditionally, as before revisions existed.
 */
export function snapshotRequest(
  current: { snapshot: MonitoringSnapshot | null; etag: string | null },
  progress: MonitoringProgress | null,
  forced: boolean,
): Record<string, string> | null {
  if (!current.snapshot || !progress || !current.etag) return {};
  if (!forced && progress.revision === current.etag) return null;
  return { "If-None-Match": `"${current.etag}"` };
}

/**
 * Whether two scan-progress snapshots refer to the same active and queued target identities.
 * Stage/count/timestamp ticks for the same active scan keep this true so summary views stay quiet
 * during 1 s polling while immediately seeing newly started, finished, or queued targets.
 */
export function sameScanTargets(
  a: ScanProgress | null | undefined,
  b: ScanProgress | null | undefined,
): boolean {
  const aActive = a?.active ?? null;
  const bActive = b?.active ?? null;
  if ((aActive?.kind ?? null) !== (bActive?.kind ?? null)) return false;
  if ((aActive?.targetId ?? null) !== (bActive?.targetId ?? null)) return false;
  const aQueued = a?.queued ?? [];
  const bQueued = b?.queued ?? [];
  if (aQueued.length !== bQueued.length) return false;
  return aQueued.every(
    (item, index) =>
      item.kind === bQueued[index]?.kind && item.targetId === bQueued[index]?.targetId,
  );
}

/** The displayed snapshot; the revision excludes these live fields, so progress supplies them. */
export function withProgress(
  snapshot: MonitoringSnapshot | null,
  progress: MonitoringProgress | null,
): MonitoringSnapshot | null {
  return snapshot && progress
    ? {
        ...snapshot,
        scanProgress: progress.scanProgress,
        notificationSummary: progress.notificationSummary,
        notificationNextAt: progress.notificationNextAt,
      }
    : snapshot;
}
