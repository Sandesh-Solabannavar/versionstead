import type { PeerErrorKind } from "./adapters/paired-computers.ts";

export type PeerPhase = "idle" | "connected" | "backoff" | "blocked";

export interface PeerHealth {
  phase: PeerPhase;
  failures: number;
  nextAttemptAt: number;
  /** What the last attempt failed with; null for a failure that is explained elsewhere. */
  kind: PeerErrorKind | null;
}

const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 300_000;

/** What broke and what to try, as the owner of the PC that could not read `computer` sees it. */
export function peerFailure(
  kind: PeerErrorKind,
  computer: { label: string; origin: string; ssh?: unknown },
): { message: string; steps: string[] } {
  const { label } = computer;
  const { host, port } = new URL(computer.origin);
  const sharing = `On ${label}, open Settings → Connections and check that Network access is on at ${host}.`;
  const pairAgain = `On ${label}, create a pairing link in Settings → Connections. Then add it here with Add environment.`;
  switch (kind) {
    case "unauthorized":
      return { message: `${label} revoked or removed this PC's access.`, steps: [pairAgain] };
    case "cert-mismatch":
      return {
        message: `${label}'s address answered with a different HTTPS certificate, so nothing was sent to it.`,
        steps: [
          `${sharing} Another device may have that address now.`,
          `If ${label} has a new certificate, pair again: create a pairing link there and add it here.`,
        ],
      };
    case "cert-expired":
      return {
        message: `${label}'s HTTPS certificate has expired or is not valid yet.`,
        steps: [
          "Check that the date and time are right on both PCs.",
          `If they are, turn Network access off and on in Settings → Connections on ${label}. That creates a new certificate, so pair again afterwards.`,
        ],
      };
    case "rate-limited":
      return { message: `${label} was asked too often and wants this PC to wait.`, steps: [] };
    case "malformed":
      return {
        message: `${label} sent evidence this PC could not read.`,
        steps: ["Update Versionstead on both PCs."],
      };
    case "not-found":
    case "rejected":
      return {
        message: `${label} answered but did not accept the request.`,
        steps: ["Update Versionstead on both PCs.", `Restart Versionstead on ${label}.`],
      };
    case "refused":
      return {
        message: `${label}'s address answered, but Versionstead is not accepting connections there.`,
        steps: [`Start Versionstead on ${label}.`, sharing],
      };
    case "transient":
      return computer.ssh
        ? {
            message: `${label} did not answer through SSH.`,
            steps: [`Start Versionstead on ${label}.`, sharing],
          }
        : {
            message: `${label} did not answer.`,
            steps: [
              `Check that ${label} is on, awake, and on the same network or tailnet as this PC.`,
              `${sharing} Its address can change.`,
              `Check that its firewall allows incoming TCP port ${port || 443}.`,
            ],
          };
  }
}

/** Only an explicit 401 revocation permanently halts polling; certificate failures retry slowly at the 300 s cap
 * so slow-booting clocks or temporary DHCP swaps recover automatically. */
export function isBlockedPeerFailure(kind: PeerErrorKind | null): boolean {
  return kind === "unauthorized";
}

/**
 * Per-computer connection supervisor: halts polling on permanent revocation (401), retries
 * certificate mismatches/expiries at the 300 s cap, and applies capped exponential backoff
 * (30 s -> 300 s) to transient network failures.
 */
export class PeerSupervisor {
  readonly #states = new Map<string, PeerHealth>();
  readonly #jitter: () => number;

  constructor(jitter: () => number = Math.random) {
    this.#jitter = jitter;
  }

  read(id: string): PeerHealth {
    return (
      this.#states.get(id) ?? {
        phase: "idle",
        failures: 0,
        nextAttemptAt: 0,
        kind: null,
      }
    );
  }

  isDue(id: string, now: number = Date.now()): boolean {
    const state = this.#states.get(id);
    if (!state) return true;
    if (state.phase === "blocked") return false;
    return now >= state.nextAttemptAt;
  }

  recordSuccess(id: string): void {
    this.#states.set(id, {
      phase: "connected",
      failures: 0,
      nextAttemptAt: 0,
      kind: null,
    });
  }

  recordFailure(id: string, kind: PeerErrorKind | null, now: number = Date.now()): PeerHealth {
    if (isBlockedPeerFailure(kind)) {
      const next: PeerHealth = {
        phase: "blocked",
        failures: (this.#states.get(id)?.failures ?? 0) + 1,
        nextAttemptAt: Number.POSITIVE_INFINITY,
        kind,
      };
      this.#states.set(id, next);
      return next;
    }
    const failures = (this.#states.get(id)?.failures ?? 0) + 1;
    if (kind === "cert-mismatch" || kind === "cert-expired") {
      // Retry certificate issues slowly (300 s cap) so a slow clock or temporary DHCP IP swap self-heals.
      const next: PeerHealth = {
        phase: "backoff",
        failures,
        nextAttemptAt: now + MAX_BACKOFF_MS,
        kind,
      };
      this.#states.set(id, next);
      return next;
    }
    const raw = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(failures - 1, 4));
    // Downward jitter (85%..100%) avoids pushing the first 30 s retry past the next 30 s poll tick.
    const waitMs = Math.round(raw * (0.85 + Math.max(0, Math.min(1, this.#jitter())) * 0.15));
    const next: PeerHealth = {
      phase: "backoff",
      failures,
      nextAttemptAt: now + waitMs,
      kind,
    };
    this.#states.set(id, next);
    return next;
  }

  reset(id: string): void {
    this.#states.delete(id);
  }
}
