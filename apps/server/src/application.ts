import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import semver from "semver";
import {
  ApplicationPreferences,
  ChangeApplicationPreferences,
  ProviderConnection,
  ConnectedComputer,
  Sharing,
  type ApplicationSnapshot,
  type ComputerSnapshot,
  type ProviderKind,
  type ProviderSlot,
  type Repository,
  type AppUpdate,
  type TailscaleStatus,
  decodeRemoteEvidence,
  isUnchangedEvidence,
  parsePairingInvitation,
  REPOSITORY,
  REPOSITORY_URL,
  type SshTarget,
} from "@versionstead/contracts/application";
import {
  decodeAcceptedResponse,
  MonitoringSnapshot,
  type CreateFindingRule,
  type Project,
} from "@versionstead/contracts/monitoring";
import {
  decodeRemoteUpdateStatus,
  type GlobalToolUpdateRequest,
  type RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
import { RemoteUpdateBroker, RemoteUpdateRefused } from "./remote-updates.ts";
import type { LogEvent } from "./events.ts";
import { features, type MonitoringCoordinator } from "./monitoring.ts";
import { InputError, inspectProject, object, type YamlParseCache } from "./adapters/projects.ts";
import { discoverTools, inspectGit, runTool } from "./adapters/development-tools.ts";
import {
  providerAccount,
  findRepository,
  listRepositories,
  inspectRepository,
  repositoryDirectory,
} from "./adapters/repositories.ts";
import {
  allPrivateNetworkAddresses,
  createPeerCertificate,
  networkAddresses,
  peerCertificate,
  peerCertificateExpired,
  peerCertificateExpiry,
  peerOrigin,
  evidenceDigest,
  peerRequest,
  PeerRequestError,
  privateAddress,
  startPeerServer,
  type PeerCertificate,
} from "./adapters/paired-computers.ts";
import { discoverSshHosts, startSshTunnel, validateSshTarget } from "./adapters/ssh-connections.ts";
import { probeTailscaleStatus } from "./adapters/tailscale.ts";
import { readSource, SourceHttpError } from "./adapters/source-http.ts";
import { peerFailure, PeerSupervisor } from "./peer-supervisor.ts";
import type { CredentialOptions } from "./adapters/keychain.ts";
import {
  CredentialStorageUnavailable,
  credentialStorageIssue,
  discardSecret,
  protectSecret,
  StartupFailure,
  unprotectSecret,
} from "./runtime.ts";
import { isDamaged } from "./storage.ts";

// A saved paired PC is its connection record with the evidence it last sent. The polled application
// read leaves the evidence out, so the contract's record has the evidence's digest instead. That
// digest and how a failed connection stands are only sent, never saved.
const {
  snapshotDigest: _wireDigest,
  failure: _wireFailure,
  ...computerFields
} = ConnectedComputer.fields;
const StoredComputer = Schema.Struct({
  ...computerFields,
  snapshot: Schema.NullOr(MonitoringSnapshot),
});
const StoredApplication = Schema.Struct({
  preferences: ApplicationPreferences,
  providers: Schema.Array(ProviderConnection),
  // Second accounts sit apart, so a build from before them still starts and reads the first two.
  moreProviders: Schema.optional(Schema.Array(ProviderConnection)),
  computers: Schema.Array(StoredComputer),
  sharing: Sharing,
  secrets: Schema.Array(Schema.Struct({ key: Schema.String, encrypted: Schema.String })),
  clientHashes: Schema.Array(Schema.Struct({ id: Schema.String, hash: Schema.String })),
  cliProviders: Schema.optional(Schema.Array(Schema.Literals(["github", "gitlab"]))),
  // Set when a record that could not be read was set aside; removed once the owner has read that.
  connectionsLostAt: Schema.optional(Schema.String),
});
/**
 * What a restore keeps of a backup's application state. Whatever grants access is taken from this
 * PC's current state, never from the backup: the saved credentials, the paired clients with their
 * token hashes and permissions, and whether the paired listener is on. So a restore cannot bring
 * back a sign-in or a client removed since. With no readable current state there are none and the
 * listener is off.
 */
export function restoredApplication(backup: unknown, current: unknown): unknown {
  const saved = decodeStoredApplication(backup);
  let now: typeof saved | null = null;
  try {
    if (current !== null) now = decodeStoredApplication(current);
  } catch {
    // An unreadable current state grants nothing.
  }
  return {
    ...saved,
    secrets: now?.secrets ?? [],
    clientHashes: now?.clientHashes ?? [],
    sharing: now?.sharing ?? { ...saved.sharing, enabled: false, clients: [] },
  };
}
/**
 * A stored application state split for removal: each saved credential's reference, and the state
 * that keeps only the ones `kept` names (those that could not be removed, for another try).
 */
export function storedCredentials(saved: unknown) {
  const stored = decodeStoredApplication(saved);
  return {
    references: stored.secrets.map((secret) => secret.encrypted),
    without: (kept: ReadonlySet<string>) => ({
      ...stored,
      secrets: stored.secrets.filter((secret) => kept.has(secret.encrypted)),
    }),
  };
}
const decodeStoredApplication = (saved: unknown) => {
  try {
    return Schema.decodeUnknownSync(StoredApplication)(saved);
  } catch (cause) {
    throw new StartupFailure("The monitoring database contains an invalid application state.", {
      cause,
    });
  }
};
type Stored = typeof StoredApplication.Type;
/**
 * The saved connections, null when none were ever saved. A record that cannot be read, or that
 * breaks a limit, must not stop monitoring: the evidence beside it is intact, and a monitor that
 * does not start reports nothing. So it is set aside, untouched, and the caller starts as a new
 * install would, with `lost` saying so. A damaged database is not this case and still stops the start.
 */
function readStored(coordinator: MonitoringCoordinator): { stored: Stored | null; lost: boolean } {
  try {
    const saved = coordinator.readApplication();
    if (!saved) return { stored: null, lost: false };
    const stored = decodeStoredApplication(saved);
    const more = stored.moreProviders ?? [];
    if (
      stored.computers.length > 8 ||
      stored.sharing.clients.length > 16 ||
      stored.providers.length !== 2 ||
      new Set(stored.providers.map((p) => p.kind)).size !== 2 ||
      stored.providers.some((p) => p.slot) ||
      more.length > 2 ||
      more.some((p) => p.slot !== 2 || !p.account) ||
      new Set(more.map((p) => p.kind)).size !== more.length ||
      stored.secrets.length > 20
    )
      throw new StartupFailure("Invalid connection storage.");
    return { stored, lost: false };
  } catch (error) {
    if (!(error instanceof StartupFailure) || isDamaged(error.cause)) throw error;
    coordinator.setAsideApplication(new Date().toISOString());
    return { stored: null, lost: true };
  }
}
// The digest is computed when evidence arrives or is loaded and is never saved.
type Computer = Stored["computers"][number] & { snapshotDigest: string | null };
type State = Omit<{ -readonly [K in keyof Stored]: Stored[K] }, "computers"> & {
  computers: Computer[];
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
/** Names one account of a provider in secret keys and caches; the first account keeps the bare kind. */
const accountKey = (kind: ProviderKind, slot?: ProviderSlot) => (slot ? `${kind}:${slot}` : kind);
const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const now = () => new Date().toISOString();
const restartFailure =
  "The paired-PC host could not restart. Check its address, certificate, and network access.";
const unreadableCredential = "The saved credential could not be unlocked on this monitoring host.";
const outboundKey = "outbound:address";
// Fixed texts: the address is a credential, and what its server answers is not ours to repeat.
const outboundInvalid = "Enter an https address without a user name or password.";
const outboundRefused =
  "The notification address did not accept the message. Check it and try again.";
// What the owner reads when the saved HTTPS certificate cannot be served and sharing stays off, and
// what they are told once turning Network access on has created a new one.
const certificateProblems = {
  unreadable: {
    error:
      "The saved HTTPS certificate of this PC could not be read. Turn Network access off and on to create a new one; paired PCs must then pair again.",
    notice:
      "This PC created a new HTTPS certificate because the saved one could not be read. Paired PCs must pair again.",
  },
  expired: {
    error:
      "The HTTPS certificate of this PC has expired. Turn Network access off and on to create a new one; paired PCs must then pair again.",
    notice:
      "This PC created a new HTTPS certificate because the saved one had expired. Paired PCs must pair again.",
  },
} as const;
/** The saved HTTPS certificate cannot be served; only the owner turning Network access on replaces it. */
class CertificateNeedsRenewal extends InputError {}
// The end of both messages about two PCs with one identity. The id is made once, at first start.
const sharedIdentity =
  "share one identity, which happens when Versionstead's data folder is copied from one PC to another. Start one of the two with a fresh data folder, then pair again.";
/** A PC's name as its evidence gives it, or null when a pairing link could not have carried it. */
const peerLabel = (label: string) =>
  label && label.length <= 100 && !Array.from(label).some((c) => c.charCodeAt(0) < 32)
    ? label
    : null;

export class ApplicationService {
  readonly remoteUpdates = new RemoteUpdateBroker();
  private state: State;
  private readonly plainSecrets = new Map<string, Redacted.Redacted<string>>();
  private readonly repositoryLists = new Map<string, readonly Repository[]>();
  // Repositories found by name that the account's own list does not hold; a new listing keeps them.
  private readonly foundRepositories = new Map<string, readonly Repository[]>();
  private readonly peerSupervisor = new PeerSupervisor();
  private readonly peerGeneration = new Map<string, number>();
  private readonly cliRefreshInFlight = new Map<ProviderKind, Promise<string | null>>();
  private readonly writtenPeerDigests = new Map<string, string>();
  private readonly coordinator: MonitoringCoordinator;
  private readonly fetcher: typeof fetch;
  private readonly probeTailscale: () => Promise<TailscaleStatus | null>;
  private readonly readCliTokenFn: (kind: ProviderKind) => Promise<string>;
  private tools: ApplicationSnapshot["tools"] = {
    git: { available: false, version: null },
    github: { available: false, version: null },
    gitlab: { available: false, version: null },
    tailscale: { available: false, version: null },
  };
  private tailscaleStatus: TailscaleStatus | null = null;
  private cachedAddresses: { value: string[]; at: number } | null = null;
  private update: AppUpdate;
  private localOrigin: string | null = null;
  private peerServer: Awaited<ReturnType<typeof startPeerServer>> | null = null;
  // When the certificate `peerServer` serves ends (epoch ms), or null when it has no readable date.
  private certificateExpiry: number | null = null;
  private readonly tunnels = new Map<string, Promise<Awaited<ReturnType<typeof startSshTunnel>>>>();
  private invitation: { code: string; expires: number; attempts: number; mutual?: boolean } | null =
    null;
  private readonly shutdown = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;
  private polling: Promise<void> | null = null;
  private nextUpdate = 0;
  private readonly peer: typeof peerRequest;
  private readonly probeTools: typeof discoverTools;
  // What the last write contained, as save() compares it; see there.
  private saved: string | null = null;
  // The probe of the installed tools that runs when the service starts; reads wait for it.
  private readonly startup: Promise<unknown>;
  // Discoveries started, and the latest one whose result is applied; see discover().
  private discoveries = 0;
  private discovered = 0;
  private readonly credentials: CredentialOptions;
  // The last credential-storage check. Success holds for this process; a failure is checked again
  // after a minute or on an explicit refresh, so a keyring unlocked after start-up is picked up.
  private storage: { issue: string | null; at: number } | null = null;
  private storageCheck: Promise<string | null> | null = null;
  private sharingWork: Promise<unknown> = Promise.resolve();
  // When each saved credential last failed to be read, for a reason other than its store (which the
  // check above remembers). Polls, scans and the sharing retry leave it alone for a minute, as they
  // would otherwise run the keychain tool, a Linux probe or DPAPI for it every 30 seconds.
  private readonly unreadable = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  // shortcut: kept in memory, so a restart forgets it until that PC reads again (30 seconds), save it if a PC that stopped reading must be told apart after a restart.
  private readonly clientReads = new Map<string, string>();
  /**
   * Told what a paired PC did through the listener, and each pairing code refused: nothing in a
   * snapshot shows those. The event recorder writes them to the log; by client id, never by name.
   */
  audit: (event: LogEvent) => void = () => {};
  /** The last summary sent to the notification address, and how sending stands. */
  private outbound: {
    sent: { id: string; at: number } | null;
    lastSentAt: string | null;
    error: string | null;
  } = { sent: null, lastSentAt: null, error: null };
  private outboundSending: string | null = null;

  /** Subscribes to application settings, provider, peer, and release-check state changes. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Never let a subscriber failure disrupt application state updates.
      }
    }
  }

  private constructor(
    coordinator: MonitoringCoordinator,
    fetcher: typeof fetch,
    peer: typeof peerRequest,
    tools: typeof discoverTools,
    version: string,
    credentials: CredentialOptions,
    options: {
      probeTailscale?: () => Promise<TailscaleStatus | null>;
      readCliToken?: (kind: ProviderKind) => Promise<string>;
    } = {},
  ) {
    this.credentials = credentials;
    // DPAPI needs no probe, so Windows hosts behave as before.
    if ((credentials.platform ?? process.platform) === "win32")
      this.storage = { issue: null, at: Date.now() };
    this.coordinator = coordinator;
    this.fetcher = fetcher;
    this.peer = peer;
    this.probeTools = tools;
    this.probeTailscale =
      options.probeTailscale ??
      (tools === discoverTools ? () => probeTailscaleStatus() : async () => null);
    this.readCliTokenFn =
      options.readCliToken ??
      ((kind) =>
        // The CLI may renew an expiring token here, which rotates the one it stored. Stopping it in the
        // middle can sign the owner out, so it gets far longer than a routine check.
        runTool(
          kind === "github" ? "gh" : "glab",
          ["auth", "token", "--hostname", kind === "github" ? "github.com" : "gitlab.com"],
          undefined,
          undefined,
          false,
          120_000,
        ));
    const { stored: saved, lost } = readStored(coordinator);
    const stored: Stored = saved ?? {
      ...(lost ? { connectionsLostAt: new Date().toISOString() } : {}),
      preferences: {
        gitEnabled: true,
        automaticRepositoryScans: true,
        automaticAppUpdateChecks: false,
      },
      providers: ["github", "gitlab"].map((kind) => ({
        kind: kind as ProviderKind,
        enabled: false,
        account: null,
        checkedAt: null,
        error: null,
      })),
      computers: [],
      sharing: {
        enabled: false,
        address: "",
        port: 4389,
        fingerprint: null,
        error: null,
        clients: [],
      },
      secrets: [],
      clientHashes: [],
    };
    this.state = {
      ...stored,
      computers: stored.computers.map((computer) => {
        const external = coordinator.readPeerSnapshot(computer.id);
        // Prefer a non-null inline snapshot over peer_snapshots: this version always writes null inline,
        // so a non-null inline copy means a first-time migration or newer evidence written after a downgrade.
        const snapshot = computer.snapshot ?? external?.snapshot ?? null;
        const snapshotDigest =
          computer.snapshot !== null
            ? evidenceDigest(computer.snapshot)
            : (external?.digest ?? null);
        if (computer.snapshot === null && external) {
          this.writtenPeerDigests.set(computer.id, external.digest);
        }
        return {
          ...computer,
          snapshot,
          snapshotDigest,
        };
      }),
    };
    this.update = {
      status: "idle",
      currentVersion: version,
      latestVersion: null,
      releaseUrl: null,
      notes: null,
      checkedAt: null,
      error: null,
    };
    this.state.computers = this.state.computers.map((computer) => ({
      ...computer,
      error:
        "Connection has not been checked since monitoring started. Last received evidence is retained.",
    }));
    coordinator.configureProjectInspection(
      (p, signal, ownerScopes, yamlCache) => this.inspect(p, signal, ownerScopes, yamlCache),
      (p) =>
        !p.repository ||
        (this.state.preferences.automaticRepositoryScans &&
          this.provider(p.repository.provider, p.repository.slot).enabled),
    );
    this.save();
    this.timer = setInterval(() => {
      this.polling ??= this.poll().finally(() => {
        this.polling = null;
      });
    }, 30000);
    this.timer.unref();
    // The tools are probed now, and afterwards only when the owner asks (or changes the Git preference
    // that decides what is reported of Git), never because the interface polls. A failed probe reads
    // as unavailable; no rejection may escape this promise, which nothing observes until a read.
    this.startup = this.discover().catch(() => {});
  }

  static async create(
    coordinator: MonitoringCoordinator,
    fetcher: typeof fetch = fetch,
    peer: typeof peerRequest = peerRequest,
    tools: typeof discoverTools = discoverTools,
    credentials: CredentialOptions = {},
    options: {
      probeTailscale?: () => Promise<TailscaleStatus | null>;
      readCliToken?: (kind: ProviderKind) => Promise<string>;
    } = {},
  ) {
    const metadata = object(
      JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")),
    );
    if (typeof metadata.version !== "string" || !semver.valid(metadata.version))
      throw new Error("Invalid application version.");
    const app = new ApplicationService(
      coordinator,
      fetcher,
      peer,
      tools,
      metadata.version,
      credentials,
      options,
    );
    if (app.state.sharing.enabled)
      await app.serializeSharing(async () => {
        try {
          await app.enableSharing(app.state.sharing.address, app.state.sharing.port);
        } catch (error) {
          app.state.sharing = {
            ...app.state.sharing,
            error: app.sharingFailure(error, restartFailure),
          };
          app.save();
        }
      });
    return app;
  }
  // The single write path. Received evidence is stored in per-peer SQLite rows (`peer_snapshots`)
  // and committed atomically alongside `application_state` (with inline `snapshot: null`) inside one
  // SQLite transaction so a write failure can never lose retained evidence.
  private save() {
    const durable = JSON.stringify({
      ...this.state,
      computers: this.state.computers.map(
        ({ snapshot: _evidence, checkedAt: _at, ...rest }) => rest,
      ),
    });
    if (durable === this.saved) return;
    const activeIds: string[] = [];
    const peerWrites: { id: string; digest: string; snapshot: MonitoringSnapshot }[] = [];
    for (const computer of this.state.computers) {
      activeIds.push(computer.id);
      if (
        computer.snapshot &&
        computer.snapshotDigest &&
        this.writtenPeerDigests.get(computer.id) !== computer.snapshotDigest
      ) {
        peerWrites.push({
          id: computer.id,
          digest: computer.snapshotDigest,
          snapshot: computer.snapshot,
        });
      }
    }
    this.coordinator.writeApplication(
      {
        ...this.state,
        computers: this.state.computers.map(
          ({ snapshotDigest: _digest, snapshot: _evidence, ...stored }) => ({
            ...stored,
            snapshot: null,
          }),
        ),
      },
      { write: peerWrites, activeIds },
    );
    for (const item of peerWrites) {
      this.writtenPeerDigests.set(item.id, item.digest);
    }
    for (const id of [...this.writtenPeerDigests.keys()]) {
      if (!activeIds.includes(id)) this.writtenPeerDigests.delete(id);
    }
    this.saved = durable;
    this.emitChange();
  }
  /** Every account: the first of each provider, then the second ones that are connected. */
  private get accounts() {
    return [...this.state.providers, ...(this.state.moreProviders ?? [])];
  }
  private provider(kind: ProviderKind, slot?: ProviderSlot) {
    return (
      this.accounts.find((p) => p.kind === kind && p.slot === slot) ?? {
        kind,
        slot: 2 as const,
        enabled: false,
        account: null,
        checkedAt: null,
        error: null,
      }
    );
  }
  private updateProvider(
    kind: ProviderKind,
    patch: Partial<ApplicationSnapshot["providers"][number]>,
    slot?: ProviderSlot,
  ) {
    if (!slot) {
      this.state.providers = this.state.providers.map((p) =>
        p.kind === kind ? { ...p, ...patch } : p,
      );
      return;
    }
    // A second account has a row only while it is connected.
    const more = this.state.moreProviders ?? [];
    const next = { ...this.provider(kind, slot), ...patch };
    this.state.moreProviders = !next.account
      ? more.filter((p) => p.kind !== kind)
      : more.some((p) => p.kind === kind)
        ? more.map((p) => (p.kind === kind ? next : p))
        : [...more, next];
  }
  /** Null when protected credentials can be stored here; otherwise what is missing and how to get it. */
  async checkCredentialStorage(force = false): Promise<string | null> {
    const known = this.storage;
    if (known && (known.issue === null || (!force && Date.now() - known.at < 60_000)))
      return known.issue;
    return this.probeCredentialStorage();
  }
  // One probe at a time; its answer is the latest check.
  private probeCredentialStorage() {
    this.storageCheck ??= credentialStorageIssue(this.credentials)
      .catch(() => "Protected credential storage could not be checked on this monitoring host.")
      .then((issue) => {
        this.storage = { issue, at: Date.now() };
        return issue;
      })
      .finally(() => {
        this.storageCheck = null;
      });
    return this.storageCheck;
  }
  private async requireCredentialStorage() {
    const issue = await this.checkCredentialStorage();
    if (issue) throw new CredentialStorageUnavailable(issue);
  }
  /**
   * Proves the store works now, before a step that cannot be taken back (pairing uses up the other
   * PC's one-time invitation): DPAPI protects a throwaway value, and a keychain is probed afresh
   * instead of trusting the last check, which a keyring locked since then would still pass.
   */
  private async verifyCredentialStorage() {
    if ((this.credentials.platform ?? process.platform) === "win32") {
      await protectSecret("pairing-storage-check", this.credentials);
      return;
    }
    const issue = await this.probeCredentialStorage();
    if (issue) throw new CredentialStorageUnavailable(issue);
  }
  // The held success above is not checked again, so a store that the credential layer finds missing
  // or locked later (a keyring locked at logout) is recorded here as the latest check.
  private storageFailed(error: unknown) {
    if (error instanceof CredentialStorageUnavailable)
      this.storage = { issue: error.message, at: Date.now() };
    return error;
  }
  private sharingFailure(error: unknown, fallback: string) {
    return error instanceof CredentialStorageUnavailable || error instanceof CertificateNeedsRenewal
      ? error.message
      : fallback;
  }
  /** Sharing changes and listener retries run one at a time, so a retry never undoes a switch-off. */
  private serializeSharing<T>(work: () => Promise<T>): Promise<T> {
    const next = this.sharingWork.then(work, work);
    this.sharingWork = next.catch(() => {});
    return next;
  }
  private async secret(key: string) {
    const cached = this.plainSecrets.get(key);
    if (cached !== undefined) return Redacted.isRedacted(cached) ? Redacted.value(cached) : cached;
    const entry = this.state.secrets.find((s) => s.key === key);
    if (!entry) throw new InputError("Reconnect this source to restore its protected credentials.");
    await this.requireCredentialStorage();
    const failed = this.unreadable.get(key);
    if (failed !== undefined && Date.now() - failed < 60_000)
      throw new InputError(unreadableCredential);
    try {
      const value = await unprotectSecret(entry.encrypted, this.credentials);
      this.unreadable.delete(key);
      this.plainSecrets.set(key, Redacted.make(value));
      return value;
    } catch (error) {
      if (error instanceof CredentialStorageUnavailable) throw this.storageFailed(error);
      this.unreadable.set(key, Date.now());
      throw new InputError(unreadableCredential);
    }
  }
  private async storeSecret(
    key: string,
    value: string,
    stillValid?: () => boolean,
  ): Promise<boolean> {
    await this.requireCredentialStorage();
    const encrypted = await protectSecret(value, {
      ...this.credentials,
      namespace: this.coordinator.device.id,
    }).catch((error: unknown) => {
      throw this.storageFailed(error);
    });
    if (stillValid && !stillValid()) {
      await discardSecret(encrypted, this.credentials).catch(() => {});
      return false;
    }
    const previous = this.state.secrets.find((s) => s.key === key)?.encrypted;
    this.state.secrets = [...this.state.secrets.filter((s) => s.key !== key), { key, encrypted }];
    this.plainSecrets.set(key, Redacted.make(value));
    // Saved first: a crash in between leaves an unused keychain item, never a record without one.
    this.save();
    if (previous)
      await discardSecret(previous, this.credentials).catch((error: unknown) =>
        this.storageFailed(error),
      );
    return true;
  }
  private async forgetSecret(key: string) {
    const entry = this.state.secrets.find((s) => s.key === key);
    this.state.secrets = this.state.secrets.filter((s) => s.key !== key);
    this.plainSecrets.delete(key);
    // ponytail: an item that cannot be deleted now (a locked keychain) stays behind and the docs say to
    // revoke the token at the provider; retry the deletion if leftover items ever matter.
    if (entry)
      await discardSecret(entry.encrypted, this.credentials).catch((error: unknown) =>
        this.storageFailed(error),
      );
  }
  private currentNetworkAddresses(fresh = false): string[] {
    const cached = this.cachedAddresses;
    if (!fresh && cached && Date.now() - cached.at < 10_000) return cached.value;
    const value = networkAddresses();
    this.cachedAddresses = { value, at: Date.now() };
    return value;
  }
  private isCliProvider(kind: ProviderKind): boolean {
    return this.state.cliProviders?.includes(kind) === true;
  }
  private setCliProvider(kind: ProviderKind, enabled: boolean) {
    const existing = this.state.cliProviders ?? [];
    this.state.cliProviders = enabled
      ? [...new Set([...existing, kind])]
      : existing.filter((k) => k !== kind);
  }
  private readCliToken(kind: ProviderKind): Promise<string> {
    return this.readCliTokenFn(kind);
  }
  /** Coalesced CLI token refresh on 401: verifies the refreshed token still belongs to the same
   * account and that the provider was neither disconnected nor manually reconnected while refreshing. */
  private async refreshCliToken(
    kind: ProviderKind,
    failedToken: string,
    expectedAccount: string | null,
    expectedEncrypted: string | undefined,
  ): Promise<string | null> {
    const existing = this.cliRefreshInFlight.get(kind);
    if (existing) return existing;
    const task = (async () => {
      if (!expectedAccount || !expectedEncrypted) return null;
      let refreshed: string;
      try {
        refreshed = await this.readCliToken(kind);
      } catch {
        return null;
      }
      if (
        !refreshed ||
        refreshed === failedToken ||
        refreshed.length > 4096 ||
        /[^\x21-\x7e]/.test(refreshed)
      ) {
        return null;
      }
      // Verify the refreshed CLI token still belongs to the exact connected account.
      let verifiedAccount: string;
      try {
        verifiedAccount = await providerAccount(
          kind,
          refreshed,
          this.fetcher,
          this.shutdown.signal,
        );
      } catch {
        return null;
      }
      if (verifiedAccount !== expectedAccount) return null;
      const key = `provider:${kind}`;
      // Never undo a disconnect or overwrite a manual token saved while the CLI refresh or keyring store ran.
      const isStillValid = () =>
        !this.shutdown.signal.aborted &&
        this.isCliProvider(kind) &&
        this.provider(kind).account === expectedAccount &&
        this.state.secrets.find((s) => s.key === key)?.encrypted === expectedEncrypted;
      if (!isStillValid()) return null;
      const stored = await this.storeSecret(key, refreshed, isStillValid);
      return stored ? refreshed : null;
    })().finally(() => {
      if (this.cliRefreshInFlight.get(kind) === task) {
        this.cliRefreshInFlight.delete(kind);
      }
    });
    this.cliRefreshInFlight.set(kind, task);
    return task;
  }
  /** Runs a provider API call with the saved token; on 401 for a CLI-connected provider
   * (such as glab's 2-hour OAuth2 tokens or gh's expiring ones), refreshes from the CLI once and retries. */
  private async withProviderToken<T>(
    kind: ProviderKind,
    work: (token: string) => Promise<T>,
    slot?: ProviderSlot,
  ): Promise<T> {
    const key = `provider:${accountKey(kind, slot)}`;
    const expectedAccount = this.provider(kind, slot).account;
    const expectedEncrypted = this.state.secrets.find((s) => s.key === key)?.encrypted;
    const token = await this.secret(key);
    try {
      return await work(token);
    } catch (error) {
      if (
        error instanceof SourceHttpError &&
        error.httpStatus === 401 &&
        // The CLI's sign-in is the first account's; a second account is always a token.
        !slot &&
        this.isCliProvider(kind)
      ) {
        const currentEncrypted = this.state.secrets.find((s) => s.key === key)?.encrypted;
        if (
          expectedAccount &&
          expectedEncrypted &&
          currentEncrypted &&
          currentEncrypted !== expectedEncrypted &&
          this.provider(kind).account === expectedAccount
        ) {
          // Another concurrent request already finished refreshing this CLI provider's token.
          const current = await this.secret(key);
          if (current !== token) return work(current);
        }
        const refreshed = await this.refreshCliToken(
          kind,
          token,
          expectedAccount,
          expectedEncrypted,
        );
        if (refreshed) return work(refreshed);
      }
      throw error;
    }
  }
  snapshot(): ApplicationSnapshot {
    return structuredClone({
      localOrigin: this.localOrigin,
      preferences: this.state.preferences,
      providers: this.accounts,
      tools: this.tools,
      networkAddresses: this.currentNetworkAddresses(),
      tailscale: this.tailscaleStatus,
      credentialStorageAvailable: this.storage?.issue === null,
      credentialStorageIssue: this.storage
        ? this.storage.issue
        : "Checking protected credential storage on this monitoring host.",
      sharing: {
        ...this.state.sharing,
        clients: this.state.sharing.clients.map((client) => {
          const lastReadAt = this.clientReads.get(client.id);
          return lastReadAt ? { ...client, lastReadAt } : client;
        }),
        certificateExpiresAt:
          this.peerServer && this.certificateExpiry !== null
            ? new Date(this.certificateExpiry).toISOString()
            : null,
        error:
          this.state.sharing.enabled && !this.peerServer
            ? (this.state.sharing.error ?? "The sharing listener is unavailable.")
            : this.state.sharing.error,
      },
      // The evidence is read per PC, through computerSnapshot(), not with every poll of this record.
      computers: this.state.computers.map(({ snapshot: _evidence, ...computer }) => {
        const { phase, kind, nextAttemptAt } = this.peerSupervisor.read(computer.id);
        if (!computer.error || (phase !== "backoff" && phase !== "blocked")) return computer;
        return {
          ...computer,
          failure: {
            steps: kind ? peerFailure(kind, computer).steps : [],
            retryAt: phase === "blocked" ? null : new Date(nextAttemptAt).toISOString(),
          },
        };
      }),
      update: this.release,
      connectionsLostAt: this.state.connectionsLostAt ?? null,
      outbound: {
        configured: this.state.secrets.some((secret) => secret.key === outboundKey),
        lastSentAt: this.outbound.lastSentAt,
        error: this.outbound.error,
      },
    });
  }
  /** The owner has read that the saved connections were lost; the record set aside stays. */
  acknowledgeLostConnections() {
    const { connectionsLostAt: _read, ...state } = this.state;
    this.state = state;
    this.save();
    return this.snapshot();
  }
  /** One paired PC's received evidence, or null when that PC is not connected. */
  computerSnapshot(id: string): ComputerSnapshot | null {
    const computer = this.state.computers.find((candidate) => candidate.id === id);
    return computer
      ? {
          snapshotDigest: computer.snapshotDigest,
          checkedAt: computer.checkedAt,
          error: computer.error,
          snapshot: computer.snapshot,
        }
      : null;
  }
  setLocalOrigin(origin: string) {
    this.localOrigin = origin;
  }
  async discover(refreshAuthentication = false) {
    if (refreshAuthentication) await this.checkCredentialStorage(true);
    this.cachedAddresses = null;
    // Overlapping discoveries (startup, Refresh, a Git switch) finish in any order; a result never
    // replaces one from a discovery that started later.
    const discovery = ++this.discoveries;
    const tools = await this.probeTools(this.state.preferences.gitEnabled);
    const tailscale = tools.tailscale.available
      ? await this.probeTailscale().catch(() => null)
      : null;
    if (discovery > this.discovered) {
      this.tools = tools;
      this.tailscaleStatus = tailscale;
      this.discovered = discovery;
      this.emitChange();
    }
    if (refreshAuthentication) {
      await Promise.all(
        this.accounts.map(async (provider) => {
          if (!provider.account) return;
          const key = `provider:${accountKey(provider.kind, provider.slot)}`;
          const credential = this.state.secrets.find((entry) => entry.key === key)?.encrypted;
          let account = provider.account;
          let error: string | null = null;
          try {
            account = await this.withProviderToken(
              provider.kind,
              (token) => providerAccount(provider.kind, token, this.fetcher, this.shutdown.signal),
              provider.slot,
            );
          } catch (cause) {
            error =
              cause instanceof CredentialStorageUnavailable
                ? cause.message
                : "Provider authentication could not be verified. Check the connection, token permissions, and provider availability, or reconnect.";
          }
          if (
            this.shutdown.signal.aborted ||
            this.provider(provider.kind, provider.slot).account !== provider.account ||
            (!(!provider.slot && this.isCliProvider(provider.kind)) &&
              this.state.secrets.find((entry) => entry.key === key)?.encrypted !== credential)
          )
            return;
          this.updateProvider(provider.kind, { account, checkedAt: now(), error }, provider.slot);
        }),
      );
      this.save();
    }
    return this.snapshot();
  }
  async readSnapshot() {
    // The first read waits for the check; later reads refresh a failing one in the background.
    if (!this.storage) await this.checkCredentialStorage();
    else void this.checkCredentialStorage();
    await this.startup;
    return this.snapshot();
  }
  /** One plain POST, as ntfy takes it. The address is never followed elsewhere, logged, or echoed. */
  private async postOutbound(address: string, title: string, body: string, urgent: boolean) {
    const response = await this.fetcher(address, {
      method: "POST",
      headers: { Title: "Versionstead", Priority: urgent ? "high" : "default" },
      body: `${title}\n${body}`,
      redirect: "error",
      signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10_000)]),
    }).catch(() => null);
    if (!response?.ok) throw new InputError(outboundRefused);
  }
  /** Sets the address after one test message arrives there, or removes it with null. */
  async changeOutbound(address: string | null) {
    if (address === null) await this.forgetSecret(outboundKey);
    else {
      let url: URL | null = null;
      try {
        url = new URL(address);
      } catch {
        // Refused below.
      }
      if (address.length > 2048 || url?.protocol !== "https:" || url.username || url.password)
        throw new InputError(outboundInvalid);
      // Before the test message, so nothing is sent to an address that could not be kept.
      await this.requireCredentialStorage();
      await this.postOutbound(
        address,
        "Versionstead will send notifications here.",
        "New advisories and updates arrive as one summary, outside quiet hours.",
        false,
      );
      await this.storeSecret(outboundKey, address);
    }
    this.outbound = { sent: null, lastSentAt: null, error: null };
    this.save();
    this.emitChange();
    return this.snapshot();
  }
  /**
   * Sends the summary now on offer to the notification address, once. When nothing else showed it
   * within a minute (no desktop app is running), this message was its delivery, so later findings
   * can notify. Reads the summary before its first wait: a caller may acknowledge it right after.
   */
  async deliverOutbound(at = Date.now()) {
    if (!this.state.secrets.some((secret) => secret.key === outboundKey)) return;
    const summary = this.coordinator.progressSnapshot().notificationSummary;
    // Quiet hours and the daily digest hold this channel as they hold the native notification.
    if (!summary || summary.quiet) return;
    if (this.outbound.sent?.id === summary.id) {
      if (at - this.outbound.sent.at >= 60_000)
        this.coordinator.acknowledgeNotificationSummary(summary.id);
      return;
    }
    // The poll and a desktop receipt can both arrive while one message is on its way.
    if (this.outboundSending === summary.id) return;
    this.outboundSending = summary.id;
    try {
      await this.postOutbound(
        await this.secret(outboundKey),
        summary.title,
        summary.body.replace(/ Click to review\.$/, ""),
        summary.newAdvisoryCount > 0,
      );
      this.outbound = {
        sent: { id: summary.id, at },
        lastSentAt: new Date(at).toISOString(),
        error: null,
      };
    } catch (error) {
      this.outbound.error = error instanceof InputError ? error.message : outboundRefused;
    } finally {
      this.outboundSending = null;
    }
    this.emitChange();
  }
  async changePreferences(patch: typeof ChangeApplicationPreferences.Type) {
    const { gitEnabled } = this.state.preferences;
    const skip = patch.skippedAppVersion;
    if (typeof skip === "string" && semver.valid(skip) !== skip)
      throw new InputError("Name the release to skip by its version, such as 1.2.3.");
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    this.state.preferences = Schema.decodeUnknownSync(ApplicationPreferences)({
      ...this.state.preferences,
      ...defined,
    });
    this.save();
    // Whether Git may run decides what is reported of it, and polling no longer refreshes that.
    return this.state.preferences.gitEnabled === gitEnabled ? this.snapshot() : this.discover();
  }
  /** Connects an account of a provider: the first, or with `slot` 2 a second one, which is always a token. */
  async connectProvider(kind: ProviderKind, token?: string, useCli = false, slot?: ProviderSlot) {
    if (useCli && slot)
      throw new InputError(
        "A second account is connected with a token; the signed-in CLI is used for the first.",
      );
    // The background host runs as the owner too, so it reads the same CLI sign-in as the app session.
    if (useCli) token = await this.readCliToken(kind);
    if (!token || token.length > 4096 || /[^\x21-\x7e]/.test(token))
      throw new InputError("Enter a valid read-only provider token.");
    const account = await providerAccount(kind, token, this.fetcher);
    // One account in both rows would be scanned twice and paused in two places.
    if (this.provider(kind, slot ? undefined : 2).account === account)
      throw new InputError("That account is already connected. Enter a token of another account.");
    const key = accountKey(kind, slot);
    await this.storeSecret(`provider:${key}`, token);
    if (!slot) this.setCliProvider(kind, useCli);
    this.updateProvider(kind, { account, enabled: true, checkedAt: now(), error: null }, slot);
    this.repositoryLists.delete(key);
    this.save();
    return this.snapshot();
  }
  async changeProvider(
    kind: ProviderKind,
    enabled: boolean,
    disconnect = false,
    slot?: ProviderSlot,
  ) {
    const provider = this.provider(kind, slot);
    if (disconnect) {
      const key = accountKey(kind, slot);
      if (!slot) this.setCliProvider(kind, false);
      const forgetting = this.forgetSecret(`provider:${key}`);
      this.repositoryLists.delete(key);
      this.foundRepositories.delete(key);
      this.updateProvider(kind, { account: null, enabled: false, error: null }, slot);
      this.save();
      await forgetting;
    } else {
      if (enabled && !provider.account)
        throw new InputError("Connect the provider before enabling repository scans.");
      this.updateProvider(kind, { enabled }, slot);
      this.save();
    }
    return this.snapshot();
  }
  async repositories(kind: ProviderKind, slot?: ProviderSlot) {
    if (!this.provider(kind, slot).enabled)
      throw new InputError("Connect and enable this provider first.");
    try {
      const repositories = await this.withProviderToken(
        kind,
        (token) => listRepositories(kind, token, this.fetcher, this.shutdown.signal),
        slot,
      );
      this.repositoryLists.set(accountKey(kind, slot), repositories);
      this.updateProvider(kind, { checkedAt: now(), error: null }, slot);
      this.save();
      return repositories;
    } catch (cause) {
      this.updateProvider(
        kind,
        {
          error:
            // The adapter's own errors (too slow, too many, a malformed answer) are fixed sentences
            // that say what went wrong; a refused or failed request keeps the general advice.
            cause instanceof CredentialStorageUnavailable ||
            (cause instanceof InputError && !(cause instanceof SourceHttpError))
              ? cause.message
              : "Repository discovery failed. Check read permissions, authentication, and the provider rate limit.",
        },
        slot,
      );
      this.save();
      throw new InputError(this.provider(kind, slot).error!);
    }
  }
  /**
   * Looks up one repository by owner/name, for a public repository the account is not a member of.
   * Null when the provider shows none; what it finds can then be selected like a listed one.
   */
  async findRepository(kind: ProviderKind, name: string, slot?: ProviderSlot) {
    if (!this.provider(kind, slot).enabled)
      throw new InputError("Connect and enable this provider first.");
    const key = accountKey(kind, slot);
    let found;
    try {
      found = await this.withProviderToken(
        kind,
        (token) => findRepository(kind, token, name.trim(), this.fetcher, this.shutdown.signal),
        slot,
      );
    } catch (cause) {
      if (cause instanceof InputError) throw cause;
      throw new InputError(
        "The repository could not be looked up. Check authentication and the provider rate limit.",
      );
    }
    if (found) {
      const others = (this.foundRepositories.get(key) ?? []).filter((r) => r.id !== found.id);
      this.foundRepositories.set(key, [...others, found].slice(-50));
    }
    return found;
  }
  async selectRepository(
    kind: ProviderKind,
    repositoryId: string,
    ref: string | undefined,
    mode: "maintained" | "watch",
    folder?: string,
    slot?: ProviderSlot,
  ) {
    const key = accountKey(kind, slot);
    const repos = this.repositoryLists.get(key) ?? (await this.repositories(kind, slot));
    const repo =
      repos.find((r) => r.id === repositoryId) ??
      this.foundRepositories.get(key)?.find((r) => r.id === repositoryId);
    if (!repo || !this.provider(kind, slot).enabled)
      throw new InputError("Choose a repository from this connected provider.");
    const branch = ref?.trim() || repo.defaultBranch;
    if (branch.length > 200 || Array.from(branch).some((char) => char.charCodeAt(0) < 32))
      throw new InputError("Invalid branch or ref.");
    const directory = repositoryDirectory(folder);
    return this.coordinator.addRepository(
      {
        provider: kind,
        ...(slot ? { slot } : {}),
        repositoryId: repo.id,
        name: repo.name,
        ref: branch,
        commit: null,
        url: repo.url,
        ...(directory ? { directory } : {}),
      },
      mode,
      this.state.preferences.automaticRepositoryScans,
    );
  }
  private async inspect(
    project: Project,
    signal?: AbortSignal,
    ownerScopes?: readonly string[],
    yamlCache?: YamlParseCache,
  ) {
    if (project.repository) {
      const provider = this.provider(project.repository.provider, project.repository.slot);
      if (!provider.enabled || !provider.account)
        throw new InputError(
          "This repository provider is disconnected or paused; previous evidence is retained.",
        );
      return this.withProviderToken(
        provider.kind,
        (token) => inspectRepository(project, token, this.fetcher, signal, ownerScopes, yamlCache),
        project.repository.slot,
      );
    }
    const result = await inspectProject(project.path, signal, ownerScopes, yamlCache);
    // A failed inspection keeps the last recorded context, and says so; only turning Git context off
    // clears it.
    if (this.state.preferences.gitEnabled) {
      const git = await inspectGit(project.path, signal);
      if (!git && project.git)
        result.coverage.push(
          "Git context could not be refreshed; the last recorded context is shown.",
        );
      result.git = git ?? project.git;
    }
    return result;
  }
  /** The release check, marked when what it offers is the release the owner skipped. */
  private get release(): AppUpdate {
    return {
      ...this.update,
      skipped:
        this.update.status === "available" &&
        this.update.latestVersion === this.state.preferences.skippedAppVersion,
    };
  }
  /** The newer release to tell the owner about, or null: none known, or it is the one they skipped. */
  offeredRelease(): string | null {
    const { status, latestVersion, skipped } = this.release;
    return status === "available" && !skipped ? latestVersion : null;
  }
  async checkUpdate() {
    if (this.update.status === "checking") return this.snapshot();
    this.update = { ...this.update, status: "checking", error: null };
    try {
      const text = await readSource(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, {
        fetcher: this.fetcher,
        missing: true,
        headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" },
        signal: this.shutdown.signal,
        limit: 1024 * 1024,
      });
      if (text === null)
        this.update = {
          ...this.update,
          status: "unpublished",
          checkedAt: now(),
          latestVersion: null,
          releaseUrl: null,
          notes: null,
        };
      else {
        const release = object(JSON.parse(text));
        const version =
          typeof release.tag_name === "string"
            ? semver.valid(release.tag_name.replace(/^v/, ""))
            : null;
        if (
          !version ||
          semver.prerelease(version) ||
          release.draft === true ||
          release.prerelease === true ||
          typeof release.html_url !== "string" ||
          !release.html_url.startsWith(`${REPOSITORY_URL}/releases/tag/`)
        )
          throw new Error();
        this.update = {
          ...this.update,
          status: semver.gt(version, this.update.currentVersion) ? "available" : "current",
          latestVersion: version,
          releaseUrl: release.html_url,
          notes: typeof release.body === "string" ? release.body.slice(0, 20000) : null,
          checkedAt: now(),
        };
      }
    } catch {
      this.update = {
        ...this.update,
        status: "failed",
        checkedAt: now(),
        error:
          "Release information could not be verified. Check the network or GitHub rate limit and retry.",
      };
    }
    // An answer holds for a day. A check that failed (offline, a rate limit) is tried again in an
    // hour, or a PC that was asleep at the wrong minute would show yesterday's release until tomorrow.
    this.nextUpdate = Date.now() + (this.update.status === "failed" ? 3_600_000 : 86_400_000);
    this.emitChange();
    return this.snapshot();
  }
  async changeSharing(enabled: boolean, address?: string, port?: number) {
    return this.serializeSharing(async () => {
      if (this.peerServer) {
        await this.peerServer.close();
        this.peerServer = null;
      }
      this.invitation = null;
      if (!enabled) {
        this.state.sharing = { ...this.state.sharing, enabled: false, error: null, notice: null };
        this.save();
        await this.forgetUnusedCertificate();
        return this.snapshot();
      }
      try {
        // The owner's own switch: the one place a saved certificate that cannot be used is replaced.
        await this.enableSharing(
          address ?? this.state.sharing.address,
          port ?? this.state.sharing.port,
          true,
        );
      } catch (error) {
        this.state.sharing = {
          ...this.state.sharing,
          enabled: false,
          error: this.sharingFailure(
            error,
            "Could not start HTTPS sharing. Choose an address assigned to this PC and an unused port.",
          ),
        };
        this.save();
        throw new InputError(this.state.sharing.error!);
      }
      return this.snapshot();
    });
  }
  /**
   * With Network access off and no paired PC left, nothing holds this PC's certificate pin, so its
   * key leaves the keychain. While a PC is paired it stays, or that PC would have to pair again.
   */
  private async forgetUnusedCertificate() {
    if (this.state.sharing.enabled || this.state.sharing.clients.length) return;
    const forgetting = this.forgetSecret("certificate");
    this.state.sharing = { ...this.state.sharing, fingerprint: null };
    this.save();
    await forgetting;
  }
  private async enableSharing(address: string, port: number, renew = false) {
    // Validate against all non-internal private host addresses so Hyper-V external switches or Linux
    // bridges remain usable even when omitted from UI suggestions.
    if (
      !privateAddress(address) ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      (!allPrivateNetworkAddresses().includes(address) && !address.startsWith("127."))
    )
      throw new InputError(
        "Choose this PC's LAN or Tailscale address and a port between 1024 and 65535.",
      );
    const { certificate, notice } = await this.sharingCertificate(address, renew);
    // Before the listener starts: a failure to start after a new certificate still unpairs the other PCs.
    if (notice) this.state.sharing = { ...this.state.sharing, notice };
    this.peerServer = await startPeerServer({
      address,
      port,
      certificate,
      snapshot: () => this.coordinator.snapshot(),
      evidenceKey: () => this.coordinator.evidenceKey(),
      pair: (code, label, deviceId, back) => this.acceptPairing(code, label, deviceId, back),
      authenticate: (token) => this.authenticateClient(token),
      scan: (id, projectId) => {
        // Named on the attempts it starts, so the owner's history does not read "By you".
        const by = this.state.sharing.clients.find((c) => c.id === id)?.label;
        const asked = (target: "all" | "project") =>
          this.audit({
            level: "info",
            event: "client.scan_requested",
            fields: { client: id, target },
          });
        if (projectId === undefined) {
          this.coordinator.requestScan({ target: "all" }, by);
          return asked("all");
        }
        try {
          this.coordinator.requestScan({ target: "projects", projectId }, by);
          asked("project");
        } catch (error) {
          // The reader's list is as old as the evidence it last read.
          if (error instanceof InputError)
            throw new RemoteUpdateRefused(
              409,
              `That project is no longer monitored on ${this.coordinator.device.label}. Refresh to see its current projects.`,
            );
          throw error;
        }
      },
      revoke: (id) => this.revokeClient(id),
      // The client record is read on every request, so switching the permission off applies at once.
      updates: {
        checkAllowed: (id) => void this.updatingClient(id),
        start: (id, items) =>
          this.remoteUpdates.start(this.updatingClient(id), this.coordinator.device.label, items),
        startApp: async (id) => {
          const client = this.updatingClient(id);
          const { label } = this.coordinator.device;
          const skipped = this.state.preferences.skippedAppVersion;
          // The desktop app installs whatever its feed offers, so the release is looked up first.
          // shortcut: a release check that fails lets the request through, refuse it if a skipped release is ever installed this way.
          if (skipped && this.update.status !== "available") await this.checkUpdate();
          if (this.release.skipped)
            throw new RemoteUpdateRefused(
              409,
              `Versionstead ${skipped} is skipped on ${label}. Update it there.`,
            );
          return this.remoteUpdates.startApp(client, label);
        },
        read: (id) => ({
          allowed: this.state.sharing.clients.find((c) => c.id === id)?.canUpdate === true,
          ...this.remoteUpdates.read(id, this.coordinator.device.label),
          app: { version: this.update.currentVersion, update: this.remoteUpdates.appUpdate },
        }),
        stop: (id) => this.remoteUpdates.stop(id),
      },
      rule: (id, request) => {
        const client = this.state.sharing.clients.find((c) => c.id === id);
        if (client?.canTriage !== true)
          throw new RemoteUpdateRefused(
            403,
            `${this.coordinator.device.label} has not allowed snoozing or ignoring its findings from this PC. Allow it there in Settings › Connections.`,
          );
        try {
          this.coordinator.addFindingRule(request, client.label);
          this.audit({
            level: "info",
            event: "client.rule_added",
            fields: { client: id, mode: request.mode },
          });
        } catch (error) {
          // The coordinator's own refusals (a finding that is gone, a missing reason) are for the owner.
          if (error instanceof InputError) throw new RemoteUpdateRefused(409, error.message);
          throw error;
        }
      },
    });
    this.certificateExpiry = peerCertificateExpiry(certificate);
    this.state.sharing = {
      ...this.state.sharing,
      enabled: true,
      address,
      port: this.peerServer.port,
      fingerprint: certificate.fingerprint,
      error: null,
      notice,
    };
    this.save();
  }
  /** The paired client allowed to start updates here, or the refusal it receives. */
  private updatingClient(id: string) {
    const client = this.state.sharing.clients.find((c) => c.id === id);
    if (client?.canUpdate !== true)
      throw new RemoteUpdateRefused(
        403,
        `${this.coordinator.device.label} has not allowed updates from this PC.`,
      );
    return client;
  }
  /**
   * The certificate the listener serves. A saved one that cannot be read, or has expired, is replaced
   * only when `renew` is set (the owner turning Network access on) and is otherwise reported, so a
   * restart never unpairs the other PCs unasked. A store that is locked or unavailable says nothing
   * about the certificate and never causes a new one. The notice is the one for a certificate made now,
   * or kept for one made earlier that has not been served yet (its switch could not start the listener).
   */
  private async sharingCertificate(
    address: string,
    renew: boolean,
  ): Promise<{ certificate: PeerCertificate; notice: string | null }> {
    let problem: keyof typeof certificateProblems | null = null;
    if (this.state.secrets.some((s) => s.key === "certificate")) {
      try {
        const saved = peerCertificate(JSON.parse(await this.secret("certificate")));
        if (!peerCertificateExpired(saved))
          return {
            certificate: saved,
            // The stored pin only changes when the listener starts, so a different one means this
            // certificate is about to go live for the first time.
            notice:
              saved.fingerprint === this.state.sharing.fingerprint
                ? null
                : (this.state.sharing.notice ?? null),
          };
        problem = "expired";
      } catch (error) {
        if (error instanceof CredentialStorageUnavailable) throw error;
        problem = "unreadable";
      }
      if (!renew) throw new CertificateNeedsRenewal(certificateProblems[problem].error);
    }
    const certificate = createPeerCertificate(address);
    await this.storeSecret("certificate", JSON.stringify(certificate));
    return { certificate, notice: problem && certificateProblems[problem].notice };
  }
  /** `mutual`: the owner also wants this PC to read the one that uses the link. */
  createInvitation(mutual = false) {
    if (!this.peerServer || !this.state.sharing.fingerprint)
      throw new InputError("Enable HTTPS sharing on this PC first.");
    const code = randomBytes(32).toString("base64url");
    const expires = Date.now() + 5 * 60000;
    this.invitation = { code, expires, attempts: 0, mutual };
    const device = this.coordinator.device;
    return {
      invitation: Buffer.from(
        JSON.stringify({
          version: 1,
          origin: `https://${this.state.sharing.address}:${this.state.sharing.port}`,
          fingerprint: this.state.sharing.fingerprint,
          deviceId: device.id,
          label: device.label,
          code,
          ...(mutual ? { mutual: true } : {}),
        }),
      ).toString("base64url"),
      expiresAt: new Date(expires).toISOString(),
    };
  }
  /**
   * Pairs the client, then takes the way back it offers: its own invitation, used here so this PC
   * reads it too. That adds a PC to this one's list, so it happens only for a link this PC's owner
   * made for both ways, and only for an invitation to the PC that is pairing. A refusal still leaves
   * the client paired, and is told to it.
   */
  private async acceptPairing(code: string, label: string, deviceId: string, back?: string) {
    const mutual = this.invitation?.mutual === true;
    const accepted = this.acceptPair(code, label, deviceId);
    if (back === undefined) return accepted;
    const here = this.coordinator.device.label;
    try {
      if (!mutual) throw new InputError(`${here} did not ask to read that PC.`);
      if (parsePairingInvitation(back).identity.deviceId !== deviceId)
        throw new InputError("The invitation for the way back belongs to another PC.");
      const { id } = await this.connectComputer(back);
      // Not awaited: the client is still waiting for this answer.
      void this.refreshComputer(id).catch(() => {});
      return { ...accepted, back: true as const };
    } catch (error) {
      return {
        ...accepted,
        back:
          error instanceof InputError || error instanceof PeerRequestError
            ? error.message
            : `${here} could not pair with that PC.`,
      };
    }
  }
  private acceptPair(code: string, label: string, deviceId: string) {
    const invite = this.invitation;
    if (
      !invite ||
      invite.expires < Date.now() ||
      ++invite.attempts > 8 ||
      !/^[A-Za-z0-9_-]{43}$/.test(code) ||
      !equal(hash(code), hash(invite.code)) ||
      deviceId === this.coordinator.device.id
    ) {
      // Eight tries end an invitation, so its code cannot be guessed; each refusal is still said.
      this.audit({
        level: "warn",
        event: "pairing.refused",
        fields: invite ? { attempts: invite.attempts } : {},
      });
      throw new InputError("The pairing invitation is invalid, expired, or already used.");
    }
    const existingClients = this.state.sharing.clients.filter((c) => c.deviceId !== deviceId);
    const replacedIds = new Set(
      this.state.sharing.clients.filter((c) => c.deviceId === deviceId).map((c) => c.id),
    );
    if (existingClients.length >= 16)
      throw new InputError("Revoke an existing client before pairing another PC.");
    this.invitation = null;
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    this.state.sharing = {
      ...this.state.sharing,
      clients: [...existingClients, { id, label, deviceId, createdAt: now() }],
    };
    this.state.clientHashes = [
      ...this.state.clientHashes.filter((c) => !replacedIds.has(c.id)),
      { id, hash: hash(token) },
    ];
    this.save();
    return { token, deviceId: this.coordinator.device.id };
  }
  private authenticateClient(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const id = this.state.clientHashes.find((c) => equal(c.hash, hash(token)))?.id ?? null;
    if (id) this.clientReads.set(id, now());
    return id;
  }
  revokeClient(id: string) {
    this.state.clientHashes = this.state.clientHashes.filter((c) => c.id !== id);
    this.state.sharing = {
      ...this.state.sharing,
      clients: this.state.sharing.clients.filter((c) => c.id !== id),
    };
    this.save();
    // In turn with the switch, so a listener that is starting keeps the certificate it read.
    void this.serializeSharing(() => this.forgetUnusedCertificate());
  }
  changeClientUpdates(id: string, allowed: boolean) {
    return this.#clientPermission(id, { canUpdate: allowed });
  }
  /** Whether this paired client may snooze and ignore this PC's findings. */
  changeClientTriage(id: string, allowed: boolean) {
    return this.#clientPermission(id, { canTriage: allowed });
  }
  #clientPermission(id: string, change: { canUpdate: boolean } | { canTriage: boolean }) {
    if (!this.state.sharing.clients.some((c) => c.id === id))
      throw new InputError("This client is no longer paired.");
    this.state.sharing = {
      ...this.state.sharing,
      clients: this.state.sharing.clients.map((c) => (c.id === id ? { ...c, ...change } : c)),
    };
    this.save();
    return this.snapshot();
  }
  async sshHosts() {
    if (this.coordinator.mode !== "interactive")
      return {
        available: false,
        hosts: [],
        error:
          "SSH uses the monitoring host's keys and agent. Use Remote link over LAN or Tailscale for unattended monitoring.",
      };
    return discoverSshHosts();
  }
  private async transport(computer: { id: string; origin: string; ssh?: SshTarget | undefined }) {
    if (!computer.ssh) return {};
    if (this.coordinator.mode !== "interactive")
      throw new InputError(
        "SSH requires the owner-session monitoring host. Use a LAN or Tailscale Remote link for unattended access.",
      );
    let pending = this.tunnels.get(computer.id);
    if (pending && !(await pending).alive()) {
      this.tunnels.delete(computer.id);
      pending = undefined;
    }
    if (!pending) {
      pending = startSshTunnel(computer.ssh, computer.origin, this.shutdown.signal);
      this.tunnels.set(computer.id, pending);
      void pending.catch(() => {
        if (this.tunnels.get(computer.id) === pending) this.tunnels.delete(computer.id);
      });
    }
    return { tunnelPort: (await pending).port };
  }
  private async closeTunnel(id: string) {
    const pending = this.tunnels.get(id);
    this.tunnels.delete(id);
    if (pending)
      await pending.then(
        (t) => t.close(),
        () => {},
      );
  }
  private bumpPeerGeneration(id: string): number {
    const next = (this.peerGeneration.get(id) ?? 0) + 1;
    this.peerGeneration.set(id, next);
    return next;
  }
  async changeComputer(id: string, enabled: boolean) {
    if (!this.state.computers.some((c) => c.id === id))
      throw new InputError("This PC is no longer connected.");
    this.bumpPeerGeneration(id);
    this.state.computers = this.state.computers.map((c) => (c.id === id ? { ...c, enabled } : c));
    this.peerSupervisor.reset(id);
    this.save();
    if (!enabled) await this.closeTunnel(id);
    else await this.refreshComputer(id);
    return this.snapshot();
  }
  /**
   * Moves a paired PC to another address without pairing again. The certificate pin and the saved
   * credential stay as they are, so the address is kept only once the same PC has answered there.
   */
  async changeComputerAddress(id: string, address: string) {
    const computer = this.state.computers.find((c) => c.id === id);
    if (!computer) throw new InputError("This PC is no longer connected.");
    if (computer.enabled === false)
      throw new InputError("Enable this environment before changing its address.");
    if (computer.ssh)
      throw new InputError(
        "This PC is reached over SSH, which finds it by its SSH host. Pair again to change that.",
      );
    const origin = peerOrigin(address);
    const refused = (why: string) =>
      new InputError(
        `${computer.label} did not answer at ${new URL(origin).host}, so its address was not changed. ${why}`,
      );
    const token = await this.secret(`computer:${id}`);
    const nonce = randomBytes(32).toString("base64url");
    let evidence;
    try {
      evidence = decodeRemoteEvidence(
        await this.peer(origin, computer.fingerprint, "/evidence", {
          token,
          nonce,
          features,
          signal: this.shutdown.signal,
        }),
      );
    } catch (error) {
      throw refused(
        error instanceof PeerRequestError
          ? peerFailure(error.kind, { ...computer, origin }).message
          : "Check the address, and that Network access is on there.",
      );
    }
    if (evidence.nonce !== nonce || evidence.snapshot.device.id !== computer.deviceId)
      throw refused("Another PC answered there.");
    this.bumpPeerGeneration(id);
    this.state.computers = this.state.computers.map((c) => (c.id === id ? { ...c, origin } : c));
    this.peerSupervisor.reset(id);
    this.save();
    return this.refreshComputer(id);
  }
  /**
   * Pairs with the PC that made `invitation`. With `back`, that PC is offered an invitation to this
   * one in the same request, which its link must have asked for (`mutual`).
   */
  async pairComputer(invitation: string, ssh?: SshTarget, back = false) {
    const { id, backError } = await this.connectComputer(invitation, ssh, back);
    await this.refreshComputer(id);
    return { ...this.snapshot(), backError };
  }
  /** Whether a connected PC answers at its saved address with its saved certificate and credential. */
  private async answers(computer: typeof StoredComputer.Type) {
    try {
      await this.peer(computer.origin, computer.fingerprint, "/evidence", {
        ...(await this.transport(computer)),
        token: await this.secret(`computer:${computer.id}`),
        nonce: randomBytes(32).toString("base64url"),
        features,
        signal: this.shutdown.signal,
      });
      return true;
    } catch {
      return false;
    }
  }
  private async connectComputer(invitation: string, ssh?: SshTarget, back = false) {
    let data;
    try {
      data = parsePairingInvitation(invitation).identity;
    } catch {
      throw new InputError("Paste a valid Versionstead pairing link or code from the other PC.");
    }
    if (ssh) validateSshTarget(ssh);
    if (data.deviceId === this.coordinator.device.id)
      throw new InputError(
        // This PC's identity under another certificate is another PC that carries the same identity.
        data.fingerprint === this.state.sharing.fingerprint
          ? "This invitation belongs to this PC. Create it on the other PC."
          : `This invitation carries this PC's own identity. If it was made here, create one on the other PC instead. If it was made on ${data.label}, that PC and this one ${sharedIdentity}`,
      );
    const existing = this.state.computers.find((c) => c.deviceId === data.deviceId);
    // A new certificate under a known identity is that PC again, unless that PC still answers with
    // the old one: then it is a second PC, and taking it would swap one for the other unasked.
    if (
      existing &&
      existing.enabled !== false &&
      existing.fingerprint !== data.fingerprint &&
      (await this.answers(existing))
    )
      throw new InputError(
        `${existing.label} still answers at ${new URL(existing.origin).host} under the identity this invitation carries, so nothing was changed. ${data.label} and ${existing.label} ${sharedIdentity}`,
      );
    if (!existing && this.state.computers.length >= 8)
      throw new InputError("A maximum of eight connected computers is supported.");
    const origin = peerOrigin(data.origin);
    const local = this.coordinator.device;
    const id = existing?.id ?? randomUUID();
    if (back && ssh)
      throw new InputError(
        `${data.label} is reached over SSH, so it cannot reach this PC back. Pair it from there with a link made here.`,
      );
    if (back && data.mutual !== true)
      throw new InputError(
        `${data.label} did not ask to read this PC. Make its pairing link with "Also read that PC from here" on.`,
      );
    // Verify OS-backed storage before consuming the remote one-time invitation.
    await this.verifyCredentialStorage();
    if (existing) await this.closeTunnel(id);
    // This PC's own invitation, for the other PC to use while it answers. It takes the one slot, so a
    // link the owner was showing here stops working.
    const offer = back ? this.createInvitation().invitation : undefined;
    const offered = this.invitation;
    let response;
    let backError: string | null = null;
    try {
      response = object(
        await this.peer(origin, data.fingerprint, "/pair", {
          ...(await this.transport({ id, origin, ...(ssh ? { ssh } : {}) })),
          body: {
            code: data.code,
            label: local.label,
            deviceId: local.id,
            ...(offer ? { back: offer } : {}),
          },
          signal: this.shutdown.signal,
        }),
      );
      if (offer && response.back !== true)
        backError =
          typeof response.back === "string"
            ? response.back.slice(0, 500)
            : `${data.label} runs a Versionstead that cannot pair both ways. Update it, or pair it from there with a link made here.`;
      if (
        response.deviceId !== data.deviceId ||
        typeof response.token !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(response.token)
      )
        throw new InputError("The paired PC returned an unexpected identity.");
      await this.storeSecret(`computer:${id}`, response.token);
      this.bumpPeerGeneration(id);
      this.peerSupervisor.reset(id);
      if (existing) {
        // Re-pair in place so retained evidence and computer identity survive certificate renewal or revocation.
        this.state.computers = this.state.computers.map((c) =>
          c.id === id
            ? {
                ...c,
                enabled: true,
                label: data.label,
                origin,
                fingerprint: data.fingerprint,
                error: null,
                ...(ssh ? { ssh } : { ssh: undefined }),
              }
            : c,
        );
      } else {
        this.state.computers = [
          ...this.state.computers,
          {
            id,
            enabled: true,
            ...(ssh ? { ssh } : {}),
            label: data.label,
            origin,
            fingerprint: data.fingerprint,
            deviceId: data.deviceId,
            checkedAt: null,
            error: null,
            snapshot: null,
            snapshotDigest: null,
          },
        ];
      }
      this.save();
    } catch (error) {
      await this.closeTunnel(id);
      throw error;
    } finally {
      // Whatever the other PC did with the offer, it is not left open for the rest of its five minutes.
      if (offer && this.invitation === offered) this.invitation = null;
    }
    return { id, backError };
  }
  async refreshComputer(id: string) {
    const computer = this.state.computers.find((candidate) => candidate.id === id);
    if (!computer) throw new InputError("This PC is no longer connected.");
    if (computer.enabled === false)
      throw new InputError("Enable this environment before refreshing or scanning it.");
    const generation = this.peerGeneration.get(id) ?? 0;
    const isStale = () => (this.peerGeneration.get(id) ?? 0) !== generation;
    try {
      const nonce = randomBytes(32).toString("base64url");
      const token = await this.secret(`computer:${id}`);
      // Only evidence this PC really holds is named, so "unchanged" always has something to keep.
      const have = computer.snapshot ? computer.snapshotDigest : null;
      const rawEvidence = await this.peer(computer.origin, computer.fingerprint, "/evidence", {
        ...(await this.transport(computer)),
        token,
        nonce,
        features,
        ...(have ? { have } : {}),
        signal: this.shutdown.signal,
      });
      // The host's word that the named evidence is current, or the evidence itself.
      let received: { snapshot: MonitoringSnapshot; snapshotDigest: string } | null = null;
      if (have && isUnchangedEvidence(rawEvidence)) {
        if (rawEvidence.nonce !== nonce)
          throw new PeerRequestError("malformed", "The paired PC returned mismatched evidence.");
      } else {
        let evidence;
        try {
          evidence = decodeRemoteEvidence(rawEvidence);
        } catch {
          throw new PeerRequestError("malformed", "The paired PC returned unreadable evidence.");
        }
        if (evidence.nonce !== nonce || evidence.snapshot.device.id !== computer.deviceId)
          throw new PeerRequestError("malformed", "The paired PC returned mismatched evidence.");
        received = {
          snapshot: evidence.snapshot,
          snapshotDigest: evidenceDigest(evidence.snapshot),
        };
      }
      if (isStale()) return this.snapshot();
      this.peerSupervisor.recordSuccess(id);
      this.state.computers = this.state.computers.map((c) =>
        c.id === id && c.enabled !== false
          ? {
              ...c,
              // Evidence the digest says is unchanged keeps the snapshot already held.
              ...(received && received.snapshotDigest !== c.snapshotDigest ? received : {}),
              // The owner may have renamed that PC since it was paired.
              label: (received && peerLabel(received.snapshot.device.label)) ?? c.label,
              checkedAt: now(),
              error: null,
            }
          : c,
      );
    } catch (error) {
      if (isStale()) return this.snapshot();
      let message: string;
      const unreadable = error instanceof InputError && error.message === unreadableCredential;
      if (error instanceof CredentialStorageUnavailable || unreadable) {
        // This PC's own keyring failed, and its retries are already throttled: no network backoff, and
        // no advice left over from an earlier network failure.
        this.peerSupervisor.reset(id);
        message = unreadable
          ? `The saved credential for ${computer.label} could not be unlocked on this PC. Pair again with a new link from ${computer.label}.`
          : error.message;
      } else if (error instanceof InputError && !(error instanceof PeerRequestError)) {
        // Already written for the owner: a classified SSH failure, or evidence that is too large.
        this.peerSupervisor.recordFailure(id, null);
        message = error.message;
      } else {
        const kind = error instanceof PeerRequestError ? error.kind : "transient";
        this.peerSupervisor.recordFailure(id, kind);
        message = peerFailure(kind, computer).message;
      }
      message += " Last received evidence is retained.";
      this.state.computers = this.state.computers.map((c) =>
        c.id === id && c.enabled !== false ? { ...c, error: message } : c,
      );
    }
    if (!this.shutdown.signal.aborted && !isStale()) {
      const prevSaved = this.saved;
      this.save();
      // `checkedAt` is excluded from durable persistence, so notify live SSE clients even when
      // a successful poll confirmed the existing digest without changing durable fields.
      if (this.saved === prevSaved) this.emitChange();
    }
    return this.snapshot();
  }
  /**
   * Asks a paired PC for a read-only scan: of everything it monitors, or of one of its projects.
   * A PC on a build from before one-project scans ignores the project and scans everything.
   */
  async scanComputer(id: string, projectId?: string) {
    const c = this.state.computers.find((computer) => computer.id === id);
    if (!c) throw new InputError("This PC is no longer connected.");
    if (c.enabled === false) throw new InputError("Enable this environment before scanning it.");
    decodeAcceptedResponse(
      await this.peer(c.origin, c.fingerprint, "/scan", {
        ...(await this.transport(c)),
        token: await this.secret(`computer:${id}`),
        body: projectId === undefined ? {} : { projectId },
        signal: this.shutdown.signal,
      }),
    );
    return this.refreshComputer(id);
  }
  /** Asks a paired PC to snooze or ignore one of its own findings; the rule is saved there, never here. */
  async ruleComputer(id: string, request: CreateFindingRule) {
    const c = this.state.computers.find((computer) => computer.id === id);
    if (!c) throw new InputError("This PC is no longer connected.");
    if (c.enabled === false)
      throw new InputError("Enable this environment before snoozing its findings.");
    decodeAcceptedResponse(
      await this.peer(c.origin, c.fingerprint, "/rules", {
        ...(await this.transport(c)),
        token: await this.secret(`computer:${id}`),
        body: request,
        notFound: `Update Versionstead on ${c.label} to snooze or ignore its findings from here.`,
        signal: this.shutdown.signal,
      }),
    );
    return this.refreshComputer(id);
  }
  /** A paired PC's update route: the same lookup and transport as a scan, and a malformed answer is a refusal. */
  async #updates<T>(
    id: string,
    path: "/updates" | "/updates/app" | "/updates/stop",
    decode: (value: unknown) => T,
    body?: unknown,
  ): Promise<T> {
    const c = this.state.computers.find((computer) => computer.id === id);
    if (!c) throw new InputError("This PC is no longer connected.");
    if (c.enabled === false) throw new InputError("Enable this environment before updating it.");
    const answer = await this.peer(c.origin, c.fingerprint, path, {
      ...(await this.transport(c)),
      token: await this.secret(`computer:${id}`),
      ...(body === undefined ? {} : { body }),
      notFound: `Update Versionstead on ${c.label} to start updates from here.`,
      signal: this.shutdown.signal,
    });
    try {
      return decode(answer);
    } catch {
      throw new InputError(`${c.label} sent an answer Versionstead could not read.`);
    }
  }
  async startComputerUpdates(id: string, items: readonly GlobalToolUpdateRequest[]) {
    await this.#updates(id, "/updates", decodeAcceptedResponse, { items });
  }
  async startComputerAppUpdate(id: string) {
    await this.#updates(id, "/updates/app", decodeAcceptedResponse, {});
  }
  computerUpdates(id: string): Promise<RemoteUpdateStatus> {
    return this.#updates(id, "/updates", decodeRemoteUpdateStatus);
  }
  async stopComputerUpdates(id: string) {
    await this.#updates(id, "/updates/stop", decodeAcceptedResponse, {});
  }
  async removeComputer(id: string) {
    const c = this.state.computers.find((computer) => computer.id === id);
    if (!c) throw new InputError("This PC is no longer connected.");
    // Why the other PC still lists this one. Removal goes ahead here regardless, and says so.
    let revokeError: string | null = null;
    try {
      await this.peer(c.origin, c.fingerprint, "/revoke", {
        ...(await this.transport(c)),
        token: await this.secret(`computer:${id}`),
        body: {},
        signal: this.shutdown.signal,
      });
    } catch (error) {
      // A PC that no longer accepts this pairing has nothing left to end.
      if (!(error instanceof PeerRequestError && error.kind === "unauthorized"))
        revokeError =
          error instanceof PeerRequestError
            ? peerFailure(error.kind, c).message
            : error instanceof InputError
              ? error.message
              : peerFailure("transient", c).message;
    }
    this.bumpPeerGeneration(id);
    await this.closeTunnel(id);
    this.peerSupervisor.reset(id);
    const forgetting = this.forgetSecret(`computer:${id}`);
    this.state.computers = this.state.computers.filter((computer) => computer.id !== id);
    this.save();
    await forgetting;
    return { ...this.snapshot(), revokeError };
  }
  // Never rejects: the timer chain has no handler, and one offline PC never delays the others.
  private async poll() {
    if (this.shutdown.signal.aborted) return;
    await this.deliverOutbound().catch(() => {});
    const pollTime = Date.now();
    const dueIds = this.state.computers
      .filter((c) => c.enabled !== false && this.peerSupervisor.isDue(c.id, pollTime))
      .map((c) => c.id);
    await Promise.allSettled(
      dueIds.map(async (id) => {
        if (this.shutdown.signal.aborted) return;
        const computer = this.state.computers.find((c) => c.id === id);
        if (!computer || computer.enabled === false) return;
        await this.refreshComputer(id).catch(() => {});
      }),
    );
    if (this.state.preferences.automaticAppUpdateChecks && Date.now() > this.nextUpdate)
      await this.checkUpdate().catch(() => {});
    // A listener that could not start (for example, a keyring still locked at boot) is retried here.
    await this.serializeSharing(async () => {
      // Paired PCs refuse a certificate past its date. A PC left running would go on serving it and
      // say nothing, so it stops here, and the retry below reports it as a restart would.
      if (
        this.peerServer &&
        this.certificateExpiry !== null &&
        this.certificateExpiry <= Date.now()
      ) {
        await this.peerServer.close();
        this.peerServer = null;
        this.invitation = null;
      }
      if (!this.state.sharing.enabled || this.peerServer || this.shutdown.signal.aborted) return;
      try {
        await this.enableSharing(this.state.sharing.address, this.state.sharing.port);
      } catch (error) {
        const message = this.sharingFailure(error, restartFailure);
        if (message !== this.state.sharing.error) {
          this.state.sharing = { ...this.state.sharing, error: message };
          this.save();
        }
      }
    }).catch(() => {});
  }
  async close() {
    if (this.shutdown.signal.aborted) return;
    this.shutdown.abort();
    this.remoteUpdates.close();
    clearInterval(this.timer);
    await this.polling;
    await this.sharingWork;
    await Promise.all([...this.tunnels.keys()].map((id) => this.closeTunnel(id)));
    if (this.peerServer) await this.peerServer.close();
  }
}
