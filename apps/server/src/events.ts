import type { ApplicationSnapshot } from "@versionstead/contracts/application";
import type { ScanRecord } from "@versionstead/contracts/monitoring";
import type { ApplicationService } from "./application.ts";
import type { CoordinatorLogger } from "./logger.ts";
import type { MonitoringCoordinator } from "./monitoring.ts";

export interface LogEvent {
  level: "info" | "warn";
  event: string;
  fields: Record<string, unknown>;
}

const MAX_ERRORS = 5;

/**
 * The scans that ended since `seen` (each attempt's id and status then) other than cleanly: by id
 * and kind, never by the target's name. A complete scan is not an event, or the schedule would
 * fill the log.
 */
export function scanEvents(
  seen: ReadonlyMap<string, string>,
  history: readonly ScanRecord[],
): LogEvent[] {
  const events: LogEvent[] = [];
  for (const scan of history) {
    if (scan.status === "scanning" || scan.status === "complete") continue;
    if (seen.get(scan.id) === scan.status) continue;
    const fields = {
      scan: scan.id,
      target: scan.kind,
      targetId: scan.targetId,
      ...(scan.trigger ? { trigger: scan.trigger } : {}),
    };
    events.push(
      scan.cancelled
        ? { level: "info", event: "scan.cancelled", fields }
        : {
            level: "warn",
            event: `scan.${scan.status}`,
            fields: {
              ...fields,
              errors: scan.errors.slice(0, MAX_ERRORS),
              ...(scan.errors.length > MAX_ERRORS
                ? { moreErrors: scan.errors.length - MAX_ERRORS }
                : {}),
            },
          },
    );
  }
  return events;
}

type Watched = Pick<ApplicationSnapshot, "sharing" | "computers" | "providers" | "outbound">;

/**
 * What changed between two readings of the connections: the listener, paired clients, connected
 * PCs, accounts and the notification address. Each is logged when it changes, not while it lasts,
 * and by id: the messages are the ones the window shows, and the logger redacts them again.
 */
export function applicationEvents(before: Watched, after: Watched): LogEvent[] {
  const events: LogEvent[] = [];
  const add = (level: LogEvent["level"], event: string, fields: LogEvent["fields"] = {}) =>
    events.push({ level, event, fields });
  /** A failure that began or changed is a warning; one that ended is logged once as `ended`. */
  const turn = (
    was: string | null | undefined,
    is: string | null,
    failed: string,
    ended: string,
    fields: LogEvent["fields"] = {},
  ) => {
    if (is !== null && is !== was) add("warn", failed, { ...fields, error: is });
    else if (is === null && was) add("info", ended, fields);
  };

  if (before.sharing.enabled !== after.sharing.enabled)
    add("info", after.sharing.enabled ? "sharing.enabled" : "sharing.disabled");
  if (after.sharing.error !== null || after.sharing.enabled)
    turn(before.sharing.error, after.sharing.error, "sharing.listener_failed", "sharing.listening");
  const ids = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id));
  const clients = { was: ids(before.sharing.clients), now: ids(after.sharing.clients) };
  for (const id of clients.was)
    if (!clients.now.has(id)) add("info", "client.removed", { client: id });
  for (const id of clients.now)
    if (!clients.was.has(id)) add("info", "client.paired", { client: id });
  // What a paired PC may do here: starting updates, and snoozing or ignoring this PC's findings.
  for (const now of after.sharing.clients) {
    const was = before.sharing.clients.find((client) => client.id === now.id);
    const [canUpdate, canTriage] = [now.canUpdate === true, now.canTriage === true];
    if (was && ((was.canUpdate === true) !== canUpdate || (was.canTriage === true) !== canTriage))
      add("info", "client.permission", { client: now.id, canUpdate, canTriage });
  }

  const computers = new Map(before.computers.map((computer) => [computer.id, computer]));
  const connected = ids(after.computers);
  for (const id of computers.keys())
    if (!connected.has(id)) add("info", "computer.removed", { computer: id });
  for (const computer of after.computers) {
    const was = computers.get(computer.id);
    if (!was) add("info", "computer.connected", { computer: computer.id });
    turn(was?.error, computer.error, "computer.unreadable", "computer.read", {
      computer: computer.id,
    });
  }

  const key = (provider: Watched["providers"][number]) => `${provider.kind}:${provider.slot ?? 1}`;
  const providers = new Map(before.providers.map((provider) => [key(provider), provider]));
  for (const provider of after.providers)
    turn(
      providers.get(key(provider))?.error,
      provider.error,
      "provider.refused",
      "provider.accepted",
      { provider: provider.kind, ...(provider.slot ? { slot: provider.slot } : {}) },
    );

  // The address is a credential and its error can quote it, so only the fact is logged.
  if (after.outbound?.error && !before.outbound?.error) add("warn", "notification.failed");
  return events;
}

/**
 * Writes those events to the log as they happen, until the returned function is called. It reads
 * the scan list and the small connections reading on each change, never a whole snapshot.
 */
export function recordEvents(
  logger: Pick<CoordinatorLogger, "info" | "warn">,
  monitoring: MonitoringCoordinator,
  application: ApplicationService,
): () => void {
  const write = (events: LogEvent[]) => {
    for (const { level, event, fields } of events) logger[level](event, fields);
  };
  const statuses = () => new Map(monitoring.history.map((scan) => [scan.id, scan.status]));
  let seen = statuses();
  // A snapshot is a copy, so a record the service changes in place still differs from this one.
  let app = application.snapshot();
  // Said at each start until the owner has read it: the start that lost them had no log open yet.
  if (app.connectionsLostAt)
    logger.warn("application.connections_unreadable", { since: app.connectionsLostAt });
  application.audit = (event) => write([event]);
  const stops = [
    () => {
      application.audit = () => {};
    },
    monitoring.subscribe((kind) => {
      if (kind !== "monitoring") return;
      write(scanEvents(seen, monitoring.history));
      seen = statuses();
    }),
    application.subscribe(() => {
      const next = application.snapshot();
      write(applicationEvents(app, next));
      app = next;
    }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
