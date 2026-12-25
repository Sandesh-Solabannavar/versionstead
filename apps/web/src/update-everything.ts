import { NO_INSTALLER } from "@versionstead/contracts/desktop";
import {
  decodeUpdateEverythingRun,
  type GlobalToolUpdateBatch,
  type RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
import type { Installation, MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { pcUpdateHold, plural } from "./monitoring-view.ts";
import { updateAllEntries } from "./update-all.ts";
import { updateKind } from "./versions.ts";

export type PcPlan = {
  id: string;
  label: string;
  local: boolean;
  tools: readonly Installation[];
  /** Updates with a warning, or held by the owner. */
  leftOut: number;
  /** The running version, and the release it moves to; `to` is null when there is none to install. */
  app: { from: string | null; to: string | null; note: string | null };
  /** Why nothing runs on this PC, or null. */
  skipped: string | null;
};
export type PcStage =
  | "waiting"
  | "tools"
  | "downloading"
  | "restarting"
  | "ready"
  | "done"
  | "failed";
/** One PC in a run; `stage` is null until it takes part. */
export type PcRow = {
  plan: PcPlan;
  stage: PcStage | null;
  failure: string | null;
  /** The tools that updated in this run. */
  updated: readonly string[];
};
export const pcRunning = (row: PcRow) =>
  row.stage !== null && !["ready", "done", "failed"].includes(row.stage);

/** A run as its window stored it before a reload; null for anything that is not one. */
export function readStoredRun(text: string | null): PcRow[] | null {
  try {
    return text ? [...decodeUpdateEverythingRun(JSON.parse(text))] : null;
  } catch {
    return null;
  }
}

export type PcDeps = {
  read(): Promise<RemoteUpdateStatus>;
  startTools(items: readonly Installation[]): Promise<void>;
  startApp(): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  onStage(stage: PcStage): void;
};

/** The one skip reason that needs nothing from the owner. */
export const UP_TO_DATE = "Up to date";

/** What Update everything would do on one PC: the tools that need no question, and Versionstead itself. */
export function planPc(input: {
  id: string;
  label: string;
  local: boolean;
  hold: string | null;
  snapshot: MonitoringSnapshot | null;
  status: RemoteUpdateStatus | null;
  latestVersion: string | null;
  /** The release this PC's owner skipped, where that is known (this PC). */
  skippedVersion?: string | null;
  now: number;
}): PcPlan {
  const { id, label, local, hold, snapshot, status, latestVersion, now } = input;
  const from = status?.app?.version ?? null;
  const pc = { id, label, local };
  if (hold !== null)
    return { ...pc, tools: [], leftOut: 0, app: { from, to: null, note: null }, skipped: hold };
  const scanHold = snapshot === null ? "Finish a successful PC scan" : pcUpdateHold(true, snapshot);
  const entries = snapshot !== null && scanHold === null ? updateAllEntries(snapshot, now) : [];
  const tools = entries
    .filter((entry) => entry.held === null && entry.warnings.length === 0)
    .map((entry) => entry.item);
  const leftOut = entries.length - tools.length;
  const newer = updateKind(from, latestVersion) !== null;
  const note = !status?.app
    ? `Update Versionstead on ${label} once to update it from here.`
    : newer && status.app.update?.state.status === "unsupported"
      ? `Versionstead on ${label} is updated by hand.`
      : newer && latestVersion === input.skippedVersion
        ? `Versionstead ${latestVersion} is skipped on ${label}.`
        : null;
  const to = newer && note === null ? latestVersion : null;
  // Only a PC whose tools and Versionstead were both checked is called up to date.
  const idle =
    note ??
    scanHold ??
    (latestVersion === null
      ? "Check for Versionstead updates"
      : leftOut
        ? "Needs your review"
        : UP_TO_DATE);
  return {
    ...pc,
    tools,
    leftOut,
    app: { from, to, note },
    skipped: tools.length || to !== null ? null : idle,
  };
}

const POLL_MS = 2000;
const SILENCE_MS = 10 * 60_000;

/** Reads the PC until `check` answers; throws `silence` once nothing has changed for ten minutes. */
async function watch<T>(
  deps: PcDeps,
  silence: string,
  check: (status: RemoteUpdateStatus | null) => T | undefined,
): Promise<T> {
  let last = "";
  let changedAt = deps.now();
  for (;;) {
    // A PC that is restarting does not answer; that is a failure only once it lasts.
    const status = await deps.read().catch(() => null);
    const answer = check(status);
    if (answer !== undefined) return answer;
    const state = status ? JSON.stringify(status) : last;
    if (state !== last) {
      last = state;
      changedAt = deps.now();
    } else if (deps.now() - changedAt >= SILENCE_MS) throw new Error(silence);
    await deps.sleep(POLL_MS);
  }
}

/** Whether the batch a PC holds is this plan's request: every tool, to the same version. */
const ours = (plan: PcPlan, batch: GlobalToolUpdateBatch | null) =>
  batch !== null &&
  plan.tools.every((tool) =>
    batch.items.some(
      (item) => item.installationId === tool.id && item.targetVersion === tool.availableVersion,
    ),
  );

/**
 * Runs one PC's plan: its tools, then Versionstead. A newer reported version is the only proof that
 * the app update worked. Never rejects. `failure` is null on success; a local plan ends at "ready",
 * before its restart. `updated` names the tools that succeeded, which a retry must not send again: the
 * PC refuses a whole request in which one version has moved on.
 *
 * `resume` is the stage the PC had when its window reloaded. The PC went on by itself, so nothing
 * it already holds is sent again: its batch is watched when it is this plan's, and a Versionstead
 * update that was under way is only watched.
 * shortcut: an earlier batch of the very same tools and versions counts as this request, tell them
 * apart by an id from the PC if a reload is ever seen to pick up a stale one.
 */
export async function updatePc(
  plan: PcPlan,
  deps: PcDeps,
  resume?: PcStage,
): Promise<{ failure: string | null; updated: string[] }> {
  const failures: string[] = [];
  let updated: string[] = [];
  let stage: PcStage | null = null;
  const show = (next: PcStage) => {
    if (next !== stage) deps.onStage((stage = next));
  };
  const silent = `${plan.label} stopped answering.`;
  const appUnderWay = resume === "downloading" || resume === "restarting";
  try {
    if (appUnderWay) show(resume);
    if (plan.tools.length) {
      if (!appUnderWay) show("tools");
      const held =
        (resume === "tools" || appUnderWay) &&
        ours(plan, (await watch(deps, silent, (status) => status ?? undefined)).batch);
      if (!held && !appUnderWay) await deps.startTools(plan.tools);
      if (held || !appUnderWay) {
        const batch = await watch(deps, silent, (status) =>
          status?.batch?.status === "finished" ? status.batch : undefined,
        );
        updated = batch.items
          .filter((item) => item.status === "succeeded")
          .map((item) => item.installationId);
        if (batch.stopped) throw new Error("The tool updates were stopped.");
        const failed = batch.items.length - updated.length;
        if (failed) failures.push(`${plural(failed, "tool")} could not be updated.`);
      }
    }
    if (plan.app.to !== null) {
      if (!appUnderWay) {
        show("downloading");
        await deps.startApp();
      }
      await watch(deps, `${plan.label} did not come back within 10 minutes.`, (status) =>
        appUpdated(plan, status, show),
      );
    }
  } catch (cause) {
    failures.push(cause instanceof Error ? cause.message : "The update could not start.");
  }
  const failure = failures.join(" ") || null;
  show(failure !== null ? "failed" : plan.local && plan.app.to !== null ? "ready" : "done");
  return { failure, updated };
}

/** True once the app update has worked, undefined while it is under way; throws why it did not. */
function appUpdated(
  plan: PcPlan,
  status: RemoteUpdateStatus | null,
  show: (stage: PcStage) => void,
): true | undefined {
  if (status === null) {
    show("restarting");
    return undefined;
  }
  if (updateKind(plan.app.from, status.app?.version) !== null) return true;
  // Null until the PC's desktop app has reported since it took the request.
  const update = status.app?.update;
  if (!update) return undefined;
  if (update.refusal !== null) throw new Error(update.refusal);
  switch (update.state.status) {
    case "error":
      throw new Error(update.state.message);
    case "current":
      throw new Error(NO_INSTALLER);
    case "idle":
    case "unsupported":
      throw new Error("Versionstead did not finish installing.");
    case "downloaded":
    case "installing":
      if (plan.local) return true;
      show("restarting");
      return undefined;
    default:
      show("downloading");
      return undefined;
  }
}
