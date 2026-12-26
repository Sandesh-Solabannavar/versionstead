import * as Schema from "effect/Schema";
import { MonitoringSnapshot } from "./monitoring.ts";

/** This application's own repository on GitHub, as `owner/name`. Written here only. */
export const REPOSITORY = "Sandesh-Solabannavar/versionstead";
/** Its page: the address every release and pull request of it starts with. */
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;

const NullableString = Schema.NullOr(Schema.String);
export const ProviderKind = Schema.Literals(["github", "gitlab"]);
export type ProviderKind = typeof ProviderKind.Type;
export const ApplicationPreferences = Schema.Struct({
  gitEnabled: Schema.Boolean,
  automaticRepositoryScans: Schema.Boolean,
  automaticAppUpdateChecks: Schema.Boolean,
  /** A Versionstead release the owner chose not to be offered; a newer one is offered again. */
  skippedAppVersion: Schema.optional(NullableString),
});
export type ApplicationPreferences = typeof ApplicationPreferences.Type;
export const ToolStatus = Schema.Struct({
  available: Schema.Boolean,
  version: NullableString,
  // Whether the CLI itself holds a sign-in for its hosted service. Null when that could not be told;
  // absent for tools that are not asked and from older coordinators.
  signedIn: Schema.optional(Schema.NullOr(Schema.Boolean)),
  // The account of that sign-in. It is not a connected provider: Versionstead holds no token for it.
  account: Schema.optional(Schema.String),
});
export const TailscaleStatus = Schema.Struct({
  running: Schema.Boolean,
  ip: NullableString,
  dnsName: NullableString,
  error: NullableString,
});
export type TailscaleStatus = typeof TailscaleStatus.Type;
export const Repository = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  url: Schema.String,
  defaultBranch: Schema.String,
  private: Schema.Boolean,
});
export type Repository = typeof Repository.Type;
/** Which account of a provider: absent for the first, 2 for the second. */
export const ProviderSlot = Schema.optional(Schema.Literal(2));
export type ProviderSlot = typeof ProviderSlot.Type;
export const ProviderConnection = Schema.Struct({
  kind: ProviderKind,
  slot: ProviderSlot,
  enabled: Schema.Boolean,
  account: NullableString,
  checkedAt: NullableString,
  error: NullableString,
});
export type ProviderConnection = typeof ProviderConnection.Type;
export const SshTarget = Schema.Struct({
  host: Schema.String,
  username: Schema.optional(Schema.String),
  port: Schema.optional(Schema.Number),
});
export type SshTarget = typeof SshTarget.Type;
export const SshHostList = Schema.Struct({
  available: Schema.Boolean,
  hosts: Schema.Array(SshTarget),
  error: NullableString,
});
export const decodeSshHostList = Schema.decodeUnknownSync(SshHostList);
export const ConnectedComputer = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  origin: Schema.String,
  fingerprint: Schema.String,
  deviceId: Schema.String,
  checkedAt: NullableString,
  error: NullableString,
  // Identifies the evidence last received (null before any arrived). The evidence itself is read
  // from /api/application/computers/{id}/snapshot, so the polled application read stays small.
  snapshotDigest: NullableString,
  enabled: Schema.optional(Schema.Boolean),
  ssh: Schema.optional(SshTarget),
  // What to try about `error`, and when it is tried again (null: not by itself). Absent when `error`
  // already says it all, and from older coordinators.
  failure: Schema.optional(
    Schema.Struct({ steps: Schema.Array(Schema.String), retryAt: NullableString }),
  ),
});
export type ConnectedComputer = typeof ConnectedComputer.Type;
/** One paired PC's received evidence with its digest, check time and connection error. */
export const ComputerSnapshot = Schema.Struct({
  snapshotDigest: NullableString,
  checkedAt: NullableString,
  error: NullableString,
  snapshot: Schema.NullOr(MonitoringSnapshot),
});
export type ComputerSnapshot = typeof ComputerSnapshot.Type;
export const decodeComputerSnapshot = Schema.decodeUnknownSync(ComputerSnapshot);
export const PairedClient = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  deviceId: Schema.String,
  createdAt: Schema.String,
  // Absent until the owner allows this client to start updates on this PC.
  canUpdate: Schema.optional(Schema.Boolean),
  // Absent until the owner allows this client to snooze and ignore this PC's findings.
  canTriage: Schema.optional(Schema.Boolean),
  // When this client last made a request this PC accepted; absent until it has since this PC started.
  lastReadAt: Schema.optional(Schema.String),
});
export const Sharing = Schema.Struct({
  enabled: Schema.Boolean,
  address: Schema.String,
  port: Schema.Number,
  fingerprint: NullableString,
  error: NullableString,
  // Set when turning sharing on had to create a new certificate, so paired PCs must pair again; absent
  // from older coordinators and from sharing that has never done so.
  notice: Schema.optional(NullableString),
  // When the certificate being served stops being accepted by paired PCs; null while none is served
  // or its date cannot be read. Absent from older coordinators.
  certificateExpiresAt: Schema.optional(NullableString),
  clients: Schema.Array(PairedClient),
});
export const AppUpdate = Schema.Struct({
  status: Schema.Literals(["idle", "checking", "current", "available", "unpublished", "failed"]),
  currentVersion: Schema.String,
  latestVersion: NullableString,
  releaseUrl: NullableString,
  notes: NullableString,
  checkedAt: NullableString,
  error: NullableString,
  /** The release on offer is the one the owner skipped. Absent from older coordinators. */
  skipped: Schema.optional(Schema.Boolean),
});
export type AppUpdate = typeof AppUpdate.Type;
export const ApplicationSnapshot = Schema.Struct({
  localOrigin: Schema.optional(NullableString),
  preferences: ApplicationPreferences,
  providers: Schema.Array(ProviderConnection),
  tools: Schema.Struct({
    git: ToolStatus,
    github: ToolStatus,
    gitlab: ToolStatus,
    tailscale: ToolStatus,
    ssh: Schema.optional(ToolStatus),
  }),
  networkAddresses: Schema.Array(Schema.String),
  tailscale: Schema.optional(Schema.NullOr(TailscaleStatus)),
  credentialStorageAvailable: Schema.Boolean,
  // What is missing when credentials cannot be stored ("Install libsecret-tools…"); absent from older coordinators.
  credentialStorageIssue: Schema.optional(NullableString),
  sharing: Sharing,
  computers: Schema.Array(ConnectedComputer),
  update: AppUpdate,
  /**
   * When this monitor found its saved connections unreadable and started without them: accounts,
   * connected PCs, paired clients, Network access and the notification address are then as on a new
   * install, and the unreadable record is kept aside. Null once the owner has read that, and when it
   * never happened; absent from older coordinators.
   */
  connectionsLostAt: Schema.optional(NullableString),
  /**
   * The owner's notification address (ntfy or a webhook that takes a plain POST). The address is a
   * credential and is never sent here: only whether one is set, when a message last went out, and
   * why the last one did not. Absent from older coordinators.
   */
  outbound: Schema.optional(
    Schema.Struct({
      configured: Schema.Boolean,
      lastSentAt: NullableString,
      error: NullableString,
    }),
  ),
});
export type ApplicationSnapshot = typeof ApplicationSnapshot.Type;
export const decodeApplicationSnapshot = Schema.decodeUnknownSync(ApplicationSnapshot);
/**
 * What pairing with another PC answers. `backError` is why that PC could not be given the way back
 * that was asked for; null when it was given, or not asked for.
 */
export const PairedComputer = Schema.Struct({
  ...ApplicationSnapshot.fields,
  backError: Schema.optional(NullableString),
});
export const decodePairedComputer = Schema.decodeUnknownSync(PairedComputer);
/**
 * What removing a connected PC answers. `revokeError` is why that PC could not be told to end this
 * PC's access, so it still lists this PC; null when it was told, or had ended the pairing already.
 */
export const RemovedComputer = Schema.Struct({
  ...ApplicationSnapshot.fields,
  revokeError: Schema.optional(NullableString),
});
export const decodeRemovedComputer = Schema.decodeUnknownSync(RemovedComputer);
export const decodeRepositoryList = Schema.decodeUnknownSync(Schema.Array(Repository));
export const FindRepository = Schema.Struct({
  kind: ProviderKind,
  slot: ProviderSlot,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
});
/** One repository looked up by name, or null when the provider shows none to this account. */
export const decodeFoundRepository = Schema.decodeUnknownSync(Schema.NullOr(Repository));
export const ConnectProvider = Schema.Struct({
  kind: ProviderKind,
  slot: ProviderSlot,
  token: Schema.optional(Schema.String),
  useCli: Schema.optional(Schema.Boolean),
});
export const ChangeProvider = Schema.Struct({
  kind: ProviderKind,
  slot: ProviderSlot,
  enabled: Schema.Boolean,
  disconnect: Schema.optional(Schema.Boolean),
});
export const SelectRepository = Schema.Struct({
  kind: ProviderKind,
  slot: ProviderSlot,
  repositoryId: Schema.String,
  ref: Schema.optional(Schema.String),
  /** The folder inside the repository that holds the project; absent or empty for the root. */
  directory: Schema.optional(Schema.String),
  mode: Schema.Literals(["maintained", "watch"]),
});
/** Sets the notification address, or removes it with null. */
export const ChangeOutbound = Schema.Struct({ address: Schema.NullOr(Schema.String) });
export const ChangeApplicationPreferences = Schema.Struct({
  gitEnabled: Schema.optional(Schema.Boolean),
  automaticRepositoryScans: Schema.optional(Schema.Boolean),
  automaticAppUpdateChecks: Schema.optional(Schema.Boolean),
  /** A release version to skip, or null to be offered it again. */
  skippedAppVersion: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
});
export const ChangeSharing = Schema.Struct({
  enabled: Schema.Boolean,
  address: Schema.optional(Schema.String),
  port: Schema.optional(Schema.Number),
});
export const PairComputer = Schema.Struct({
  invitation: Schema.String,
  ssh: Schema.optional(SshTarget),
  // Also let the PC that made the invitation read this one, which its link must have asked for.
  back: Schema.optional(Schema.Boolean),
});
/** `mutual`: this PC also wants to read the one that uses the link. */
export const CreateInvitation = Schema.Struct({ mutual: Schema.optional(Schema.Boolean) });
export const ChangeClientUpdates = Schema.Struct({ id: Schema.String, allowed: Schema.Boolean });
export const ChangeComputer = Schema.Struct({ id: Schema.String, enabled: Schema.Boolean });
/** A connected PC's new address, as typed: an HTTPS origin, or an address and port. */
export const ChangeComputerAddress = Schema.Struct({
  id: Schema.String,
  address: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
});
export const Invitation = Schema.Struct({ invitation: Schema.String, expiresAt: Schema.String });
export const decodeInvitation = Schema.decodeUnknownSync(Invitation);
export const ComputerAction = Schema.Struct({
  id: Schema.String,
  // For a scan: the one project of that PC to scan, in place of everything it monitors.
  projectId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
export const RemoteEvidence = Schema.Struct({ nonce: Schema.String, snapshot: MonitoringSnapshot });
export const decodeRemoteEvidence = Schema.decodeUnknownSync(RemoteEvidence);
/** A host's answer to a reader that named the evidence it holds, when that evidence is current. */
export const UnchangedEvidence = Schema.Struct({
  nonce: Schema.String,
  unchanged: Schema.Literal(true),
});
export const isUnchangedEvidence = Schema.is(UnchangedEvidence);

const PairingIdentity = Schema.Struct({
  version: Schema.Literal(1),
  origin: Schema.String,
  fingerprint: Schema.String,
  deviceId: Schema.String,
  label: Schema.String,
  code: Schema.String,
  // The PC that made the link also wants to read the one that uses it. Absent from one-way links.
  mutual: Schema.optional(Schema.Boolean),
});

/** Shared by the native host and renderer. The opaque code includes the certificate pin. */
export function parsePairingInvitation(value: string) {
  try {
    if (value.length > 4096) throw new Error();
    let code = value.trim();
    let host: string | null = null;
    if (code.startsWith("https://")) {
      const url = new URL(code);
      if (url.pathname !== "/" || url.search || !url.hash.startsWith("#pair=")) throw new Error();
      host = url.origin;
      code = url.hash.slice(6);
    }
    if (code.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(code)) throw new Error();
    const binary = atob(code.replaceAll("-", "+").replaceAll("_", "/"));
    const data = Schema.decodeUnknownSync(PairingIdentity)(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          Uint8Array.from(binary, (c) => c.charCodeAt(0)),
        ),
      ),
    );
    const origin = normalizePeerOrigin(data.origin);
    if (
      (host && host !== origin) ||
      !/^[a-f0-9]{64}$/.test(data.fingerprint) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(data.deviceId) ||
      !/^[A-Za-z0-9_-]{43}$/.test(data.code) ||
      !data.label ||
      data.label.length > 100 ||
      Array.from(data.label).some((c) => c.charCodeAt(0) < 32)
    )
      throw new Error();
    return {
      identity: { ...data, origin },
      host: origin,
      pairingCode: code,
      url: `${origin}/#pair=${code}`,
    };
  } catch {
    throw new Error("Paste a valid Versionstead pairing link or code from the other PC.");
  }
}

export function isTailscalePeerAddress(value: string) {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^(0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255))
    return false;
  const [a, b] = parts.map(Number);
  return a === 100 && b! >= 64 && b! <= 127;
}

export function privatePeerAddress(value: string) {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^(0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255))
    return false;
  const [a, b] = parts.map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 100 && b! >= 64 && b! <= 127)
  );
}

export function normalizePeerOrigin(value: string) {
  const url = new URL(value.includes("://") ? value : `https://${value}`);
  if (
    url.protocol !== "https:" ||
    !privatePeerAddress(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Use an HTTPS address on your LAN or Tailscale network.");
  return url.origin;
}

export function remotePairingFields(host: string, pairingCode: string) {
  const parsed = parsePairingInvitation(pairingCode);
  if (normalizePeerOrigin(host.trim()) !== parsed.host)
    throw new Error("The host does not match this pairing code. Paste a new link from that PC.");
  return parsed.url;
}
