import type { ConnectedComputer } from "@versionstead/contracts/application";
import type { RemoteUpdateStatus } from "@versionstead/contracts/global-tool-updates";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { pcUpdateHold } from "./monitoring-view.ts";

/**
 * Why a paired PC's Update now and Update all are held back, as the start of a sentence: the first
 * reason that applies, from this PC's link to it through that PC's own results. Null otherwise.
 */
export function remoteUpdateHold(
  computer: ConnectedComputer,
  status: RemoteUpdateStatus | null,
  snapshot: Pick<MonitoringSnapshot, "inventory" | "scanProgress"> | null,
  /** The requesting PC's own label: on the paired PC's page, "this PC" means the paired PC. */
  ownLabel: string | null,
): string | null {
  if (computer.enabled === false) return "Turn this environment on";
  if (computer.error) return "Reconnect to this PC";
  if (status === null) return "Wait for this PC's update status";
  if (!status.allowed)
    return `On ${computer.label}, allow updates from ${ownLabel ?? "this computer"} in Connections › Authorized clients`;
  if (!status.appRunning) return `Open Versionstead on ${computer.label}`;
  return pcUpdateHold(true, snapshot);
}
