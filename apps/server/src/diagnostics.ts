import type { Diagnostics } from "@versionstead/contracts/monitoring";
import { coordinatorLogSize } from "./logger.ts";
import { inspectDatabase } from "./storage.ts";

/**
 * What `versionstead doctor` checks and a running coordinator can answer itself. It changes nothing.
 * ponytail: the integrity check holds the coordinator until it ends; move it to a worker if databases
 * grow to hundreds of megabytes.
 */
export function readDiagnostics(dataDir: string, now: number): Diagnostics {
  const { exists, readable, integrityOk, schemaVersion, sizeBytes, reclaimableBytes } =
    inspectDatabase(dataDir);
  // SQLite calls an emptied file sound, but the coordinator's own database always has a version.
  const sound = integrityOk && schemaVersion > 0;
  return {
    checkedAt: new Date(now).toISOString(),
    database: {
      status: !exists ? "missing" : !readable ? "unreadable" : sound ? "ok" : "damaged",
      schemaVersion,
      sizeBytes,
      reclaimableBytes,
    },
    logBytes: coordinatorLogSize(dataDir),
  };
}
