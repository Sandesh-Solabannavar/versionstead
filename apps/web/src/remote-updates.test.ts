import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectedComputer } from "@versionstead/contracts/application";
import type { RemoteUpdateStatus } from "@versionstead/contracts/global-tool-updates";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { remoteUpdateHold } from "./remote-updates.ts";

const computer: ConnectedComputer = {
  id: "a".repeat(36),
  label: "Studio PC",
  origin: "https://studio.local:47100",
  fingerprint: "f".repeat(64),
  deviceId: "studio",
  checkedAt: "2026-12-18T09:00:00.000Z",
  error: null,
  snapshotDigest: "digest",
};
const ready: RemoteUpdateStatus = { allowed: true, appRunning: true, batch: null };
const pc = (
  status: "complete" | "scanning",
): Pick<MonitoringSnapshot, "inventory" | "scanProgress"> => ({
  inventory: {
    evidence: {
      status,
      lastAttempt: "2026-12-18T09:00:00.000Z",
      lastSuccess: "2026-12-18T09:00:00.000Z",
      coverage: [],
      errors: [],
    },
    installations: [],
  },
});

test("a paired PC's update button says why it is inactive, in order", () => {
  const cases: [string | null, Parameters<typeof remoteUpdateHold>][] = [
    [
      "Turn this environment on",
      [{ ...computer, enabled: false, error: "Unreachable" }, null, pc("scanning")],
    ],
    ["Reconnect to this PC", [{ ...computer, error: "Unreachable" }, null, pc("scanning")]],
    ["Wait for this PC's update status", [computer, null, pc("scanning")]],
    [
      "Allow updates from this PC in Connections on Studio PC",
      [computer, { allowed: false, appRunning: false, batch: null }, pc("scanning")],
    ],
    ["Open Versionstead on Studio PC", [computer, { ...ready, appRunning: false }, pc("scanning")]],
    ["Finish a successful PC scan", [computer, ready, pc("scanning")]],
    [null, [computer, ready, pc("complete")]],
    [null, [{ ...computer, enabled: true }, ready, null]],
  ];
  for (const [reason, args] of cases) assert.equal(remoteUpdateHold(...args), reason);
});
