import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { InputError } from "./projects.ts";

const MAX_REDIRECTS = 3;
const MAX_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const TRANSIENT_RETRY_DELAY_MS = 300;
const OVERALL_TIMEOUT_MS = 25_000;
const PER_ATTEMPT_TIMEOUT_MS = 12_000;
const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

// Per-fetcher cooldown map keyed by `${origin}:${credentialScope}` so anonymous requests never block
// authenticated API calls and custom test fetchers stay isolated.
const cooldownsByFetcher = new WeakMap<typeof fetch, Map<string, number>>();

function cooldownMap(fetcher: typeof fetch): Map<string, number> {
  let map = cooldownsByFetcher.get(fetcher);
  if (!map) {
    map = new Map();
    cooldownsByFetcher.set(fetcher, map);
  }
  return map;
}

function credentialScope(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization" && value) {
      return createHash("sha256").update(value).digest("hex").slice(0, 16);
    }
  }
  return "anon";
}

/** Clears cached per-origin rate-limit cooldowns for a fetcher (defaults to global fetch). */
export function clearSourceRateLimits(fetcher: typeof fetch = fetch): void {
  cooldownsByFetcher.get(fetcher)?.clear();
}

/** Structured remote HTTP error that preserves `InputError` compatibility while exposing status & rate-limit details. */
export class SourceHttpError extends InputError {
  readonly httpStatus: number;
  readonly rateLimited: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    httpStatus: number,
    message: string,
    options: { rateLimited?: boolean; retryAfterMs?: number | null } = {},
  ) {
    super(message);
    this.httpStatus = httpStatus;
    this.rateLimited = options.rateLimited === true;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

/** Parses HTTP `Retry-After` or `X-RateLimit-Reset` headers into a bounded cooldown duration in ms. */
export function parseRetryAfterMs(headers: Headers, now: number = Date.now()): number | null {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, Number(retryAfter) * 1_000));
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, parsedDate - now));
    }
  }
  const reset = headers.get("x-ratelimit-reset")?.trim();
  if (reset && /^\d+$/.test(reset)) {
    const resetMs = Number(reset) * 1_000;
    if (resetMs > now) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, resetMs - now));
    }
  }
  return null;
}

function isRateLimitResponse(status: number, headers: Headers): boolean {
  if (status === 429) return true;
  if (status === 503 && headers.has("retry-after")) return true;
  if (status !== 403) return false;
  const remaining = headers.get("x-ratelimit-remaining")?.trim();
  return remaining === "0" || headers.has("retry-after");
}

export interface SourceResponse {
  status: number;
  body: string | null;
  etag: string | null;
  link: string | null;
  notModified: boolean;
}

export interface ReadSourceOptions {
  headers?: Record<string, string>;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  limit?: number;
  missing?: boolean;
  etag?: string;
}

/**
 * Fetches a remote source URL with bounded same-origin redirects, per-(origin, credential) rate-limit
 * cooldowns, single retry on transient 502/503/504 responses (without Retry-After), and optional
 * `If-None-Match` ETag handling.
 */
export async function readSourceResponse(
  url: string,
  options: ReadSourceOptions = {},
): Promise<SourceResponse> {
  const fetcher = options.fetcher ?? fetch;
  const initialUrl = new URL(url);
  const requestHeaders: Record<string, string> = {
    ...(options.headers ?? {}),
    ...(options.etag ? { "If-None-Match": options.etag } : {}),
  };
  const cooldownKey = `${initialUrl.origin}:${credentialScope(requestHeaders)}`;
  const cooldowns = cooldownMap(fetcher);
  const blockedUntil = cooldowns.get(cooldownKey);
  if (blockedUntil !== undefined) {
    const remaining = blockedUntil - Date.now();
    if (remaining > 0) {
      throw new SourceHttpError(429, "The provider rate limit was reached. Retry later.", {
        rateLimited: true,
        retryAfterMs: remaining,
      });
    }
    cooldowns.delete(cooldownKey);
  }

  // Bound total elapsed time across redirects and retries so one call cannot stretch indefinitely.
  const overallSignal = AbortSignal.any([
    AbortSignal.timeout(OVERALL_TIMEOUT_MS),
    ...(options.signal ? [options.signal] : []),
  ]);

  for (let attempt = 0; attempt < 2; attempt++) {
    let currentUrl = initialUrl;
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const signal = AbortSignal.any([AbortSignal.timeout(PER_ATTEMPT_TIMEOUT_MS), overallSignal]);
      response = await fetcher(currentUrl.toString(), {
        ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
        redirect: "manual",
        signal,
      });
      if (!REDIRECT_STATUSES.has(response.status)) break;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || hop === MAX_REDIRECTS) {
        throw new SourceHttpError(response.status, "The remote source is unavailable.");
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new SourceHttpError(response.status, "The remote source is unavailable.");
      }
      // Never forward credentials or follow redirects across origins (or downgrade scheme).
      if (nextUrl.origin !== initialUrl.origin) {
        throw new SourceHttpError(
          response.status,
          "The remote source redirected to an unsupported location.",
        );
      }
      currentUrl = nextUrl;
    }

    if (!response) throw new SourceHttpError(502, "The remote source is unavailable.");

    const etag = response.headers.get("etag");
    const link = response.headers.get("link");

    if (response.status === 304) {
      await response.body?.cancel();
      return {
        status: 304,
        body: null,
        etag: etag ?? options.etag ?? null,
        link,
        notModified: true,
      };
    }

    if (
      TRANSIENT_STATUSES.has(response.status) &&
      !isRateLimitResponse(response.status, response.headers) &&
      attempt === 0
    ) {
      await response.body?.cancel();
      await delay(TRANSIENT_RETRY_DELAY_MS, undefined, { signal: overallSignal });
      continue;
    }

    if (!response.ok || !response.body) {
      const rateLimited = isRateLimitResponse(response.status, response.headers);
      const retryAfterMs = rateLimited
        ? (parseRetryAfterMs(response.headers) ?? DEFAULT_COOLDOWN_MS)
        : null;
      await response.body?.cancel();
      if (options.missing && response.status === 404) {
        return { status: 404, body: null, etag, link, notModified: false };
      }
      if (rateLimited && retryAfterMs !== null) {
        cooldowns.set(cooldownKey, Date.now() + retryAfterMs);
        throw new SourceHttpError(
          response.status,
          "The provider rate limit was reached. Retry later.",
          { rateLimited: true, retryAfterMs },
        );
      }
      throw new SourceHttpError(
        response.status,
        response.status === 401 || response.status === 403
          ? "The provider rejected access. Check the connection's read permissions or rate limit."
          : "The remote source is unavailable.",
      );
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > (options.limit ?? 16 * 1024 * 1024))
          throw new InputError("The remote response exceeds its supported size.");
        chunks.push(value);
      }
      return {
        status: response.status,
        body: Buffer.concat(chunks).toString("utf8"),
        etag,
        link,
        notModified: false,
      };
    } finally {
      await reader.cancel();
    }
  }
  throw new SourceHttpError(502, "The remote source is unavailable.");
}

export async function readSource(
  url: string,
  options: ReadSourceOptions = {},
): Promise<string | null> {
  const result = await readSourceResponse(url, options);
  return result.body;
}
