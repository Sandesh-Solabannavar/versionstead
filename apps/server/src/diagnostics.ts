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
  return {
    checkedAt: new Date(now).toISOString(),
    database: {
      status: !exists ? "missing" : !readable ? "unreadable" : integrityOk ? "ok" : "damaged",
      schemaVersion,
      sizeBytes,
      reclaimableBytes,
    },
    logBytes: coordinatorLogSize(dataDir),
  };
}
