import { setTimeout as delay } from "node:timers/promises";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import {
  decodeRemoteUpdateDelivery,
  type RemoteUpdateResult,
} from "@versionstead/contracts/global-tool-updates";
import { currentUpdateItems, type GlobalToolUpdateRunner } from "./global-tool-updates.js";

/**
 * Waits on this PC's coordinator for update requests from paired PCs, runs each through Update all,
 * answers whether it started, and reports that batch's progress until it finishes. Never throws;
 * returns once `signal` aborts.
 */
export async function runRemoteUpdates(options: {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  runner: Pick<GlobalToolUpdateRunner, "startAll" | "stopAll" | "readBatch">;
  snapshot: () => Promise<Pick<MonitoringSnapshot, "inventory" | "scanProgress"> | null>;
  notify: (clientLabel: string) => void;
  signal: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const { request, runner, snapshot, notify, signal } = options;
  const sleep =
    options.sleep ?? ((ms: number) => delay(ms, undefined, { signal }).catch(() => undefined));
  const post = async (path: string, body: unknown) => {
    try {
      const response = await request(path, { method: "POST", body: JSON.stringify(body) });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  };
  // The batch this loop started: only it may be stopped or reported from here.
  let remoteBatch: string | null = null;
  let watcher = Promise.resolve();
  const watch = async (id: string) => {
    let posted = "";
    for (;;) {
      const batch = runner.readBatch();
      // A newer remote start, or a batch started on this PC, ends this watch.
      if (signal.aborted || remoteBatch !== id || batch?.id !== id) return;
      const state = JSON.stringify(batch);
      // A failed report is retried on the next check.
      if (state !== posted && (await post("/api/remote-updates/progress", batch))) posted = state;
      // Until the coordinator has the finished state, it keeps this PC busy for remote requests.
      if (batch.status === "finished" && posted === state) return;
      await sleep(500);
    }
  };
  let backoff = 1000;
  while (!signal.aborted) {
    let delivery;
    try {
      const response = await request("/api/remote-updates/next");
      if (response.status === 204) delivery = null;
      else if (response.ok) delivery = decodeRemoteUpdateDelivery(await response.json());
      else {
        await response.body?.cancel();
        throw new Error("The coordinator refused the poll.");
      }
      backoff = 1000;
    } catch {
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 10_000);
      continue;
    }
    try {
      if (delivery?.start) {
        const { requestId, clientLabel, items } = delivery.start;
        let result: RemoteUpdateResult;
        try {
          remoteBatch = runner.startAll(currentUpdateItems(await snapshot(), items)).id;
          result = { requestId, ok: true, message: "" };
        } catch (error) {
          result = {
            requestId,
            ok: false,
            message:
              error instanceof Error ? error.message.slice(0, 500) : "Update all could not start.",
          };
        }
        await post("/api/remote-updates/result", result);
        if (result.ok) {
          notify(clientLabel);
          const id = remoteBatch!;
          // Chained so one watcher reports at a time and its posts stay in order.
          watcher = watcher.then(() => watch(id)).catch(() => undefined);
        }
      }
      if (delivery?.stop && remoteBatch !== null && runner.readBatch()?.id === remoteBatch)
        runner.stopAll();
    } catch {
      // A failed notification or stop must not end the loop.
    }
  }
  await watcher;
}
