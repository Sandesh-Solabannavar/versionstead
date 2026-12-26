import type { ApplicationSnapshot } from "./application.ts";
import type { MonitoringSnapshot } from "./monitoring.ts";

/** One thing Diagnostics looked at, in words that hold no PC, account, folder or address. */
export type HealthCheck = {
  id:
    | "connections"
    | "credentials"
    | "network-access"
    | "certificate"
    | "connected-pcs"
    | "accounts"
    | "notifications"
    | "tools"
    | "scans"
    | "window";
  state: "ok" | "problem";
  title: string;
  detail: string;
};

const count = (n: number, total: number, noun: string) => `${n} of ${total} ${noun}`;

/**
 * What the two snapshots say about the parts that fail quietly: the credential store, the paired
 * listener and its certificate, connected PCs, accounts, the notification address, the package
 * managers and the last scans. It reads what the monitor already recorded and asks nothing new, so
 * each line is as fresh as that record. A part that is switched off, never set up, or that an older
 * monitor does not report has no line or passes: nothing is claimed about it.
 */
export function healthChecks(
  app: Pick<
    ApplicationSnapshot,
    | "credentialStorageAvailable"
    | "credentialStorageIssue"
    | "sharing"
    | "computers"
    | "providers"
    | "outbound"
    | "connectionsLostAt"
  >,
  monitoring: Pick<MonitoringSnapshot, "inventory" | "projects">,
  now: number,
): HealthCheck[] {
  const checks: HealthCheck[] = [];
  const add = (id: HealthCheck["id"], title: string, problem: string | null, fine: string) =>
    checks.push({ id, title, state: problem ? "problem" : "ok", detail: problem ?? fine });

  if (app.connectionsLostAt)
    add(
      "connections",
      "Saved connections",
      "They could not be read when Versionstead started, so it started without them: accounts are signed out, and connected PCs, paired clients, Network access and the notification address need setting up again. The record that could not be read is kept in the database.",
      "",
    );
  add(
    "credentials",
    "Saved sign-ins",
    app.credentialStorageAvailable
      ? null
      : `${app.credentialStorageIssue ?? "This PC cannot keep protected credentials."} Until it can, accounts, connected PCs and the notification address cannot be used.`,
    "The credential store can be read and written.",
  );

  const { sharing } = app;
  add(
    "network-access",
    "Network access",
    sharing.enabled && sharing.error
      ? "On, but not listening, so no paired PC can read this one. Settings › Connections shows why."
      : null,
    sharing.enabled ? "Listening for paired PCs." : "Off: no other PC can read this one.",
  );
  // Only a certificate that is being served is judged; a listener that failed serves none.
  const ends =
    sharing.enabled && !sharing.error ? Date.parse(sharing.certificateExpiresAt ?? "") : NaN;
  if (Number.isFinite(ends)) {
    const days = Math.floor((ends - now) / 86_400_000);
    const renew =
      "Turn Network access off and on to make a new one; paired PCs must then pair again.";
    add(
      "certificate",
      "HTTPS certificate",
      days < 0
        ? `It has expired, so paired PCs refuse this PC. ${renew}`
        : days < 30
          ? `It expires in ${days} day${days === 1 ? "" : "s"}; paired PCs refuse this PC after that. ${renew}`
          : null,
      `Valid for ${days} more days.`,
    );
  }

  const computers = app.computers.filter((computer) => computer.enabled !== false);
  const unread = computers.filter((computer) => computer.error !== null).length;
  add(
    "connected-pcs",
    "Connected PCs",
    unread
      ? `${count(unread, computers.length, "connected PCs")} could not be read at the last try. Settings › Connections shows why for each.`
      : null,
    computers.length ? "Every connected PC was read at the last try." : "None is connected.",
  );

  const accounts = app.providers.filter(
    (provider) => provider.enabled && provider.account !== null,
  );
  const refused = accounts.filter((provider) => provider.error !== null).length;
  add(
    "accounts",
    "GitHub and GitLab accounts",
    refused
      ? `The last check of ${count(refused, accounts.length, "connected accounts")} failed. Settings › Source control shows why.`
      : null,
    accounts.length ? "Every connected account passed its last check." : "None is connected.",
  );

  if (app.outbound?.configured)
    add(
      "notifications",
      "Notification address",
      app.outbound.error
        ? "The last message to it did not arrive. Settings › Notifications shows why."
        : null,
      "The last message to it was accepted, or none has been sent yet.",
    );

  const managers = monitoring.inventory.managers;
  if (managers) {
    const names = { npm: "npm", bun: "Bun" } as const;
    const unreadable = managers.filter((manager) => manager.status === "unavailable");
    // Recorded as null: a PATH was searched and held no Node.js. Absent: an older monitor, unknown.
    const nodeless = managers.some(
      (manager) =>
        manager.manager === "npm" && manager.status === "detected" && manager.nodeVersion === null,
    );
    add(
      "tools",
      "Package managers",
      unreadable.length
        ? `${unreadable.map((manager) => names[manager.manager]).join(" and ")} was found but could not be read, so its global tools are not listed. This PC shows why.`
        : nodeless
          ? "npm was found, but no Node.js is on the PATH this monitor runs with, so npm and the tools it installed cannot run from here."
          : null,
      "Every package manager that was found could be read.",
    );
  }

  const scans = [monitoring.inventory.evidence, ...monitoring.projects.map((p) => p.evidence)];
  const failed = scans.filter((scan) => scan.status === "failed").length;
  add(
    "scans",
    "Last scans",
    failed
      ? `${count(failed, scans.length, "targets")} failed their last scan, so what is shown for them is older. Each target shows why.`
      : null,
    "No target's last scan failed.",
  );
  return checks;
}

/** The checks as plain lines, problems marked in words, for a report or a terminal. */
export const healthLines = (checks: readonly HealthCheck[]) =>
  checks.map(
    (check) => `${check.title}: ${check.state === "problem" ? "problem. " : ""}${check.detail}`,
  );

/**
 * Whether the desktop window runs in Chromium's sandbox, as the desktop app answered; null for a
 * browser, an older app, or any answer that is not a yes or no.
 */
export function windowSandboxCheck(sandboxed: unknown): HealthCheck | null {
  if (typeof sandboxed !== "boolean") return null;
  return {
    id: "window",
    state: sandboxed ? "ok" : "problem",
    title: "Window sandbox",
    detail: sandboxed
      ? "On."
      : "Off. This system blocks unprivileged user namespaces, so the AppImage started the window without Chromium's sandbox (Ubuntu 24.04 and newer do this). The .deb package keeps the sandbox: it installs an AppArmor profile for the app.",
  };
}
