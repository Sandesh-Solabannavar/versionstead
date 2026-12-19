import { randomUUID } from "node:crypto";
import type {
  GlobalToolUpdateBatch,
  GlobalToolUpdateRequest,
  RemoteUpdateDelivery,
  RemoteUpdateResult,
} from "@versionstead/contracts/global-tool-updates";

/** An owner-facing refusal with the HTTP status the requesting PC receives. */
export class RemoteUpdateRefused extends Error {
  readonly status: 403 | 409 | 429 | 504;
  constructor(status: 403 | 409 | 429 | 504, message: string) {
    super(message);
    this.status = status;
  }
}

type Timings = { holdMs: number; ackMs: number; presenceMs: number; cooldownMs: number };

/**
 * Hands a paired client's update request to this PC's desktop app, which waits on a long poll, and
 * keeps the resulting batch for the client that started it. All state is in memory: a restarted
 * coordinator has no remote batch, so nothing stale can block the next start.
 */
export class RemoteUpdateBroker {
  readonly #timings: Timings;
  readonly #now: () => number;
  #held: ((delivery: RemoteUpdateDelivery | null) => void) | null = null;
  #lastPollEnd = -Infinity;
  #pending: RemoteUpdateDelivery | null = null;
  #awaiting: {
    requestId: string;
    clientId: string;
    hostLabel: string;
    settle: (error: RemoteUpdateRefused | null) => void;
  } | null = null;
  readonly #lastStart = new Map<string, number>();
  #owner: string | null = null;
  /** Accepted by the app but no progress reported yet. */
  #accepted = false;
  #batch: GlobalToolUpdateBatch | null = null;
  /** When the app was last seen, if it went away while the remote batch was unfinished. */
  #closedAt: number | null = null;

  constructor(timings: Partial<Timings> = {}, now: () => number = Date.now) {
    this.#timings = { holdMs: 8000, ackMs: 10000, presenceMs: 5000, cooldownMs: 10000, ...timings };
    this.#now = now;
  }

  next(signal?: AbortSignal): Promise<RemoteUpdateDelivery | null> {
    this.#noteAbsence();
    this.#held?.(null);
    if (signal?.aborted) {
      this.#lastPollEnd = this.#now();
      return Promise.resolve(null);
    }
    const pending = this.#pending;
    if (pending !== null) {
      this.#pending = null;
      this.#lastPollEnd = this.#now();
      return Promise.resolve(pending);
    }
    return new Promise((resolve) => {
      const finish = (delivery: RemoteUpdateDelivery | null) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        if (this.#held === finish) this.#held = null;
        this.#lastPollEnd = this.#now();
        resolve(delivery);
      };
      const aborted = () => finish(null);
      const timer = setTimeout(aborted, this.#timings.holdMs);
      signal?.addEventListener("abort", aborted, { once: true });
      this.#held = finish;
    });
  }

  present(): boolean {
    return this.#held !== null || this.#now() - this.#lastPollEnd < this.#timings.presenceMs;
  }

  start(
    client: { id: string; label: string },
    hostLabel: string,
    items: readonly GlobalToolUpdateRequest[],
  ): Promise<void> {
    this.#noteAbsence();
    const last = this.#lastStart.get(client.id);
    if (last !== undefined && this.#now() - last < this.#timings.cooldownMs) {
      return Promise.reject(
        new RemoteUpdateRefused(
          429,
          "Updates were started from this PC moments ago. Try again in a few seconds.",
        ),
      );
    }
    if (!this.present()) {
      return Promise.reject(
        new RemoteUpdateRefused(
          409,
          `Versionstead's desktop app isn't running on ${hostLabel}, or nobody is signed in.`,
        ),
      );
    }
    if (this.#awaiting !== null || this.#active()) {
      return Promise.reject(
        new RemoteUpdateRefused(409, `Updates are already running on ${hostLabel}.`),
      );
    }
    this.#lastStart.set(client.id, this.#now());
    const requestId = randomUUID();
    this.#deliver({ start: { requestId, clientLabel: client.label, items }, stop: false });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // An unanswered start must not reach an app that polls later; the requester was told it failed.
        if (this.#pending?.start?.requestId === requestId) {
          this.#pending = null;
          // Never delivered, so nothing started: a retry is not held back.
          this.#lastStart.delete(client.id);
        }
        settle(
          new RemoteUpdateRefused(
            504,
            `${hostLabel} did not answer in time; updates may have started there.`,
          ),
        );
      }, this.#timings.ackMs);
      const settle = (error: RemoteUpdateRefused | null) => {
        clearTimeout(timer);
        this.#awaiting = null;
        if (error === null) resolve();
        else reject(error);
      };
      this.#awaiting = { requestId, clientId: client.id, hostLabel, settle };
    });
  }

  result(result: RemoteUpdateResult): void {
    const awaiting = this.#awaiting;
    if (awaiting === null || awaiting.requestId !== result.requestId) return;
    if (result.ok) {
      this.#owner = awaiting.clientId;
      this.#accepted = true;
      this.#batch = null;
      this.#closedAt = null;
    } else this.#lastStart.delete(awaiting.clientId);
    awaiting.settle(result.ok ? null : new RemoteUpdateRefused(409, result.message));
  }

  progress(batch: GlobalToolUpdateBatch): void {
    // The first report after an accepted start names the remote batch; later ones must match it.
    if (!this.#accepted && this.#batch?.id !== batch.id) return;
    if (this.#batch?.id === batch.id && this.#batch.status === "finished") return;
    this.#accepted = false;
    this.#batch = batch;
    this.#closedAt = null;
  }

  read(
    clientId: string,
    hostLabel: string,
  ): { appRunning: boolean; batch: GlobalToolUpdateBatch | null } {
    this.#noteAbsence();
    const appRunning = this.present();
    const batch = this.#owner === clientId ? this.#batch : null;
    if (batch === null || this.#closedAt === null || batch.status === "finished") {
      return { appRunning, batch };
    }
    return {
      appRunning,
      batch: {
        ...batch,
        status: "finished",
        finishedAt: new Date(this.#closedAt).toISOString(),
        note: `The desktop app on ${hostLabel} closed before the run finished.`,
      },
    };
  }

  stop(clientId: string): void {
    this.#noteAbsence();
    if (this.#owner === clientId && this.#active()) this.#deliver({ start: null, stop: true });
  }

  /** Releases any open long-poll or pending start waiter so coordinator shutdown finishes promptly. */
  close(): void {
    const awaiting = this.#awaiting;
    const undelivered = awaiting !== null && this.#pending?.start?.requestId === awaiting.requestId;
    this.#pending = null;
    this.#held?.(null);
    if (awaiting !== null) {
      if (undelivered) this.#lastStart.delete(awaiting.clientId);
      awaiting.settle(
        new RemoteUpdateRefused(
          409,
          undelivered
            ? "Monitoring is stopping."
            : `Monitoring is stopping; updates may have started on ${awaiting.hostLabel}.`,
        ),
      );
    }
  }

  #deliver(delivery: RemoteUpdateDelivery) {
    if (this.#held === null) this.#pending = delivery;
    else this.#held(delivery);
  }

  #active() {
    return (
      this.#closedAt === null &&
      (this.#accepted || (this.#batch !== null && this.#batch.status !== "finished"))
    );
  }

  /**
   * An app that stopped polling mid-run took its batch with it; a relaunched app will not report it.
   * ponytail: an app that relaunches within presenceMs mid-run, or before its first progress, leaves the host busy until the coordinator restarts; bound the accepted state's lifetime if that is ever seen.
   */
  #noteAbsence() {
    if (this.present() || !this.#active()) return;
    this.#accepted = false;
    this.#closedAt = this.#lastPollEnd;
  }
}
