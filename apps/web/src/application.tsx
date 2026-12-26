import {
  createContext,
  useContext,
  useEffect,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  useRef,
  type ReactNode,
} from "react";
import {
  decodeApplicationSnapshot,
  decodeComputerSnapshot,
  decodePairedComputer,
  decodeRemovedComputer,
  parsePairingInvitation,
  type ApplicationSnapshot,
  type SshTarget,
} from "@versionstead/contracts/application";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { pollApplicationSnapshot, staleEvidence } from "./computer-evidence";
import { coordinatorEvents } from "./lib/coordinator-events";
import { decodeBody, request, send, useMonitoring, usePageVisible } from "./monitoring";
import type { ActionOptions } from "./monitoring-actions";
import { toast } from "./components/ui/toast";

/** What each paired PC last sent, with the digest it was read under. */
type ComputerEvidence = ReadonlyMap<string, { digest: string; snapshot: MonitoringSnapshot }>;

const Context = createContext<{
  snapshot: ApplicationSnapshot | null;
  /**
   * Looked up by the id of a connected PC. A PC missing here has sent nothing, or its evidence is
   * still being read or could not be read; an entry of a PC since removed is never looked up.
   */
  computerEvidence: ComputerEvidence;
  /** The digest of each PC's evidence that could not be read; see latestEvidence(). */
  unreadableEvidence: ReadonlyMap<string, string>;
  /** Reads a PC's evidence again after its read failed. */
  retryEvidence: (id: string) => void;
  error: string | null;
  refresh: () => Promise<void>;
  discovering: boolean;
  discover: () => Promise<void>;
  /** Forgets a connected PC and says whether that PC was told; false when the request failed. */
  removeComputer: (
    computer: { id: string; label: string },
    options?: ActionOptions,
  ) => Promise<boolean>;
  /** `back`: also let that PC read this one, which its pairing link must have asked for. */
  connectComputer: (invitation: string, ssh?: SshTarget, back?: boolean) => Promise<void>;
  change: (
    path: string,
    body: unknown,
    message: string,
    method?: string,
    options?: ActionOptions,
  ) => Promise<ApplicationSnapshot | null>;
} | null>(null);

export function ApplicationProvider({ children }: { children: ReactNode }) {
  const { connection, mutate } = useMonitoring();
  const visible = usePageVisible();
  const [snapshot, setSnapshot] = useState<ApplicationSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const discovery = useRef<Promise<void> | null>(null);
  // The last polled ETag and body; other snapshot updates invalidate in-flight polls and clear both
  // so an older 304/200 response can never restore a stale ETag or clobber newer UI state.
  const polled = useRef<string | null>(null);
  const etag = useRef<string | null>(null);
  const pollGeneration = useRef(0);
  const refreshSeq = useRef(0);
  const refreshInFlight = useRef(false);
  const refreshDirty = useRef(false);
  const invalidatePoll = useCallback(() => {
    pollGeneration.current++;
    refreshSeq.current++;
    polled.current = null;
    etag.current = null;
  }, []);
  const [computerEvidence, setComputerEvidence] = useState<ComputerEvidence>(new Map());
  const [unreadableEvidence, setUnreadableEvidence] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  // The digest last asked for each PC. A digest is asked for once (a failed or empty answer marks it
  // unreadable instead), and only the newest request of a PC may store what it receives.
  const reading = useRef(new Map<string, string>());
  const discover = useCallback(() => {
    if (discovery.current) return discovery.current;
    setDiscovering(true);
    discovery.current = (async () => {
      try {
        const value = await request("/api/application/discover", decodeApplicationSnapshot, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(30000),
        });
        invalidatePoll();
        setSnapshot(value);
        setError(null);
        toast.add({
          id: "action-feedback",
          title: "Source control status refreshed.",
          type: "success",
        });
      } catch (failure) {
        setError(
          failure instanceof Error ? failure.message : "Source control could not be refreshed.",
        );
      } finally {
        setDiscovering(false);
        discovery.current = null;
      }
    })();
    return discovery.current;
  }, [invalidatePoll]);
  const refresh = useCallback(async function runRefresh() {
    if (refreshInFlight.current) {
      refreshDirty.current = true;
      return;
    }
    refreshInFlight.current = true;
    refreshDirty.current = false;
    const startGeneration = pollGeneration.current;
    const seq = ++refreshSeq.current;
    try {
      const next = await pollApplicationSnapshot({
        etag: etag.current,
        polledText: polled.current,
        fetchApplication: async (ifNoneMatch) => {
          const response = await send("/api/application", {
            ...(ifNoneMatch ? { headers: { "If-None-Match": ifNoneMatch } } : {}),
            signal: AbortSignal.timeout(15000),
          });
          if (response === null) return null;
          return { etag: response.headers.get("ETag"), text: () => response.text() };
        },
        decode: (text) => decodeBody(text, decodeApplicationSnapshot),
      });
      if (pollGeneration.current !== startGeneration || seq !== refreshSeq.current) return;
      etag.current = next.etag;
      polled.current = next.polledText;
      if (next.snapshot !== undefined) setSnapshot(next.snapshot);
      setError(null);
    } catch (failure) {
      if (pollGeneration.current !== startGeneration || seq !== refreshSeq.current) return;
      setError(
        failure instanceof Error ? failure.message : "Application settings could not be read.",
      );
    } finally {
      refreshInFlight.current = false;
      if (refreshDirty.current) {
        refreshDirty.current = false;
        void runRefresh();
      }
    }
  }, []);
  const sseConnected = useSyncExternalStore(
    coordinatorEvents.subscribeStatus,
    coordinatorEvents.isConnected,
  );
  useEffect(
    () => () => {
      refreshSeq.current++;
      refreshDirty.current = false;
    },
    [],
  );
  // React immediately to coordinator application push events and ready catch-ups while visible.
  useEffect(() => {
    if (connection !== "connected" || !visible) return;
    return coordinatorEvents.subscribe((kind) => {
      if (kind === "ready" || kind === "application") void refresh();
    });
  }, [connection, refresh, visible]);
  // Polling pauses while the page is hidden and slows to a 30 s safety net while SSE is live.
  useEffect(() => {
    if (connection !== "connected" || !visible) return;
    const initial = window.setTimeout(() => {
      void refresh();
    }, 0);
    const timer = window.setInterval(
      () => {
        void refresh();
      },
      sseConnected ? 30_000 : 5_000,
    );
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [connection, refresh, sseConnected, visible]);
  // When the coordinator connection recovers, clear unreadable peer evidence on the next tick so it retries immediately;
  // while connected and visible, retry unreadable peer evidence on a bounded 30-second timer.
  const prevConnection = useRef(connection);
  useEffect(() => {
    const reconnected = prevConnection.current !== "connected" && connection === "connected";
    prevConnection.current = connection;
    if (connection !== "connected" || !visible || unreadableEvidence.size === 0) return;
    const timer = window.setTimeout(
      () => {
        setUnreadableEvidence((prev) => (prev.size === 0 ? prev : new Map()));
      },
      reconnected ? 0 : 30_000,
    );
    return () => window.clearTimeout(timer);
  }, [connection, visible, unreadableEvidence]);
  // The polled read carries each PC's evidence digest, not the evidence. The evidence is read when its
  // digest is new: on load, after the PC's own refresh, and when the coordinator's 30-second refresh
  // found changes. Failed reads also show Retry and retry automatically on reconnect or after 30 s.
  useEffect(() => {
    if (!snapshot || connection !== "connected") return;
    for (const { id, snapshotDigest } of staleEvidence(
      snapshot.computers,
      computerEvidence,
      unreadableEvidence,
    )) {
      if (reading.current.get(id) === snapshotDigest) continue;
      reading.current.set(id, snapshotDigest);
      const failed = () => {
        if (reading.current.get(id) !== snapshotDigest) return;
        reading.current.delete(id);
        setUnreadableEvidence((unreadable) => new Map(unreadable).set(id, snapshotDigest));
      };
      void request(
        `/api/application/computers/${encodeURIComponent(id)}/snapshot`,
        decodeComputerSnapshot,
        { signal: AbortSignal.timeout(30000) },
      )
        .then(({ snapshotDigest: digest, snapshot: evidence }) => {
          if (reading.current.get(id) !== snapshotDigest) return;
          if (digest && evidence)
            setComputerEvidence((held) => new Map(held).set(id, { digest, snapshot: evidence }));
          else failed();
        })
        .catch(failed);
    }
  }, [snapshot, computerEvidence, unreadableEvidence, connection]);
  const retryEvidence = useCallback((id: string) => {
    setUnreadableEvidence((unreadable) => {
      const next = new Map(unreadable);
      next.delete(id);
      return next;
    });
  }, []);
  const change = useCallback(
    async (
      path: string,
      body: unknown,
      message: string,
      method = "POST",
      options?: ActionOptions,
    ) => {
      invalidatePoll();
      if (path === "update")
        setSnapshot((previous) =>
          previous
            ? { ...previous, update: { ...previous.update, status: "checking", error: null } }
            : previous,
        );
      const result = await mutate(
        `/api/application/${path}`,
        body,
        decodeApplicationSnapshot,
        message,
        method,
        options,
      );
      if (result) setSnapshot(result);
      else await refresh();
      return result;
    },
    [invalidatePoll, mutate, refresh],
  );
  const removeComputer = useCallback(
    async ({ id, label }: { id: string; label: string }, options?: ActionOptions) => {
      invalidatePoll();
      // No fixed notice: what is said depends on whether the other PC was told.
      const result = await mutate(
        "/api/application/computers/remove",
        { id },
        decodeRemovedComputer,
        "",
        "POST",
        options,
      );
      if (!result) {
        await refresh();
        return false;
      }
      const { revokeError, ...removed } = result;
      setSnapshot(removed);
      if (revokeError)
        toast.add({
          id: "action-feedback",
          title: `Removed here, but ${label} still lists this PC.`,
          description: `${revokeError} On ${label}, open Settings › Connections and revoke this PC under Authorized clients.`,
          type: "warning",
        });
      else
        toast.add({
          id: "action-feedback",
          // True either way: it dropped this PC now, or had ended the pairing itself before.
          title: `Environment removed. ${label} does not list this PC.`,
          type: "success",
        });
      return true;
    },
    [invalidatePoll, mutate, refresh],
  );
  const connectComputer = useCallback(
    async (invitation: string, ssh?: SshTarget, back?: boolean) => {
      const { backError, ...result } = await request(
        "/api/application/computers",
        decodePairedComputer,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ invitation, ...(ssh ? { ssh } : {}), ...(back ? { back } : {}) }),
          signal: AbortSignal.timeout(45000),
        },
      );
      invalidatePoll();
      setSnapshot(result);
      setError(null);
      // The pairing itself worked: only the way back is reported as failed, with the other PC's reason.
      if (backError) {
        const { label } = parsePairingInvitation(invitation).identity;
        toast.add({
          id: "action-feedback",
          title: `Connected, but ${label} cannot read this PC.`,
          description: backError,
          type: "warning",
        });
      } else
        toast.add({
          id: "action-feedback",
          title: back ? "Both PCs connected." : "Remote environment connected.",
          type: "success",
        });
    },
    [invalidatePoll],
  );
  const value = useMemo(
    () => ({
      snapshot,
      computerEvidence,
      unreadableEvidence,
      retryEvidence,
      error,
      refresh,
      change,
      discover,
      discovering,
      connectComputer,
      removeComputer,
    }),
    [
      snapshot,
      computerEvidence,
      unreadableEvidence,
      retryEvidence,
      error,
      refresh,
      change,
      discover,
      discovering,
      connectComputer,
      removeComputer,
    ],
  );
  return <Context value={value}>{children}</Context>;
}
export function useApplication() {
  const value = useContext(Context);
  if (!value) throw new Error("Application provider is missing.");
  return value;
}
