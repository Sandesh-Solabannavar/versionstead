import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectedComputer } from "@versionstead/contracts/application";
import {
  decodeRemoteUpdateStatus,
  type RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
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
      [{ ...computer, enabled: false, error: "Unreachable" }, null, pc("scanning"), "Desk PC"],
    ],
    [
      "Reconnect to this PC",
      [{ ...computer, error: "Unreachable" }, null, pc("scanning"), "Desk PC"],
    ],
    ["Wait for this PC's update status", [computer, null, pc("scanning"), "Desk PC"]],
    [
      "On Studio PC, allow updates from Desk PC in Connections › Authorized clients",
      [computer, { allowed: false, appRunning: false, batch: null }, pc("scanning"), "Desk PC"],
    ],
    [
      "On Studio PC, allow updates from this computer in Connections › Authorized clients",
      [computer, { ...ready, allowed: false }, pc("complete"), null],
    ],
    [
      "Open Versionstead on Studio PC",
      [computer, { ...ready, appRunning: false }, pc("scanning"), "Desk PC"],
    ],
    ["Finish a successful PC scan", [computer, ready, pc("scanning"), "Desk PC"]],
    [null, [computer, ready, pc("complete"), "Desk PC"]],
    [null, [{ ...computer, enabled: true }, ready, null, null]],
  ];
  for (const [reason, args] of cases) assert.equal(remoteUpdateHold(...args), reason);
});

test("an updater state from a later release leaves the rest of a PC's status readable", () => {
  const status = (state: object) => ({
    ...ready,
    app: { version: "9.0.0", update: { state, refusal: null } },
  });
  const known = status({ status: "downloaded", version: "9.0.1" });
  assert.deepEqual(decodeRemoteUpdateStatus(known), known);
  for (const state of [{ status: "paused" }, { status: "error", message: "x".repeat(501) }])
    assert.deepEqual(decodeRemoteUpdateStatus(status(state)), {
      ...ready,
      app: { version: "9.0.0", update: null },
    });
});
