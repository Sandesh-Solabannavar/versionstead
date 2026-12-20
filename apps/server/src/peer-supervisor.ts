import type { PeerErrorKind } from "./adapters/paired-computers.ts";

export type PeerPhase = "idle" | "connected" | "backoff" | "blocked";

export interface PeerHealth {
  phase: PeerPhase;
  failures: number;
  nextAttemptAt: number;
  blockedReason: string | null;
}

const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 300_000;

/** Actionable owner-facing error message for a classified paired-PC failure. */
export function peerFailureMessage(kind: PeerErrorKind): string {
  switch (kind) {
    case "unauthorized":
      return "Pairing was revoked on this PC. Re-pair with a fresh link to reconnect. Last received evidence is retained.";
    case "cert-mismatch":
      return "This PC's HTTPS certificate changed. Re-pair with a fresh link to reconnect. Last received evidence is retained.";
    case "cert-expired":
      return "This PC's HTTPS certificate expired. Renew sharing there and re-pair to reconnect. Last received evidence is retained.";
    case "rate-limited":
      return "This PC was asked to refresh recently. Waiting before retrying. Last received evidence is retained.";
    case "malformed":
      return "This PC returned evidence Versionstead could not read. Last received evidence is retained.";
    default:
      return "This PC is unreachable right now. Check its network route, firewall, and sharing status. Last received evidence is retained.";
  }
}

/** Only an explicit 401 revocation permanently halts polling; certificate failures retry slowly at the 300 s cap
 * so slow-booting clocks or temporary DHCP swaps recover automatically. */
export function isBlockedPeerFailure(kind: PeerErrorKind): boolean {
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
        blockedReason: null,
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
      blockedReason: null,
    });
  }

  recordFailure(id: string, kind: PeerErrorKind, now: number = Date.now()): PeerHealth {
    if (isBlockedPeerFailure(kind)) {
      const next: PeerHealth = {
        phase: "blocked",
        failures: (this.#states.get(id)?.failures ?? 0) + 1,
        nextAttemptAt: Number.POSITIVE_INFINITY,
        blockedReason: peerFailureMessage(kind),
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
        blockedReason: null,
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
      blockedReason: null,
    };
    this.#states.set(id, next);
    return next;
  }

  reset(id: string): void {
    this.#states.delete(id);
  }
}
