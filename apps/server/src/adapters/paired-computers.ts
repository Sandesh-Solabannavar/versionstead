import { createHash, X509Certificate } from "node:crypto";
import { createServer, request as httpsRequest, Agent } from "node:https";
import { connect } from "node:tls";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { networkInterfaces } from "node:os";
import type { IncomingMessage } from "node:http";
import type {
  ActiveScan,
  CreateFindingRule,
  Finding,
  MonitoringSnapshot,
} from "@versionstead/contracts/monitoring";
import {
  decodeCreateFindingRule,
  decodeMonitoringSnapshot,
} from "@versionstead/contracts/monitoring";
import {
  isTailscalePeerAddress,
  normalizePeerOrigin,
  privatePeerAddress,
} from "@versionstead/contracts/application";
import {
  decodeGlobalToolUpdateBatchRequest,
  type GlobalToolUpdateRequest,
  type RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
import { RemoteUpdateRefused } from "../remote-updates.ts";
import { plainMessage } from "./lookups.ts";
import { InputError, object } from "./projects.ts";

export { createPeerCertificate } from "./certificate.ts";

export type PeerErrorKind =
  | "unauthorized"
  | "cert-mismatch"
  | "cert-expired"
  | "rate-limited"
  | "not-found"
  | "malformed"
  // It answered with another error, or refused the connection outright.
  | "rejected"
  | "refused"
  | "transient";

/** Classified paired-PC request error so the supervisor can distinguish permanent blocks from transient network failures. */
export class PeerRequestError extends InputError {
  readonly kind: PeerErrorKind;
  constructor(kind: PeerErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export const privateAddress = privatePeerAddress;

// Container, VM, and host-only virtual bridges excluded from LAN address suggestions.
// Linux `veth*` is matched case-sensitively so Windows `vEthernet (External Switch)` is preserved;
// only known-virtual Hyper-V switches (`WSL`, `Default Switch`) are excluded.
const VIRTUAL_INTERFACE =
  /^(?:docker\d*|br-[0-9a-f]{12}$|veth|virbr\d*|vmnet\d*|vboxnet\d*|VirtualBox|VMware|cni\d*|flannel|kube-|podman)/;
const VIRTUAL_WINDOWS_SWITCH = /^vEthernet \((?:WSL|Default Switch)\b/i;
const MACOS_BRIDGE = /^bridge\d+$/;

function isVirtualSuggestionInterface(name: string, platform: NodeJS.Platform): boolean {
  if (VIRTUAL_INTERFACE.test(name) || VIRTUAL_WINDOWS_SWITCH.test(name)) return true;
  if (platform === "darwin" && MACOS_BRIDGE.test(name)) return true;
  return false;
}

/** All non-internal private LAN and Tailscale IPv4 addresses assigned to this host (used for bind validation). */
export function allPrivateNetworkAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  return [
    ...new Set(
      Object.values(interfaces).flatMap((rows) =>
        (rows ?? [])
          .filter((row) => !row.internal && privateAddress(row.address))
          .map((row) => row.address),
      ),
    ),
  ];
}

/** Filters host network interfaces for UI suggestions, excluding container/VM virtual bridges while preserving real LAN and Tailscale IPs. */
export function filterNetworkAddresses(
  interfaces: ReturnType<typeof networkInterfaces>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const preferred: string[] = [];
  for (const [name, rows] of Object.entries(interfaces)) {
    const virtual = isVirtualSuggestionInterface(name, platform);
    for (const row of rows ?? []) {
      if (row.internal || !privateAddress(row.address)) continue;
      if (virtual && !isTailscalePeerAddress(row.address)) continue;
      preferred.push(row.address);
    }
  }
  return [...new Set(preferred)];
}

export function networkAddresses() {
  return filterNetworkAddresses(networkInterfaces());
}

export function peerOrigin(value: string) {
  try {
    return normalizePeerOrigin(value);
  } catch {
    throw new InputError("Use an HTTPS address on your LAN or Tailscale network.");
  }
}

/** A Node-generated P-256 PEM pair, or the password-protected PFX that earlier Windows builds created. */
export type PeerCertificate =
  | { key: string; cert: string; fingerprint: string }
  | { pfx: string; password: string; fingerprint: string };

/** Validates a stored certificate record before it reaches the TLS listener. */
export function peerCertificate(value: unknown): PeerCertificate {
  const data: Record<string, unknown> =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  if (typeof data.fingerprint === "string" && /^[a-f0-9]{64}$/.test(data.fingerprint)) {
    if (typeof data.key === "string" && typeof data.cert === "string")
      return { key: data.key, cert: data.cert, fingerprint: data.fingerprint };
    if (typeof data.pfx === "string" && typeof data.password === "string")
      return { pfx: data.pfx, password: data.password, fingerprint: data.fingerprint };
  }
  throw new InputError("The saved HTTPS certificate of this PC is invalid.");
}

/**
 * When a PEM certificate's validity ends, after which paired PCs refuse it; a certificate that cannot
 * be parsed throws.
 *
 * ponytail: a legacy PFX certificate cannot be dated here without a PKCS#12 reader, so it has no date
 * and is never reported expired; read its expiry too if hosts from earlier Windows builds are seen to expire.
 */
export function peerCertificateExpiry(certificate: PeerCertificate) {
  return "cert" in certificate ? new X509Certificate(certificate.cert).validToDate.getTime() : null;
}
export function peerCertificateExpired(certificate: PeerCertificate) {
  const expiry = peerCertificateExpiry(certificate);
  return expiry !== null && expiry <= Date.now();
}

// The header a paired client declares its feature marker in; clients older than Wave 4 send none.
const featuresHeader = "x-versionstead-features";

/** A finding as clients older than Wave 4 read it: their original fields only. */
const legacyFinding = ({
  id,
  kind,
  subjectId,
  subjectLabel,
  name,
  packageName,
  installedVersion,
  availableVersion,
  severity,
  source,
  description,
  advisoryUrl,
  detectedAt,
  lastSeenAt,
}: Finding): Finding => ({
  id,
  kind,
  subjectId,
  subjectLabel,
  name,
  packageName,
  installedVersion,
  availableVersion,
  severity,
  source,
  description,
  advisoryUrl,
  detectedAt,
  lastSeenAt,
});

// The scan steps a client older than Wave 4 knows. It refuses any other, so a step added since reads
// to it as no active step: a new step must not reach it until a marker says that it can.
const olderScanSteps: ReadonlySet<ActiveScan["stage"]> = new Set([
  "inventory",
  "pc-updates",
  "project-inputs",
  "advisories",
  "advisory-details",
  "native-versions",
  "versions",
  "saving",
]);

/**
 * Evidence a paired client may read: local paths, commands, notification payloads, and the feature
 * marker never leave this PC. A client that declares no marker of v10 or later predates Wave 4 and
 * also gets only what its strict contract can read: update, advisory, and coverage findings with
 * their original fields, and live progress in which a scan step it does not know reads as no active
 * step. Everything else stays, including the rest of `scanProgress`.
 *
 * A client that declares no marker of v11 or later does not know a Yarn project or a pnpm global
 * tool, and would refuse the whole snapshot over either: it gets the project with an unknown package
 * manager, and the tool without its manager.
 *
 * ponytail: two cuts, at v10 and v11; when a later marker adds what v11 clients cannot decode (a new
 * scan step, say), cut there too.
 */
type EvidenceCompat = "legacy" | "v10" | "v11";
function evidenceCompat(clientFeatures?: string): EvidenceCompat {
  const declared = /^settings-repositories-connections-v([1-9]\d{0,3})$/.exec(clientFeatures ?? "");
  if (declared === null) return "legacy";
  const version = Number(declared[1]);
  return version >= 11 ? "v11" : version >= 10 ? "v10" : "legacy";
}

export function sharedEvidence(
  snapshot: MonitoringSnapshot,
  clientFeatures?: string,
): MonitoringSnapshot {
  // No receiving PC reads the feature marker, and a PC on an older build refuses a marker it does
  // not know, so the marker is never shared. Nor are the snooze and ignore rules: they hold the
  // owner's own reasons, and a receiving PC needs only each finding's `ruleId`. Nor is the resolved
  // history, which no receiving PC reads, the count of events waiting to notify, or the owner's
  // quiet hours, digest time and what they have seen, which are theirs alone.
  const {
    features: _marker,
    findingRules: _rules,
    resolvedFindings: _resolved,
    notificationsWaiting: _waiting,
    ...evidence
  } = snapshot;
  const {
    quietHours: _quiet,
    digestAt: _digest,
    reviewedAt: _reviewed,
    ...settings
  } = snapshot.settings;
  // The declared value is request input: only an exact marker counts, anything else reads as none.
  const compat = evidenceCompat(clientFeatures);
  const readsWave4 = compat !== "legacy";
  const readsYarn = compat === "v11";
  const progress = snapshot.scanProgress;
  return decodeMonitoringSnapshot({
    ...evidence,
    settings,
    ...(readsWave4
      ? {}
      : {
          findings: snapshot.findings
            .filter(({ kind }) => kind === "update" || kind === "advisory" || kind === "coverage")
            .map(legacyFinding),
          ...(progress?.active && !olderScanSteps.has(progress.active.stage)
            ? { scanProgress: { ...progress, active: null } }
            : {}),
        }),
    inventory: {
      ...snapshot.inventory,
      managers: (snapshot.inventory.managers ?? []).map((m) => ({ ...m, root: null })),
      installations: snapshot.inventory.installations.map(({ manager, ...tool }) =>
        manager === undefined || (manager === "pnpm" && !readsYarn) ? tool : { ...tool, manager },
      ),
    },
    projects: snapshot.projects.map((p) => ({
      ...p,
      packageManager: p.packageManager === "yarn" && !readsYarn ? "unknown" : p.packageManager,
      actions: [],
      path: p.repository?.url ?? "Selected on remote PC",
      manifestPath: p.manifestPath ? "package.json" : null,
      lockfilePath: p.lockfilePath ? (p.lockfilePath.split(/[\\/]/).at(-1) ?? null) : null,
      dependencies: p.dependencies.map((dependency) => ({
        ...dependency,
        requested:
          dependency.origin === "registry" || dependency.origin === "workspace"
            ? dependency.requested
            : null,
      })),
    })),
    notifications: [],
    notificationSummary: null,
  });
}

async function body(request: IncomingMessage, limit = 4096) {
  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? ""))
    throw new InputError("Send application/json.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new InputError("Pairing request is too large.");
    }
    chunks.push(Buffer.from(chunk));
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw new InputError("Invalid paired-PC request.");
  }
}

/**
 * Names one PC's evidence. The host computes it over what it would send and the reader over what it
 * decoded, and the two agree when both run the same build; otherwise the evidence is sent in full.
 */
export const evidenceDigest = (snapshot: MonitoringSnapshot) =>
  createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
const haveHeader = "x-versionstead-have";

const mebibyte = 1024 * 1024;
/** The most a reader takes off the wire for one answer. */
const wireLimit = 16 * mebibyte;
/**
 * The most a compressed answer may unpack to. A package record is roughly 400 bytes of JSON (an
 * estimate), so this is about 160,000 of them: 50 projects of 3,200 packages.
 */
const unpackedLimit = 64 * mebibyte;
const tooLarge = (size: string, advice: string) =>
  new InputError(`That PC's evidence is too large to read here: ${size}. ${advice}`);
const fewerProjects = "Monitor fewer projects on that PC.";

/** The text of a paired PC's answer: unpacked when the host compressed it, and never past `limit`. */
export async function peerBody(
  received: Buffer,
  encoding: string | undefined,
  limit = unpackedLimit,
) {
  if (encoding !== "gzip") return received.toString("utf8");
  try {
    return (await promisify(gunzip)(received, { maxOutputLength: limit })).toString("utf8");
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
      ? tooLarge(`it unpacks to more than ${limit / mebibyte} MiB`, fewerProjects)
      : new PeerRequestError("malformed", "The paired PC returned malformed evidence.");
  }
}

type PairAnswer = { token: string; deviceId: string; back?: true | string };

export async function startPeerServer(options: {
  address: string;
  port: number;
  certificate: PeerCertificate;
  snapshot: () => MonitoringSnapshot;
  /** Optional key that changes whenever durable evidence or live scan progress changes, enabling cached unchanged checks. */
  evidenceKey?: () => string;
  /** `back` is the client's own invitation, offered so this PC can read it in return. */
  pair: (
    code: string,
    label: string,
    deviceId: string,
    back?: string,
  ) => PairAnswer | Promise<PairAnswer>;
  authenticate: (token: string) => string | null;
  /** Everything this PC monitors, or the one project named; a refusal is thrown as `RemoteUpdateRefused`. */
  scan: (client: string, projectId?: string) => void;
  revoke: (id: string) => void;
  /** Called with the authenticated client's id; the application checks its permission. */
  updates: {
    /** Throws the host's `RemoteUpdateRefused` for a client not allowed to start updates. */
    checkAllowed(client: string): void;
    start(client: string, items: readonly GlobalToolUpdateRequest[]): Promise<void>;
    startApp(client: string): Promise<void>;
    read(client: string): RemoteUpdateStatus;
    stop(client: string): void;
  };
  /** Snoozes or ignores one of this PC's findings for the authenticated client; throws the host's `RemoteUpdateRefused` when it may not. */
  rule: (client: string, request: CreateFindingRule) => void;
}) {
  if (
    !privateAddress(options.address) ||
    !Number.isInteger(options.port) ||
    options.port < 0 ||
    options.port > 65535
  )
    throw new InputError("Choose a local or Tailscale IPv4 address and a valid port.");
  const lastScan = new Map<string, number>();
  // Cached serialized evidence and digest per client compatibility class so unchanged 30 s polls
  // avoid cloning, validating, serializing, and hashing the full snapshot on every request.
  const evidenceCache = new Map<EvidenceCompat, { key: string; digest: string; json: string }>();
  const server = createServer(
    {
      ...("pfx" in options.certificate
        ? {
            pfx: Buffer.from(options.certificate.pfx, "base64"),
            passphrase: options.certificate.password,
          }
        : { key: options.certificate.key, cert: options.certificate.cert }),
      minVersion: "TLSv1.2",
      maxHeaderSize: 8192,
    },
    async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "application/json");
      response.setHeader("X-Content-Type-Options", "nosniff");
      const reply = (value: unknown, status = 200) => {
        response.writeHead(status).end(JSON.stringify(value));
      };
      if (
        request.headers.origin ||
        request.headers["sec-fetch-site"] ||
        request.headers.host !== `${options.address}:${request.socket.localPort}`
      ) {
        reply({ error: "Forbidden" }, 403);
        return;
      }
      try {
        if (request.url === "/pair" && request.method === "POST") {
          const data = await body(request);
          if (
            typeof data.code !== "string" ||
            typeof data.label !== "string" ||
            typeof data.deviceId !== "string" ||
            data.label.length > 100 ||
            Array.from(data.label).some((char) => char.charCodeAt(0) < 32) ||
            !/^[a-f0-9-]{36}$/.test(data.deviceId) ||
            (data.back !== undefined && (typeof data.back !== "string" || data.back.length > 4096))
          )
            throw new InputError("Invalid pairing identity.");
          reply(await options.pair(data.code, data.label, data.deviceId, data.back));
          return;
        }
        const authorization = request.headers.authorization;
        const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
        const client = options.authenticate(token);
        if (!client) {
          reply({ error: "This pairing is missing or revoked." }, 401);
          return;
        }
        if (request.url === "/evidence" && request.method === "GET") {
          const nonce = request.headers["x-versionstead-nonce"];
          if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce))
            throw new InputError("Invalid evidence nonce.");
          const declared = request.headers[featuresHeader];
          const clientFeatures = typeof declared === "string" ? declared : undefined;
          let snapshotJson: string;
          let digest: string;
          if (options.evidenceKey) {
            const compat = evidenceCompat(clientFeatures);
            const key = options.evidenceKey();
            const cached = evidenceCache.get(compat);
            if (cached && cached.key === key) {
              snapshotJson = cached.json;
              digest = cached.digest;
            } else {
              snapshotJson = JSON.stringify(sharedEvidence(options.snapshot(), clientFeatures));
              digest = createHash("sha256").update(snapshotJson).digest("hex");
              evidenceCache.set(compat, { key, digest, json: snapshotJson });
            }
          } else {
            snapshotJson = JSON.stringify(sharedEvidence(options.snapshot(), clientFeatures));
            digest = createHash("sha256").update(snapshotJson).digest("hex");
          }
          // A reader polls every 30 seconds, and mostly nothing has changed since its last read.
          if (request.headers[haveHeader] === digest) {
            reply({ nonce, unchanged: true });
            return;
          }
          const payload = `{"nonce":${JSON.stringify(nonce)},"snapshot":${snapshotJson}}`;
          // Evidence is the same fields for every package, so it packs to a fraction of its size.
          // Only a reader that asks gets it packed: one from before this reads plain JSON.
          if (/\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""))) {
            const packed = await promisify(gzip)(payload);
            // The length lets the reader refuse an answer it cannot take before downloading it.
            response
              .writeHead(200, { "Content-Encoding": "gzip", "Content-Length": packed.length })
              .end(packed);
          } else response.writeHead(200).end(payload);
          return;
        }
        if (request.url === "/scan" && request.method === "POST") {
          const { projectId } = await body(request);
          if (
            projectId !== undefined &&
            (typeof projectId !== "string" || !projectId || projectId.length > 200)
          )
            throw new InputError("Invalid project.");
          if ((lastScan.get(client) ?? 0) + 10000 > Date.now()) {
            reply({ error: "A scan was requested recently." }, 429);
            return;
          }
          // Before the turn is taken: a request this PC refuses does not delay the next one.
          options.scan(client, projectId);
          lastScan.set(client, Date.now());
          reply({ accepted: true }, 202);
          return;
        }
        if (request.url === "/revoke" && request.method === "POST") {
          await body(request);
          options.revoke(client);
          reply({ accepted: true });
          return;
        }
        if (request.url === "/rules" && request.method === "POST") {
          options.rule(client, decodeCreateFindingRule(await body(request)));
          reply({ accepted: true }, 201);
          return;
        }
        if (request.url === "/updates" && request.method === "POST") {
          // Before the large body: a client without permission cannot make this PC read 512 KiB.
          options.updates.checkAllowed(client);
          const { items } = decodeGlobalToolUpdateBatchRequest(await body(request, 512 * 1024));
          await options.updates.start(client, items);
          reply({ accepted: true }, 202);
          return;
        }
        if (request.url === "/updates/app" && request.method === "POST") {
          options.updates.checkAllowed(client);
          // Nothing in the body is used: this PC installs what its own release feed offers.
          await body(request);
          await options.updates.startApp(client);
          reply({ accepted: true }, 202);
          return;
        }
        if (request.url === "/updates" && request.method === "GET") {
          reply(options.updates.read(client));
          return;
        }
        if (request.url === "/updates/stop" && request.method === "POST") {
          await body(request);
          options.updates.stop(client);
          reply({ accepted: true });
          return;
        }
        reply({ error: "Not found" }, 404);
      } catch (error) {
        if (error instanceof RemoteUpdateRefused) {
          reply({ error: error.message }, error.status);
          return;
        }
        reply(
          { error: "The paired-PC request was rejected. Check the invitation and try again." },
          400,
        );
      }
    },
  );
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.address, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new InputError("The paired-PC host did not start.");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      }),
  };
}

export async function peerRequest(
  origin: string,
  fingerprint: string,
  path:
    | "/pair"
    | "/evidence"
    | "/scan"
    | "/revoke"
    | "/rules"
    | "/updates"
    | "/updates/app"
    | "/updates/stop",
  options: {
    token?: string;
    body?: unknown;
    nonce?: string;
    /** The client's feature marker; the host shapes its evidence by it. */
    features?: string;
    /** The digest of the evidence the reader holds; a host with the same evidence answers "unchanged". */
    have?: string;
    signal?: AbortSignal;
    tunnelPort?: number;
    /** The message for a 404, which an older host gives for a route it does not have. */
    notFound?: string;
  } = {},
): Promise<unknown> {
  const url = new URL(path, peerOrigin(origin));
  if (
    options.tunnelPort !== undefined &&
    (!Number.isInteger(options.tunnelPort) ||
      options.tunnelPort < 1024 ||
      options.tunnelPort > 65535)
  )
    throw new InputError("Invalid SSH tunnel port.");
  if (!/^[a-f0-9]{64}$/.test(fingerprint))
    throw new InputError("Invalid paired-PC certificate fingerprint.");
  const agent = new Agent({ keepAlive: false });
  const signal = AbortSignal.any([
    AbortSignal.timeout(12000),
    ...(options.signal ? [options.signal] : []),
  ]);
  signal.throwIfAborted();
  // Headers and credentials are not written until the certificate pin is verified.
  agent.createConnection = (_tlsOptions, callback) => {
    const socket = connect({
      host: options.tunnelPort ? "127.0.0.1" : url.hostname,
      port: options.tunnelPort ?? Number(url.port || 443),
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
    });
    let settled = false;
    const complete = (error: Error | null) => {
      if (settled) return;
      settled = true;
      callback?.(error, socket);
    };
    const abort = () => socket.destroy(new Error("Paired-PC request stopped."));
    signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => signal.removeEventListener("abort", abort));
    socket.setTimeout(12000, () => socket.destroy(new Error("TLS timeout")));
    socket.once("secureConnect", () => {
      const certificate = socket.getPeerCertificate();
      const actual = certificate.fingerprint256?.replaceAll(":", "").toLowerCase();
      if (actual !== fingerprint) {
        socket.destroy();
        complete(new PeerRequestError("cert-mismatch", "Certificate pin mismatch."));
      } else if (
        Date.parse(certificate.valid_to) < Date.now() ||
        Date.parse(certificate.valid_from) > Date.now()
      ) {
        socket.destroy();
        complete(new PeerRequestError("cert-expired", "Certificate expired or not yet valid."));
      } else complete(null);
    });
    socket.once("error", (error) => complete(error));
    return undefined as unknown as ReturnType<Agent["createConnection"]>;
  };
  try {
    return await new Promise((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          agent,
          method: options.body === undefined ? "GET" : "POST",
          timeout: 12000,
          signal,
          headers: {
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip",
            ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
            ...(options.nonce ? { "X-Versionstead-Nonce": options.nonce } : {}),
            ...(options.features ? { [featuresHeader]: options.features } : {}),
            ...(options.have ? { [haveHeader]: options.have } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          const encoding = response.headers["content-encoding"];
          // A host from before compression sends plain JSON, which a newer one would pack.
          const advice =
            encoding === "gzip"
              ? fewerProjects
              : "Update Versionstead on that PC, which then sends it compressed, or monitor fewer projects there.";
          const declared = Number(response.headers["content-length"]);
          if (declared > wireLimit) {
            // Refused by its declared size, so a retry does not download it again.
            response.destroy();
            reject(
              tooLarge(
                `${Math.ceil(declared / mebibyte)} MiB, and at most ${wireLimit / mebibyte} MiB can be read`,
                advice,
              ),
            );
            return;
          }
          response.on("data", (chunk) => {
            size += chunk.length;
            if (size > wireLimit) {
              response.destroy();
              reject(tooLarge(`more than ${wireLimit / mebibyte} MiB`, advice));
            } else chunks.push(Buffer.from(chunk));
          });
          response.on("error", reject);
          response.on("end", () => {
            if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
              const kind: PeerErrorKind =
                response.statusCode === 401
                  ? "unauthorized"
                  : response.statusCode === 404
                    ? "not-found"
                    : response.statusCode === 429
                      ? "rate-limited"
                      : "rejected";
              // It answered, so it is not unavailable: each cause has one message, whatever was asked.
              const refused = "The paired PC answered but did not accept the request.";
              reject(
                new PeerRequestError(
                  kind,
                  response.statusCode === 401
                    ? "The paired PC revoked or removed this PC's access. Create a pairing link there and add it here."
                    : response.statusCode === 404 && options.notFound !== undefined
                      ? options.notFound
                      : path === "/pair" && response.statusCode === 400
                        ? // That PC does not tell a stranger which it was.
                          "That PC did not accept the pairing link. A link works once and for five minutes, and a PC lists at most 16 paired PCs. Create a new link there."
                        : path === "/rules" ||
                            path === "/updates" ||
                            path.startsWith("/updates/") ||
                            // A scan of one project that the host no longer monitors.
                            (path === "/scan" && response.statusCode === 409)
                          ? (hostError(chunks) ?? refused)
                          : // The listener's per-client scan cooldown; the PC itself is reachable and paired.
                            response.statusCode === 429
                            ? "This PC was asked to scan recently. Try again in a minute."
                            : refused,
                ),
              );
              return;
            }
            peerBody(Buffer.concat(chunks), encoding).then((text) => {
              try {
                resolve(JSON.parse(text));
              } catch {
                reject(
                  new PeerRequestError("malformed", "The paired PC returned malformed evidence."),
                );
              }
            }, reject);
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Timeout")));
      req.on("error", (error) =>
        reject(
          error instanceof PeerRequestError
            ? new PeerRequestError(
                error.kind,
                "Could not reach the paired PC or verify its certificate. Check its network route, firewall, and pairing.",
              )
            : new PeerRequestError(
                // A refused tunnel port is this PC's own end of the SSH connection.
                (error as NodeJS.ErrnoException).code === "ECONNREFUSED" && !options.tunnelPort
                  ? "refused"
                  : "transient",
                "Could not reach the paired PC or verify its certificate. Check its network route, firewall, and pairing.",
              ),
        ),
      );
      req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
    });
  } finally {
    agent.destroy();
  }
}

/** The owner-facing reason a host gave, as plain text; it crossed the network, so it is untrusted. */
function hostError(chunks: Buffer[]) {
  try {
    const { error } = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    return typeof error === "string" ? plainMessage(error, 300) : null;
  } catch {
    return null;
  }
}
