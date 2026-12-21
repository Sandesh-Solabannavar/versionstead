/**
 * Shared ref-counted EventSource subscription to the local coordinator's `GET /api/events` SSE stream.
 * Opens at most one stream per window, emits `ready` on every connect/reconnect for catch-up reads,
 * retries with bounded backoff if a previously healthy stream closes (e.g. 503), and falls back
 * cleanly if SSE is unsupported on an older coordinator.
 */

export type CoordinatorEventKind = "ready" | "monitoring" | "progress" | "application";

type EventListener = (kind: CoordinatorEventKind) => void;
type StatusListener = (connected: boolean) => void;

export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

const READY_STATE_CLOSED = 2;
const MAX_CONSECUTIVE_ERRORS_BEFORE_FALLBACK = 3;
const DEFAULT_RECONNECT_BASE_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;

export function createCoordinatorEventBus(
  createSource: EventSourceFactory | null = typeof EventSource === "function"
    ? (url) => new EventSource(url, { withCredentials: true })
    : null,
  options: { reconnectBaseMs?: number } = {},
) {
  const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const listeners = new Set<EventListener>();
  const statusListeners = new Set<StatusListener>();
  let source: EventSourceLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let desired = false;
  let connected = false;
  let everReady = false;
  let consecutiveErrors = 0;

  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    for (const listener of statusListeners) listener(connected);
  };

  const emit = (kind: CoordinatorEventKind) => {
    for (const listener of listeners) listener(kind);
  };

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (!desired || !createSource || reconnectTimer !== null) return;
    const exponent = Math.max(0, consecutiveErrors - 1);
    const delayMs = Math.min(MAX_RECONNECT_MS, reconnectBaseMs * 2 ** exponent);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (desired) open();
    }, delayMs);
  };

  const open = () => {
    if (!createSource || !desired) return;
    if (source && source.readyState !== READY_STATE_CLOSED) return;
    if (source) {
      source.close();
      source = null;
    }
    const next = createSource("/api/events");
    source = next;
    const onReady = () => {
      if (source !== next) return;
      everReady = true;
      consecutiveErrors = 0;
      clearReconnect();
      setConnected(true);
      // Emit ready on every initial connect and reconnect so providers catch up on changes
      // that occurred while connecting or offline before backing off fallback polling.
      emit("ready");
    };
    const onMonitoring = () => {
      if (source === next) emit("monitoring");
    };
    const onProgress = () => {
      if (source === next) emit("progress");
    };
    const onApplication = () => {
      if (source === next) emit("application");
    };
    const onError = () => {
      if (source !== next) return;
      consecutiveErrors++;
      setConnected(false);
      // If the coordinator has never accepted /api/events (e.g. older build returning 404),
      // close cleanly and rely on fallback polling until the next reconnect cycle.
      if (!everReady) {
        next.close();
        source = null;
        return;
      }
      // If the browser permanently closed the stream (e.g. 503 during saturation/restart) or
      // repeatedly errored, drop the dead instance and reconnect with bounded backoff.
      if (
        next.readyState === READY_STATE_CLOSED ||
        consecutiveErrors >= MAX_CONSECUTIVE_ERRORS_BEFORE_FALLBACK
      ) {
        next.close();
        source = null;
        scheduleReconnect();
      }
    };
    next.addEventListener("ready", onReady);
    next.addEventListener("monitoring", onMonitoring);
    next.addEventListener("progress", onProgress);
    next.addEventListener("application", onApplication);
    next.addEventListener("error", onError);
  };

  const stop = () => {
    desired = false;
    clearReconnect();
    if (source) {
      source.close();
      source = null;
    }
    everReady = false;
    consecutiveErrors = 0;
    setConnected(false);
  };

  const start = () => {
    desired = true;
    open();
  };

  return {
    start,
    stop,
    isConnected: () => connected,
    subscribe(listener: EventListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeStatus(listener: StatusListener): () => void {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
  };
}

export const coordinatorEvents = createCoordinatorEventBus();
