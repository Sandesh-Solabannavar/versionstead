import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WAIT_FOR_TOOL_UPDATE } from "@versionstead/contracts/desktop";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import {
  decodeRemoteUpdateDelivery,
  type RemoteUpdateResult,
} from "@versionstead/contracts/global-tool-updates";
import type { AppUpdateController } from "./app-updater.js";
import { currentUpdateItems, type GlobalToolUpdateRunner } from "./global-tool-updates.js";

const COMMAND_RUNNING =
  "A project command is running on that PC. Update Versionstead once it finishes, or stop it there.";

/**
 * Waits on this PC's coordinator for update requests from paired PCs, runs each through Update all,
 * answers whether it started, and reports that batch's progress until it finishes. A request to
 * update Versionstead itself downloads and installs through the app's own updater, whose state it
 * reports whenever that changed. Its restart would stop project commands, so a running one refuses
 * it. Never throws; returns once `signal` aborts.
 */
export async function runRemoteUpdates(options: {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  runner: Pick<GlobalToolUpdateRunner, "active" | "startAll" | "stopAll" | "readBatch">;
  app: Pick<AppUpdateController, "read" | "download" | "install">;
  commandActive: () => boolean;
  snapshot: () => Promise<Pick<MonitoringSnapshot, "inventory" | "scanProgress"> | null>;
  notify: (clientLabel: string, kind: "tools" | "app") => void;
  signal: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const { request, runner, app, commandActive, snapshot, notify, signal } = options;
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
  // The last updater state the coordinator took; empty once it may have forgotten it.
  let reported = "";
  let refusal: string | null = null;
  let reporting = Promise.resolve();
  // Chained so an older state never lands after a newer one.
  const reportApp = () =>
    (reporting = reporting.then(async () => {
      const update = { state: app.read(), refusal };
      const state = JSON.stringify(update);
      if (state === reported) return;
      reported = (await post("/api/remote-updates/app", update)) ? state : "";
    }));
  let appWatcher = Promise.resolve();
  const watchApp = async () => {
    for (;;) {
      if (signal.aborted) return;
      await reportApp();
      const { status } = app.read();
      if (status !== "checking" && status !== "downloading") break;
      await sleep(500);
    }
    if (!signal.aborted && app.read().status === "downloaded") {
      // Checked again: a command can start while the update downloads.
      if (commandActive()) refusal = COMMAND_RUNNING;
      else {
        const installing = app.install();
        // Sent now: an install that works ends this app, and its closing work has aborted `signal`.
        await reportApp();
        refusal = (await installing).refusal;
      }
    }
    await reportApp();
  };
  // Names this run of the app, so the coordinator can tell a relaunched app from the one before:
  // that one's batch went with it, and must not keep this PC busy for paired PCs.
  const poll = { headers: { "X-Versionstead-App": randomUUID() } };
  let backoff = 1000;
  while (!signal.aborted) {
    await reportApp();
    let delivery;
    try {
      const response = await request("/api/remote-updates/next", poll);
      if (response.status === 204) delivery = null;
      else if (response.ok) delivery = decodeRemoteUpdateDelivery(await response.json());
      else {
        await response.body?.cancel();
        throw new Error("The coordinator refused the poll.");
      }
      backoff = 1000;
    } catch {
      // A coordinator that restarted no longer has the updater's state.
      reported = "";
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
          notify(clientLabel, "tools");
          const id = remoteBatch!;
          // Chained so one watcher reports at a time and its posts stay in order.
          watcher = watcher.then(() => watch(id)).catch(() => undefined);
        }
      }
      if (delivery?.app) {
        const { requestId, clientLabel } = delivery.app;
        const message =
          app.read().status === "unsupported"
            ? "This copy of Versionstead cannot update itself. Update it on that PC."
            : runner.active
              ? WAIT_FOR_TOOL_UPDATE
              : commandActive()
                ? COMMAND_RUNNING
                : "";
        const ok = message === "";
        // Before the answer: it leaves an old failure at once, so no later report can carry it.
        if (ok) void app.download();
        await post("/api/remote-updates/result", { requestId, ok, message });
        if (ok) {
          // The coordinator drops the last report when it takes the answer.
          reported = "";
          refusal = null;
          appWatcher = appWatcher.then(watchApp).catch(() => undefined);
          notify(clientLabel, "app");
        }
      }
      if (delivery?.stop && remoteBatch !== null && runner.readBatch()?.id === remoteBatch)
        runner.stopAll();
    } catch {
      // A failed notification or stop must not end the loop.
    }
  }
  await Promise.all([watcher, appWatcher]);
}
