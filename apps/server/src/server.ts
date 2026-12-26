import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeStatus } from "@versionstead/contracts/status";
import {
  AddProject,
  CheckFolder,
  CheckPackage,
  decodePackageCheck,
  decodeFolderCheck,
  decodeFoundProjects,
  FindProjects,
  AcknowledgeNotificationSummary,
  CancelScan,
  ChangeProject,
  ChangeSettings,
  ChangeGlobalToolSources,
  CreateFindingRule,
  RemoveFindingRules,
  RequestScan,
  decodeDiagnostics,
  decodeFindingRule,
  decodeMonitoringSnapshot,
  decodeDevice,
  decodeMonitoringSettings,
  RenameDevice,
  decodeProject,
} from "@versionstead/contracts/monitoring";
import { InputError, type MonitoringCoordinator } from "./monitoring.ts";
import { findProjects } from "./adapters/find-projects.ts";
import { getStatus } from "./status.ts";
import { damagedWhileRunning, isDamaged } from "./storage.ts";
import { ApplicationService } from "./application.ts";
import { inQuietHours } from "./notification-policy.ts";
import { recordEvents } from "./events.ts";
import type { CoordinatorLogger } from "./logger.ts";
import { readWebFile, responseHeaders } from "./web-files.ts";
import {
  ChangeOutbound,
  ConnectProvider,
  ChangeProvider,
  SelectRepository,
  ChangeApplicationPreferences,
  ChangeSharing,
  PairComputer,
  ChangeClientUpdates,
  ChangeComputer,
  ChangeComputerAddress,
  CreateInvitation,
  decodeSshHostList,
  ComputerAction,
  ProviderKind,
  decodeApplicationSnapshot,
  decodePairedComputer,
  decodeRemovedComputer,
  decodeComputerSnapshot,
  decodeRepositoryList,
  decodeFoundRepository,
  FindRepository,
  decodeInvitation,
} from "@versionstead/contracts/application";
import {
  GlobalToolUpdateBatch,
  GlobalToolUpdateBatchRequest,
  RemoteAppUpdate,
  RemoteUpdateResult,
  decodeRemoteUpdateDelivery,
} from "@versionstead/contracts/global-tool-updates";

/** RFC 9110 §13.1.2 `If-None-Match` weak comparison (`*`, weak `W/` tags, comma-separated tag lists). */
export function matchesIfNoneMatch(
  ifNoneMatch: string | string[] | undefined,
  etag: string | undefined,
): boolean {
  if (ifNoneMatch === undefined || etag === undefined) return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  const target = etag.trim().replace(/^W\//i, "");
  if (target.length === 0) return false;
  if (header.trim() === "*") return true;
  for (const [, tag] of header.matchAll(/(?:^|,)[ \t]*(?:W\/)?("[^"]*")[ \t]*(?=,|$)/gi)) {
    if (tag === target) return true;
  }
  return false;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
async function readJson(request: IncomingMessage, limit = 32 * 1024): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Send application/json");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      request.resume();
      throw new HttpError(413, "Request is too large");
    }
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}
function sameToken(value: string | undefined, expected: string | undefined): boolean {
  if (!value || !expected || value.length > 128) return false;
  const candidate = Buffer.from(value);
  const token = Buffer.from(expected);
  return candidate.length === token.length && timingSafeEqual(candidate, token);
}
function authenticateBearer(request: IncomingMessage, token: string | undefined): boolean {
  const authorization = request.headers.authorization;
  return Boolean(authorization?.startsWith("Bearer ") && sameToken(authorization.slice(7), token));
}
function authenticate(
  request: IncomingMessage,
  token: string | undefined,
  sessionToken: string | undefined,
): boolean {
  if (authenticateBearer(request, token)) return true;
  const cookie = request.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("versionstead_session="))
    ?.slice("versionstead_session=".length);
  return sameToken(cookie, sessionToken);
}
function decode<S extends Schema.ConstraintDecoder<unknown>>(schema: S, body: unknown): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema)(body);
  } catch {
    throw new HttpError(400, "Invalid request fields");
  }
}

export async function startServer(
  options: {
    port?: number;
    webRoot?: string;
    monitoring?: MonitoringCoordinator;
    authToken?: string;
    devOrigin?: string;
    onShutdown?: () => void;
    application?: ApplicationService;
    logger?: CoordinatorLogger;
  } = {},
) {
  if (options.monitoring && !/^[A-Za-z0-9_-]{43}$/.test(options.authToken ?? "")) {
    throw new Error("Monitoring requires a private local capability");
  }
  const application =
    options.application ??
    (options.monitoring ? await ApplicationService.create(options.monitoring) : null);
  // Browser cookies hold a distinct per-server session secret rather than the raw coordinator capability.
  const sessionToken = options.authToken ? randomBytes(32).toString("base64url") : undefined;
  if (sessionToken) options.logger?.addSecret(sessionToken);
  const MAX_SSE_CLIENTS = 16;
  const SSE_DURABLE_COALESCE_MS = 25;
  const SSE_PROGRESS_THROTTLE_MS = 500;
  const sseClients = new Set<ServerResponse>();
  let pendingDurable = { monitoring: false, application: false };
  let pendingProgress = false;
  let flushDurableTimer: ReturnType<typeof setTimeout> | null = null;
  let flushProgressTimer: ReturnType<typeof setTimeout> | null = null;
  const writeSse = (frame: string) => {
    for (const client of sseClients) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      client.write(frame);
    }
  };
  const scheduleSse = (kind: "monitoring" | "progress" | "application") => {
    if (closing || sseClients.size === 0) return;
    if (kind === "progress") {
      // Progress ticks are throttled separately so busy scans do not flood clients with reads.
      if (pendingDurable.monitoring) return;
      pendingProgress = true;
      if (flushProgressTimer) return;
      flushProgressTimer = setTimeout(() => {
        flushProgressTimer = null;
        if (!pendingProgress || closing || sseClients.size === 0) {
          pendingProgress = false;
          return;
        }
        pendingProgress = false;
        const revision = options.monitoring?.revision ?? null;
        writeSse(`event: progress\ndata: ${JSON.stringify({ revision })}\n\n`);
      }, SSE_PROGRESS_THROTTLE_MS);
      flushProgressTimer.unref();
      return;
    }
    pendingDurable[kind] = true;
    if (kind === "monitoring") {
      // A durable monitoring update already causes clients to read fresh progress too.
      pendingProgress = false;
      if (flushProgressTimer) {
        clearTimeout(flushProgressTimer);
        flushProgressTimer = null;
      }
    }
    if (flushDurableTimer) return;
    flushDurableTimer = setTimeout(() => {
      flushDurableTimer = null;
      const batch = pendingDurable;
      pendingDurable = { monitoring: false, application: false };
      if (closing || sseClients.size === 0) return;
      const revision = options.monitoring?.revision ?? null;
      let frames = "";
      if (batch.monitoring) {
        frames += `event: monitoring\ndata: ${JSON.stringify({ revision })}\n\n`;
      }
      if (batch.application) {
        frames += `event: application\ndata: {}\n\n`;
      }
      if (frames) writeSse(frames);
    }, SSE_DURABLE_COALESCE_MS);
    flushDurableTimer.unref();
  };
  const unsubMonitoring = options.monitoring?.subscribe((kind) => scheduleSse(kind));
  const unsubApplication = application?.subscribe(() => scheduleSse("application"));
  const stopEvents =
    options.logger && options.monitoring && application
      ? recordEvents(options.logger, options.monitoring, application)
      : undefined;
  const sseKeepalive = setInterval(() => {
    if (!closing && sseClients.size > 0) writeSse(": keepalive\n\n");
  }, 20_000);
  sseKeepalive.unref();
  const stopSse = () => {
    clearInterval(sseKeepalive);
    if (flushDurableTimer) {
      clearTimeout(flushDurableTimer);
      flushDurableTimer = null;
    }
    if (flushProgressTimer) {
      clearTimeout(flushProgressTimer);
      flushProgressTimer = null;
    }
    pendingDurable = { monitoring: false, application: false };
    pendingProgress = false;
    unsubMonitoring?.();
    unsubApplication?.();
    stopEvents?.();
    for (const client of sseClients) {
      if (!client.destroyed && !client.writableEnded) client.end();
    }
    sseClients.clear();
  };
  let localOrigin = "";
  let localHost = "";
  let closing = false;
  const server = createServer({ maxHeaderSize: 16 * 1024 }, async (request, response) => {
    response.on("error", () => {});
    // Close keep-alive sockets immediately once any in-flight response finishes during shutdown.
    response.once("finish", () => {
      if (closing) server.closeIdleConnections();
    });
    const json = (value: unknown, status = 200) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : JSON.stringify(value));
    };
    try {
      for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value);
      const origin = localOrigin;
      if (!origin) {
        response.writeHead(503).end("Service unavailable");
        return;
      }
      const requestOrigin = request.headers.origin;
      // A browser says where a request came from. Only this page itself (same-origin) or the owner
      // opening the address (none) may ask: a page on another local port is "same-site", and the
      // browser sends it the session cookie. Clients that send no such header are not browsers.
      const fetchSite = request.headers["sec-fetch-site"];
      if (
        request.headers.host !== localHost ||
        (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") ||
        (requestOrigin && requestOrigin !== origin && requestOrigin !== options.devOrigin)
      ) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      let path: string;
      try {
        path = decodeURIComponent(new URL(request.url ?? "/", origin).pathname);
      } catch {
        throw new HttpError(400, "Invalid path");
      }
      if (path === "/api/status") {
        if (request.method !== "GET" && request.method !== "HEAD")
          throw new HttpError(405, "Method not allowed");
        const status = await Effect.runPromise(getStatus);
        json(
          options.monitoring
            ? decodeStatus({
                ...status,
                capabilities: {
                  inventory: true,
                  updates: true,
                  vulnerabilities: true,
                  remoteAgents: true,
                },
              })
            : status,
        );
        return;
      }
      if (path.startsWith("/api/") && options.monitoring) {
        const coordinator = options.monitoring;
        if (path === "/api/session" && request.method === "POST") {
          const body = decode(Schema.Struct({ token: Schema.String }), await readJson(request));
          if (!sameToken(body.token, options.authToken))
            throw new HttpError(401, "Access code is invalid");
          response.setHeader(
            "Set-Cookie",
            `versionstead_session=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
          );
          json({ accepted: true });
          return;
        }
        if (!authenticate(request, options.authToken, sessionToken))
          throw new HttpError(401, "Enter the owner access code to connect");
        if (path === "/api/events") {
          if (request.method !== "GET") throw new HttpError(405, "Method not allowed");
          if (closing || sseClients.size >= MAX_SSE_CLIENTS) {
            throw new HttpError(503, "Live event stream is unavailable");
          }
          request.socket.setTimeout(0);
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
          sseClients.add(response);
          const detach = () => {
            sseClients.delete(response);
          };
          request.once("close", detach);
          response.once("close", detach);
          response.once("error", detach);
          response.write(
            `event: ready\ndata: ${JSON.stringify({ revision: coordinator.revision })}\n\n`,
          );
          return;
        }
        if (application && path.startsWith("/api/application")) {
          if (
            path === "/api/application" &&
            (request.method === "GET" || request.method === "HEAD")
          ) {
            const body = JSON.stringify(
              decodeApplicationSnapshot(await application.readSnapshot()),
            );
            const tag = `"${createHash("sha256").update(body).digest("hex").slice(0, 24)}"`;
            if (matchesIfNoneMatch(request.headers["if-none-match"], tag)) {
              response.writeHead(304, { ETag: tag }).end();
              return;
            }
            response.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              ETag: tag,
            });
            response.end(request.method === "HEAD" ? undefined : body);
            return;
          }
          if (path === "/api/application/preferences" && request.method === "PATCH") {
            json(
              decodeApplicationSnapshot(
                await application.changePreferences(
                  decode(ChangeApplicationPreferences, await readJson(request)),
                ),
              ),
            );
            return;
          }
          if (path === "/api/application/outbound" && request.method === "POST") {
            const input = decode(ChangeOutbound, await readJson(request));
            json(decodeApplicationSnapshot(await application.changeOutbound(input.address)));
            return;
          }
          if (path === "/api/application/discover" && request.method === "POST") {
            decode(Schema.Struct({}), await readJson(request));
            json(decodeApplicationSnapshot(await application.discover(true)));
            return;
          }
          if (path === "/api/application/providers/connect" && request.method === "POST") {
            const input = decode(ConnectProvider, await readJson(request));
            json(
              decodeApplicationSnapshot(
                await application.connectProvider(
                  input.kind,
                  input.token,
                  input.useCli,
                  input.slot,
                ),
              ),
            );
            return;
          }
          if (path === "/api/application/providers" && request.method === "PATCH") {
            const input = decode(ChangeProvider, await readJson(request));
            json(
              decodeApplicationSnapshot(
                await application.changeProvider(
                  input.kind,
                  input.enabled,
                  input.disconnect,
                  input.slot,
                ),
              ),
            );
            return;
          }
          // A trailing /2 names the provider's second account.
          const listed = /^\/api\/application\/repositories\/(github|gitlab)(\/2)?$/.exec(path);
          if (listed && request.method === "GET") {
            json(
              decodeRepositoryList(
                await application.repositories(
                  decode(ProviderKind, listed[1]),
                  listed[2] ? 2 : undefined,
                ),
              ),
            );
            return;
          }
          if (path === "/api/application/repositories/find" && request.method === "POST") {
            const input = decode(FindRepository, await readJson(request));
            json(
              decodeFoundRepository(
                await application.findRepository(input.kind, input.name, input.slot),
              ),
            );
            return;
          }
          if (path === "/api/application/repositories" && request.method === "POST") {
            const input = decode(SelectRepository, await readJson(request));
            json(
              decodeProject(
                await application.selectRepository(
                  input.kind,
                  input.repositoryId,
                  input.ref,
                  input.mode,
                  input.directory,
                  input.slot,
                ),
              ),
              201,
            );
            return;
          }
          if (path === "/api/application/connections-lost" && request.method === "POST") {
            decode(Schema.Struct({}), await readJson(request));
            json(decodeApplicationSnapshot(application.acknowledgeLostConnections()));
            return;
          }
          if (path === "/api/application/update" && request.method === "POST") {
            decode(Schema.Struct({}), await readJson(request));
            json(decodeApplicationSnapshot(await application.checkUpdate()));
            return;
          }
          if (path === "/api/application/sharing" && request.method === "PATCH") {
            const input = decode(ChangeSharing, await readJson(request));
            json(
              decodeApplicationSnapshot(
                await application.changeSharing(input.enabled, input.address, input.port),
              ),
            );
            return;
          }
          if (path === "/api/application/invitation" && request.method === "POST") {
            const input = decode(CreateInvitation, await readJson(request));
            json(decodeInvitation(application.createInvitation(input.mutual)));
            return;
          }
          if (path === "/api/application/ssh-hosts" && request.method === "GET") {
            json(decodeSshHostList(await application.sshHosts()));
            return;
          }
          const permission = /^\/api\/application\/clients\/(updates|triage)$/.exec(path)?.[1];
          if (permission && request.method === "PATCH") {
            const input = decode(ChangeClientUpdates, await readJson(request));
            json(
              decodeApplicationSnapshot(
                permission === "updates"
                  ? application.changeClientUpdates(input.id, input.allowed)
                  : application.changeClientTriage(input.id, input.allowed),
              ),
            );
            return;
          }
          const rulesOf = /^\/api\/application\/computers\/([a-f0-9-]{36})\/rules$/.exec(path)?.[1];
          if (rulesOf && request.method === "POST") {
            const input = decode(CreateFindingRule, await readJson(request));
            json(decodeApplicationSnapshot(await application.ruleComputer(rulesOf, input)));
            return;
          }
          if (path === "/api/application/computers/enabled" && request.method === "PATCH") {
            const input = decode(ChangeComputer, await readJson(request));
            json(
              decodeApplicationSnapshot(await application.changeComputer(input.id, input.enabled)),
            );
            return;
          }
          if (path === "/api/application/computers/address" && request.method === "PATCH") {
            const input = decode(ChangeComputerAddress, await readJson(request));
            json(
              decodeApplicationSnapshot(
                await application.changeComputerAddress(input.id, input.address),
              ),
            );
            return;
          }
          if (path === "/api/application/computers" && request.method === "POST") {
            const input = decode(PairComputer, await readJson(request));
            json(
              decodePairedComputer(
                await application.pairComputer(input.invitation, input.ssh, input.back),
              ),
            );
            return;
          }
          // The polled application read leaves out each PC's received evidence; this is where it is read.
          const evidenceOf = /^\/api\/application\/computers\/([^/]+)\/snapshot$/.exec(path)?.[1];
          if (evidenceOf && request.method === "GET") {
            if (!/^[a-f0-9-]{36}$/.test(evidenceOf))
              throw new HttpError(400, "Invalid computer identity");
            const evidence = application.computerSnapshot(evidenceOf);
            if (!evidence) throw new HttpError(404, "This PC is no longer connected.");
            json(decodeComputerSnapshot(evidence));
            return;
          }
          const updates =
            /^\/api\/application\/computers\/([a-f0-9-]{36})\/updates(?:\/(app|stop))?$/.exec(path);
          if (updates && request.method === "GET" && !updates[2]) {
            json(await application.computerUpdates(updates[1]!));
            return;
          }
          if (updates && request.method === "POST") {
            if (updates[2]) {
              decode(Schema.Struct({}), await readJson(request));
              await (updates[2] === "app"
                ? application.startComputerAppUpdate(updates[1]!)
                : application.stopComputerUpdates(updates[1]!));
            } else {
              const input = decode(
                GlobalToolUpdateBatchRequest,
                await readJson(request, 512 * 1024),
              );
              await application.startComputerUpdates(updates[1]!, input.items);
            }
            json({ accepted: true });
            return;
          }
          const action = /^\/api\/application\/computers\/(refresh|scan|remove|revoke)$/.exec(
            path,
          )?.[1];
          if (action && request.method === "POST") {
            const input = decode(ComputerAction, await readJson(request));
            if (!/^[a-f0-9-]{36}$/.test(input.id))
              throw new HttpError(400, "Invalid computer identity");
            if (action === "revoke") {
              application.revokeClient(input.id);
              json(decodeApplicationSnapshot(application.snapshot()));
            } else {
              // A removal also says whether the other PC was told; the decoder keeps that field.
              const result = decodeRemovedComputer(
                await (action === "refresh"
                  ? application.refreshComputer(input.id)
                  : action === "scan"
                    ? application.scanComputer(input.id, input.projectId)
                    : application.removeComputer(input.id)),
              );
              // A refresh records why it failed instead of throwing; whoever asked for it is told.
              const failed = result.computers.find((computer) => computer.id === input.id)?.error;
              if (action === "refresh" && failed) throw new HttpError(400, failed);
              json(result);
            }
            return;
          }
          throw new HttpError(404, "Application route not found");
        }
        // The coordinator validates both reads; the snapshot's stable part is cached per revision.
        if (path === "/api/monitoring" && (request.method === "GET" || request.method === "HEAD")) {
          const tag = `"${coordinator.revision}"`;
          if (matchesIfNoneMatch(request.headers["if-none-match"], tag)) {
            response.writeHead(304, { ETag: tag }).end();
            return;
          }
          const body = coordinator.snapshotJson();
          response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ETag: tag });
          response.end(request.method === "HEAD" ? undefined : body);
          return;
        }
        if (
          path === "/api/monitoring/progress" &&
          (request.method === "GET" || request.method === "HEAD")
        ) {
          const progress = coordinator.progressSnapshot();
          const version = application?.offeredRelease() ?? null;
          json({
            ...progress,
            appRelease: version && {
              version,
              quiet: inQuietHours(progress.settings?.quietHours ?? null, new Date()),
            },
          });
          return;
        }
        if (path === "/api/diagnostics" && request.method === "GET") {
          json(decodeDiagnostics(coordinator.diagnostics()));
          return;
        }
        if (path === "/api/projects" && request.method === "POST") {
          const body = decode(AddProject, await readJson(request));
          if (body.path.length > 4096 || body.path.includes("\0"))
            throw new HttpError(400, "Invalid project path");
          json(decodeProject(await coordinator.addProject(body)), 201);
          return;
        }
        // One read of a folder for whoever holds the owner's access code; nothing of it is kept.
        if (path === "/api/folder-checks" && request.method === "POST") {
          const body = decode(CheckFolder, await readJson(request));
          if (body.path.includes("\0")) throw new HttpError(400, "Invalid folder path");
          json(decodeFolderCheck(await coordinator.checkFolder(body.path)));
          return;
        }
        if (path === "/api/package-checks" && request.method === "POST") {
          const body = decode(CheckPackage, await readJson(request));
          json(decodePackageCheck(await coordinator.checkPackage(body.name, body.version)));
          return;
        }
        // Reads folder names for the owner to choose from; a POST keeps the path out of the address.
        if (path === "/api/projects/find" && request.method === "POST") {
          const body = decode(FindProjects, await readJson(request));
          json(decodeFoundProjects(await findProjects(body.path)));
          return;
        }
        const projectId = /^\/api\/projects\/([a-zA-Z0-9-]{1,100})$/.exec(path)?.[1];
        if (projectId && request.method === "PATCH") {
          json(
            decodeProject(
              coordinator.changeProject(projectId, decode(ChangeProject, await readJson(request))),
            ),
          );
          return;
        }
        if (projectId && request.method === "DELETE") {
          coordinator.removeProject(projectId);
          json({ accepted: true });
          return;
        }
        if (path === "/api/scans" && request.method === "POST") {
          const body = decode(RequestScan, await readJson(request));
          coordinator.requestScan({
            target: body.target,
            ...(body.projectId === undefined ? {} : { projectId: body.projectId }),
          });
          json({ accepted: true }, 202);
          return;
        }
        if (path === "/api/scans/cancel" && request.method === "POST") {
          coordinator.cancelScan(decode(CancelScan, await readJson(request)).scanId);
          json({ accepted: true });
          return;
        }
        if (path === "/api/device" && request.method === "PATCH") {
          const body = decode(RenameDevice, await readJson(request));
          json(decodeDevice(coordinator.renameDevice(body.label)));
          return;
        }
        if (path === "/api/settings" && request.method === "PATCH") {
          const body = decode(ChangeSettings, await readJson(request));
          json(
            decodeMonitoringSettings(
              coordinator.changeSettings({
                ...(body.paused === undefined ? {} : { paused: body.paused }),
                ...(body.pcIntervalMinutes === undefined
                  ? {}
                  : { pcIntervalMinutes: body.pcIntervalMinutes }),
                ...(body.projectIntervalMinutes === undefined
                  ? {}
                  : { projectIntervalMinutes: body.projectIntervalMinutes }),
                ...(body.notifyNewFindings === undefined
                  ? {}
                  : { notifyNewFindings: body.notifyNewFindings }),
                ...(body.releaseCooldownDays === undefined
                  ? {}
                  : { releaseCooldownDays: body.releaseCooldownDays }),
                ...(body.useDepsDev === undefined ? {} : { useDepsDev: body.useDepsDev }),
                ...(body.notificationScope === undefined
                  ? {}
                  : { notificationScope: body.notificationScope }),
                ...(body.notifyWatchOnly === undefined
                  ? {}
                  : { notifyWatchOnly: body.notifyWatchOnly }),
                ...(body.notifyEndOfLife === undefined
                  ? {}
                  : { notifyEndOfLife: body.notifyEndOfLife }),
                ...(body.quietHours === undefined ? {} : { quietHours: body.quietHours }),
                ...(body.digestAt === undefined ? {} : { digestAt: body.digestAt }),
                ...(body.reviewedAt === undefined ? {} : { reviewedAt: body.reviewedAt }),
              }),
            ),
          );
          return;
        }
        if (application && path === "/api/remote-updates/next" && request.method === "GET") {
          if (!authenticateBearer(request, options.authToken))
            throw new HttpError(403, "This route requires the local bearer capability");
          const controller = new AbortController();
          const abort = () => controller.abort();
          request.once("close", abort);
          try {
            // The desktop app names itself, so one that relaunched is told from the one before.
            const named = request.headers["x-versionstead-app"];
            const delivery = await application.remoteUpdates.next(
              controller.signal,
              typeof named === "string" && /^[0-9a-f-]{36}$/.test(named) ? named : undefined,
            );
            if (delivery === null) response.writeHead(204).end();
            else json(decodeRemoteUpdateDelivery(delivery));
          } finally {
            request.off("close", abort);
          }
          return;
        }
        if (application && path === "/api/remote-updates/result" && request.method === "POST") {
          if (!authenticateBearer(request, options.authToken))
            throw new HttpError(403, "This route requires the local bearer capability");
          application.remoteUpdates.result(decode(RemoteUpdateResult, await readJson(request)));
          json({ accepted: true });
          return;
        }
        if (application && path === "/api/remote-updates/progress" && request.method === "POST") {
          if (!authenticateBearer(request, options.authToken))
            throw new HttpError(403, "This route requires the local bearer capability");
          application.remoteUpdates.progress(
            decode(GlobalToolUpdateBatch, await readJson(request, 2 * 1024 * 1024)),
          );
          json({ accepted: true });
          return;
        }
        if (application && path === "/api/remote-updates/app" && request.method === "POST") {
          if (!authenticateBearer(request, options.authToken))
            throw new HttpError(403, "This route requires the local bearer capability");
          application.remoteUpdates.reportApp(decode(RemoteAppUpdate, await readJson(request)));
          json({ accepted: true });
          return;
        }
        if (path === "/api/global-tools/sources" && request.method === "POST") {
          const body = decode(ChangeGlobalToolSources, await readJson(request));
          json(decodeMonitoringSnapshot(await coordinator.changeGlobalToolSources(body.sources)));
          return;
        }
        if (path === "/api/notifications/summary/ack" && request.method === "POST") {
          const body = decode(AcknowledgeNotificationSummary, await readJson(request));
          if (!/^[a-zA-Z0-9-]{1,100}$/.test(body.summaryId))
            throw new HttpError(400, "Invalid notification summary identity");
          // The desktop showed this summary: the notification address gets it too, read before the
          // receipt below takes it off offer.
          void application?.deliverOutbound().catch(() => {});
          coordinator.acknowledgeNotificationSummary(body.summaryId);
          json({ accepted: true });
          return;
        }
        const notificationId = /^\/api\/notifications\/([a-zA-Z0-9-]{1,100})\/ack$/.exec(path)?.[1];
        if (notificationId && request.method === "POST") {
          decode(Schema.Struct({}), await readJson(request));
          coordinator.acknowledgeNotification(notificationId);
          json({ accepted: true });
          return;
        }
        if (path === "/api/findings/rules" && request.method === "POST") {
          const body = decode(CreateFindingRule, await readJson(request));
          json(decodeFindingRule(coordinator.addFindingRule(body)), 201);
          return;
        }
        if (path === "/api/findings/rules" && request.method === "DELETE") {
          coordinator.removeFindingRules(decode(RemoveFindingRules, await readJson(request)).ids);
          json({ accepted: true });
          return;
        }
        const ruleId = /^\/api\/findings\/rules\/([^/]+)$/.exec(path)?.[1];
        if (ruleId && request.method === "DELETE") {
          if (!/^[a-zA-Z0-9-]{1,100}$/.test(ruleId))
            throw new HttpError(400, "Invalid rule identity");
          coordinator.removeFindingRule(ruleId);
          json({ accepted: true });
          return;
        }
        if (path === "/api/shutdown" && request.method === "POST" && options.onShutdown) {
          if (!authenticateBearer(request, options.authToken))
            throw new HttpError(403, "This route requires the local bearer capability");
          decode(Schema.Struct({}), await readJson(request));
          json({ accepted: true });
          setImmediate(options.onShutdown);
          return;
        }
        throw new HttpError(404, "API route not found");
      }
      if (request.method !== "GET" && request.method !== "HEAD")
        throw new HttpError(405, "Method not allowed");
      const found = await readWebFile(options.webRoot, path);
      if (!found) throw new HttpError(404, "Not found");
      response.writeHead(200, {
        "Content-Type": found.contentType,
        // Only Vite content-hashed assets under /assets/ (not unhashed public files like theme-boot.js
        // or icon.svg) may be cached immutably, because a changed hashed file always gets a new name.
        ...(/^\/assets\/.+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/.test(path)
          ? { "Cache-Control": "public, max-age=31536000, immutable" }
          : {}),
      });
      response.end(request.method === "HEAD" ? undefined : found.content);
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof HttpError) json({ error: error.message }, error.status);
      else if (error instanceof InputError) json({ error: error.message }, 400);
      else if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        json({ error: "Build the web app with pnpm build first." }, 404);
      else if (isDamaged(error)) {
        options.logger?.error("http.database_damaged", error, { method: request.method ?? "GET" });
        json({ error: damagedWhileRunning }, 500);
      } else {
        options.logger?.error("http.unexpected_error", error, { method: request.method ?? "GET" });
        json(
          { error: "The local operation could not complete. Check scan evidence and retry." },
          500,
        );
      }
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 4318, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (failure) {
    stopSse();
    await application?.close();
    throw failure;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const bound = new URL(`http://127.0.0.1:${address.port}`);
  localOrigin = bound.origin;
  localHost = bound.host;
  application?.setLocalOrigin(localOrigin);
  return {
    origin: localOrigin,
    close: async () => {
      closing = true;
      stopSse();
      // Release any active /api/remote-updates/next long-poll before closing so shutdown never stalls.
      application?.remoteUpdates.close();
      await new Promise<void>((resolve, reject) => {
        const forceClose = setTimeout(() => server.closeAllConnections(), 2_000);
        forceClose.unref();
        server.close((error) => {
          clearTimeout(forceClose);
          if (error) reject(error);
          else resolve();
        });
        server.closeIdleConnections();
      });
      await application?.close();
    },
  };
}
