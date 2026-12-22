#!/usr/bin/env node
// Local loopback-only static update feed for Stage 2 in-app update testing.
// Serves release-mock/ (latest.yml, installer .exe, .blockmap; latest-linux.yml, AppImage) with strict root containment and Range support.
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const CONTENT_TYPES = {
  ".yml": "text/yaml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".blockmap": "application/octet-stream",
  ".exe": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
};

function isOutsideRoot(rootRealPath, candidate) {
  const rel = relative(rootRealPath, candidate);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** Resolves a URL path safely within `rootRealPath`, rejecting traversal, null bytes, and escaping symlinks. */
export async function resolveServableFile(rootRealPath, rawUrl) {
  const rawPath = (rawUrl ?? "/").split("?", 1)[0] ?? "/";
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) return null;
  const candidate = resolve(rootRealPath, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  if (isOutsideRoot(rootRealPath, candidate)) return null;
  let resolvedFile;
  try {
    resolvedFile = await realpath(candidate);
  } catch {
    return null;
  }
  if (isOutsideRoot(rootRealPath, resolvedFile)) return null;
  try {
    const info = await stat(resolvedFile);
    if (!info.isFile()) return null;
    return { path: resolvedFile, size: info.size };
  } catch {
    return null;
  }
}

/** Parses a single HTTP byte range (`bytes=start-end`, `bytes=start-`, or `bytes=-suffix`). */
export function parseByteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (size === 0) return null;
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= size) {
      return null;
    }
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

/** Starts a loopback-only mock update feed server rooted at `rootDir`. */
export async function startMockUpdateServer({ rootDir, port = 4319 }) {
  const rootRealPath = await realpath(rootDir);
  const server = createServer(async (request, response) => {
    response.on("error", () => {});
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      response.end("Method Not Allowed");
      return;
    }
    const file = await resolveServableFile(rootRealPath, request.url);
    if (!file) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not Found");
      return;
    }
    const contentType =
      CONTENT_TYPES[extname(file.path).toLowerCase()] ?? "application/octet-stream";
    const rangeHeader = request.headers.range;
    if (typeof rangeHeader === "string") {
      const range = parseByteRange(rangeHeader, file.size);
      if (!range) {
        response.writeHead(416, {
          "Content-Range": `bytes */${file.size}`,
          "Content-Type": "text/plain; charset=utf-8",
        });
        response.end("Range Not Satisfiable");
        return;
      }
      const length = range.end - range.start + 1;
      response.writeHead(206, {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${range.start}-${range.end}/${file.size}`,
        "Content-Length": String(length),
        "Content-Type": contentType,
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      const stream = createReadStream(file.path, { start: range.start, end: range.end });
      stream.on("error", () => response.destroy());
      stream.pipe(response);
      return;
    }
    response.writeHead(200, {
      "Accept-Ranges": "bytes",
      "Content-Length": String(file.size),
      "Content-Type": contentType,
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    const stream = createReadStream(file.path);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return {
    origin: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    close: () =>
      new Promise((resolveClose, rejectClose) => {
        server.closeIdleConnections();
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
      }),
  };
}

if (import.meta.main) {
  const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "4319" },
      root: { type: "string", default: resolve(repo, "release-mock") },
    },
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("Port must be an integer between 0 and 65535.");
    process.exit(1);
  }
  const handle = await startMockUpdateServer({ rootDir: values.root, port });
  console.log(`Mock update server listening at ${handle.origin}`);
  const stop = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
