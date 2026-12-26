import type { ConnectedComputer } from "@versionstead/contracts/application";
import {
  decodeAppUpdateInstallResult,
  decodeAppUpdateState,
  type AppUpdateState,
} from "@versionstead/contracts/desktop";
import {
  decodeGlobalToolUpdateBatchStatus,
  decodeRemoteUpdateStatus,
  type RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
import { decodeAcceptedResponse } from "@versionstead/contracts/monitoring";
import { ChevronDown, RotateCcw } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useApplication } from "./application";
import { Badge } from "./components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./components/ui/collapsible";
import { announce } from "./lib/announce";
import { request, RequestError, useMonitoring } from "./monitoring";
import { pcUpdateHold, plural } from "./monitoring-view";
import { remoteUpdateHold } from "./remote-updates";
import { Button } from "./ui";
import { ipcMessage, updateRequest } from "./update-all";
import { UPDATE_START_FAILED, type useAppUpdateState } from "./update-drawer";
import {
  pcRunning as running,
  planPc,
  readStoredRun,
  UP_TO_DATE,
  updatePc,
  type PcDeps,
  type PcPlan,
  type PcRow as Row,
  type PcStage,
} from "./update-everything";

// Session storage is this window's own: it outlives a reload and ends with the window, so two
// windows never pick up the same run.
const STORED_RUN = "versionstead.update-everything";
function storedRun(): Row[] | null {
  try {
    return readStoredRun(sessionStorage.getItem(STORED_RUN));
  } catch {
    return null;
  }
}

const stageText: Record<PcStage, string> = {
  waiting: "Waiting",
  tools: "Updating tools",
  downloading: "Downloading Versionstead",
  restarting: "Restarting",
  ready: "Ready to restart",
  done: "Updated",
  failed: "Failed",
};
const RESTART_SECONDS = 5;
const STATUS_POLL_MS = 10_000;

const isReachable = (computer: ConnectedComputer) => computer.enabled !== false && !computer.error;
const updatesPath = (id: string) => `/api/application/computers/${encodeURIComponent(id)}/updates`;
const readStatus = (id: string) =>
  request(updatesPath(id), decodeRemoteUpdateStatus, { signal: AbortSignal.timeout(15_000) });
// Only the coordinator's own words are shown, never a browser's network error.
const reason = (cause: unknown, fallback: string) =>
  new Error(cause instanceof RequestError ? cause.message : fallback);

function remoteDeps(id: string): Omit<PcDeps, "onStage" | "sleep" | "now"> {
  const post = async (suffix: string, body: unknown) => {
    try {
      await request(`${updatesPath(id)}${suffix}`, decodeAcceptedResponse, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (cause) {
      throw reason(cause, "The update could not start.");
    }
  };
  return {
    read: () => readStatus(id),
    startTools: (items) => post("", { items: items.map(updateRequest) }),
    startApp: () => post("/app", {}),
  };
}

/** This PC through its desktop bridge, in the shape a paired PC answers in. */
function localDeps(version: string): Omit<PcDeps, "onStage" | "sleep" | "now"> {
  const api = window.versionstead;
  return {
    read: async () => {
      const [batch, state] = await Promise.all([
        api?.globalToolUpdateBatch().then(decodeGlobalToolUpdateBatchStatus),
        api?.appUpdate?.().then(decodeAppUpdateState),
      ]);
      return localStatus(version, state ?? { status: "unsupported" }, batch ?? null);
    },
    startTools: async (items) => {
      try {
        await api?.updateAllGlobalTools({ items: items.map(updateRequest) });
      } catch (cause) {
        throw new Error(ipcMessage(cause, "The update could not start."), { cause });
      }
    },
    // It answers only once the download has ended, so the reads follow it instead.
    startApp: async () => void api?.downloadAppUpdate?.().catch(() => undefined),
  };
}
const localStatus = (
  version: string,
  state: AppUpdateState,
  batch: RemoteUpdateStatus["batch"],
): RemoteUpdateStatus => ({
  allowed: true,
  appRunning: true,
  batch,
  app: { version, update: { state, refusal: null } },
});

/**
 * Update everything: what each PC would do, and the run in progress. Held where the drawer is opened
 * from, so a run outlives the drawer and page changes. `show` opens the drawer once a run has ended.
 * The run is also kept in the window's session storage, so a reload picks it up: each PC went on by
 * itself meanwhile, and is watched from the stage it had without anything being sent to it again.
 * shortcut: closing the window or quitting ends the run's follow-up (a PC still updating its tools
 * finishes them, and its Versionstead update is not started), move the run to the coordinator if it must survive that.
 */
export function useUpdateEverything({
  open,
  show,
  bridge,
}: {
  open: boolean;
  show: () => void;
  bridge: ReturnType<typeof useAppUpdateState>;
}) {
  const { snapshot: application, computerEvidence, change } = useApplication();
  const { snapshot: monitoring, connection } = useMonitoring();
  const [statuses, setStatuses] = useState<
    ReadonlyMap<string, { status: RemoteUpdateStatus | null; error: string | null }>
  >(new Map());
  // When the statuses were read; release ages are counted in days, so that is recent enough.
  const [now, setNow] = useState(() => Date.now());
  const [run, setRun] = useState<Row[] | null>(storedRun);
  const [countdown, setCountdown] = useState<number | null>(null);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => {
    try {
      if (run) sessionStorage.setItem(STORED_RUN, JSON.stringify(run));
      else sessionStorage.removeItem(STORED_RUN);
    } catch {
      // Without storage the run still works; only a reload forgets it.
    }
  }, [run]);
  const active = run?.some(running) ?? false;
  const computers = application?.computers ?? [];
  const reachable = computers
    .filter(isReachable)
    .map((computer) => computer.id)
    .join(" ");

  useEffect(() => {
    if (!open || active || !reachable) return;
    let current = true;
    const read = () => {
      for (const id of reachable.split(" "))
        void readStatus(id)
          .then(
            (status) => ({ status, error: null }),
            (cause: unknown) => ({
              status: null,
              error: reason(cause, "Its update status could not be read").message,
            }),
          )
          .then((next) => {
            if (!current) return;
            setStatuses((held) => new Map(held).set(id, next));
            setNow(Date.now());
          });
    };
    read();
    const timer = setInterval(read, STATUS_POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [open, active, reachable]);

  const { setRefusal } = bridge;
  useEffect(() => {
    if (countdown === null) return;
    const timer = setTimeout(() => {
      if (countdown > 1) {
        setCountdown(countdown - 1);
        return;
      }
      setCountdown(null);
      void Promise.resolve(window.versionstead?.installAppUpdate?.())
        .then((value) => setRefusal(decodeAppUpdateInstallResult(value).refusal))
        // The failure's own message is never shown, only fixed copy.
        .catch(() => setRefusal(UPDATE_START_FAILED));
    }, 1000);
    return () => clearTimeout(timer);
  }, [countdown, setRefusal]);

  const version = application?.update.currentVersion ?? "";
  const plans = (): PcPlan[] => {
    const latestVersion = application?.update.latestVersion ?? null;
    const ownLabel = monitoring?.device.label ?? null;
    return [
      planPc({
        id: "",
        label: ownLabel ?? "this PC",
        local: true,
        hold: window.versionstead
          ? pcUpdateHold(connection === "connected", null)
          : "Open the desktop app to update this PC",
        snapshot: monitoring,
        status: localStatus(version, bridge.state ?? { status: "unsupported" }, null),
        latestVersion,
        skippedVersion: application?.preferences.skippedAppVersion ?? null,
        now,
      }),
      ...computers.map((computer) => {
        const { status = null, error = null } = statuses.get(computer.id) ?? {};
        const hold = error ?? remoteUpdateHold(computer, status, null, ownLabel);
        // A PC that dropped off keeps its last status, and then the hold is about reaching it.
        const refused = isReachable(computer) && status?.allowed === false;
        return planPc({
          id: computer.id,
          label: computer.label,
          local: false,
          hold: refused ? `Needs permission: ${hold}` : hold,
          snapshot: computerEvidence.get(computer.id)?.snapshot ?? null,
          status,
          latestVersion,
          now,
        });
      }),
    ];
  };

  /**
   * Runs every row that is waiting; the others keep the result they have. `resumed`: the rows come
   * from before a reload, and each one still under way is picked up at the stage it had.
   */
  const launch = async (next: Row[], resumed = false) => {
    // One run at a time drives the PCs. A run whose panel has gone (see the effect below) sends
    // and shows nothing more: the one that picks it up goes on from the stored stages.
    stop.current?.abort();
    const { signal } = (stop.current = new AbortController());
    const live =
      <A extends unknown[], T>(call: (...args: A) => Promise<T>) =>
      (...args: A) =>
        signal.aborted ? Promise.reject(new Error("The run was handed over.")) : call(...args);
    setRun(next);
    const update = ({ id, label }: PcPlan, changes: Partial<Row>) => {
      if (signal.aborted) return;
      setRun((rows) => rows && rows.map((r) => (r.plan.id === id ? { ...r, ...changes } : r)));
      if (changes.stage) announce(`${label}: ${stageText[changes.stage]}.`, `update-${id}`);
    };
    const failures = await Promise.all(
      next.map(async (row) => {
        const { plan, stage, failure: earlier, updated: before } = row;
        if (stage === null || (stage !== "waiting" && !(resumed && running(row)))) return earlier;
        const deps = plan.local ? localDeps(version) : remoteDeps(plan.id);
        const { failure, updated } = await updatePc(
          plan,
          {
            read: live(deps.read),
            startTools: live(deps.startTools),
            startApp: live(deps.startApp),
            sleep: live((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
            now: Date.now,
            onStage: (reached) => update(plan, { stage: reached }),
          },
          stage === "waiting" ? undefined : stage,
        );
        if (signal.aborted) return earlier;
        update(plan, { failure, updated: [...before, ...updated] });
        // The coordinator reads every PC again within 30 seconds, so a failed refresh loses nothing.
        if (!plan.local)
          void change("computers/refresh", { id: plan.id }, "Paired evidence refreshed.", "POST", {
            onError: () => {},
          });
        return failure;
      }),
    );
    if (signal.aborted) return;
    // This PC restarts by itself only after a clean run, and never behind a closed drawer.
    if (
      failures.every((failure) => failure === null) &&
      next.some(({ plan }) => plan.local && plan.app.to !== null)
    )
      setCountdown(RESTART_SECONDS);
    show();
  };

  // A run this window stored before it reloaded goes on, once this PC's version is known. When the
  // panel goes away its run stops driving, so one that is mounted again takes over the same way.
  const loaded = application !== null;
  const takeOver = useEffectEvent(() => {
    if (!stop.current && run?.some(running)) void launch(run, true);
  });
  useEffect(() => {
    if (!loaded) return;
    takeOver();
    return () => {
      stop.current?.abort();
      stop.current = null;
    };
  }, [loaded]);

  return {
    /** How many PCs are updating now, for the sign outside the drawer. */
    activeCount: run?.filter(running).length ?? 0,
    /** Null without a paired PC: this PC alone has its own controls. */
    rows:
      !open || !computers.length
        ? null
        : (run ?? plans().map((plan): Row => ({ plan, stage: null, failure: null, updated: [] }))),
    started: run !== null,
    active,
    countdown,
    start: () =>
      void launch(
        plans().map((plan) => ({
          plan,
          stage: plan.skipped === null ? "waiting" : null,
          failure: null,
          updated: [],
        })),
      ),
    retry: () => {
      const latest = new Map(plans().map((plan) => [plan.id, plan]));
      void launch(
        (run ?? []).map((row): Row => {
          const planned = latest.get(row.plan.id);
          if (row.failure === null || !planned) return row;
          // Its evidence can still list a tool this run has already updated.
          const { updated } = row;
          const tools = planned.tools.filter((tool) => !updated.includes(tool.id));
          const plan = { ...planned, tools };
          if (plan.skipped === null) return { plan, stage: "waiting", failure: null, updated };
          // It finished after all, or it cannot run now: then it stays failed, with today's reason.
          return plan.skipped === UP_TO_DATE
            ? { plan, stage: "done", failure: null, updated }
            : { plan, stage: "failed", failure: plan.skipped, updated };
        }),
      );
    },
    later: () => setCountdown(null),
    /** The drawer closed: that is a Later, and results that were seen make way for the next plan. */
    close: () => {
      setCountdown(null);
      if (!active) setRun(null);
    },
  };
}
export type UpdateEverything = ReturnType<typeof useUpdateEverything>;

function planText({ tools, app }: PcPlan): string {
  return [
    tools.length ? plural(tools.length, "tool") : null,
    app.to === null ? null : `Versionstead ${app.from} → ${app.to}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function PcRow({ row: { plan, stage, failure } }: { row: Row }) {
  const name = plan.local ? "This PC" : plan.label;
  const summary = plan.skipped === null ? planText(plan) : plan.skipped;
  return (
    <li className="update-pc">
      <Collapsible>
        <div className="update-pc-head">
          <strong>{name}</strong>
          {/* A planned update names it below, as "from → to". */}
          {plan.app.from && plan.app.to === null && (
            <span className="muted">Version {plan.app.from}</span>
          )}
          {stage !== null && (
            <Badge
              variant={stage === "failed" ? "error" : stage === "done" ? "success" : "secondary"}
            >
              {stageText[stage]}
            </Badge>
          )}
          {plan.tools.length > 0 && (
            <CollapsibleTrigger
              render={<Button variant="ghost" size="icon" />}
              aria-label={`Tools to update on ${name}`}
            >
              <ChevronDown size={14} aria-hidden />
            </CollapsibleTrigger>
          )}
        </div>
        <p className="muted">{summary}</p>
        {plan.leftOut > 0 && (
          <p className="muted">
            {plural(plan.leftOut, "tool")} left out: review {plan.leftOut === 1 ? "it" : "them"} on{" "}
            {plan.local ? "This PC" : "that PC’s page"}.
          </p>
        )}
        {plan.app.note !== null && plan.app.note !== plan.skipped && (
          <p className="muted">{plan.app.note}</p>
        )}
        {failure !== null && <p className="error-text">{failure}</p>}
        {plan.tools.length > 0 && (
          <CollapsibleContent>
            <ul className="muted">
              {plan.tools.map((tool) => (
                <li key={tool.id}>
                  {tool.name} {tool.version} → {tool.availableVersion}
                </li>
              ))}
            </ul>
          </CollapsibleContent>
        )}
      </Collapsible>
    </li>
  );
}

/** Update everything in the updates drawer: every PC, what it will do, and how it went. */
export function UpdateEverythingPanel({ run }: { run: UpdateEverything }) {
  if (run.rows === null) return null;
  const ready = run.rows.filter((row) => row.plan.skipped === null).length;
  const failed = run.rows.some((row) => row.failure !== null);
  // The drawer is modal, so only a live region inside it is heard.
  const progress = run.started
    ? run.rows
        .filter((row) => row.stage !== null)
        .map((row) => `${row.plan.local ? "This PC" : row.plan.label}: ${stageText[row.stage!]}`)
        .join(". ")
    : "";
  return (
    <section className="update-action update-everything" aria-labelledby="update-everything">
      <h3 id="update-everything">Update everything</h3>
      <p className="sr-only" role="status">
        {/* Said once: the seconds shown below would be read out again at every tick. */}
        {run.countdown === null
          ? progress
          : `This PC restarts in ${RESTART_SECONDS} seconds. Press Later to cancel.`}
      </p>
      <ul>
        {run.rows.map((row) => (
          <PcRow key={row.plan.id} row={row} />
        ))}
      </ul>
      {!run.started ? (
        <Button variant="primary" disabled={ready === 0} onClick={run.start}>
          Update {plural(ready, "PC")}
        </Button>
      ) : run.countdown !== null ? (
        <div className="update-pc-head">
          <strong role="timer">Restarting in {run.countdown}s</strong>
          <Button onClick={run.later}>Later</Button>
        </div>
      ) : (
        failed &&
        !run.active && (
          <Button variant="primary" onClick={run.retry}>
            <RotateCcw aria-hidden />
            Retry failed
          </Button>
        )
      )}
    </section>
  );
}
