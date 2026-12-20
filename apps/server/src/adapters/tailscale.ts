import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isTailscalePeerAddress, type TailscaleStatus } from "@versionstead/contracts/application";
import { toolExecutable } from "./development-tools.ts";
import { noAutoInstall } from "./tool-paths.ts";

const exec = promisify(execFile);

const SAFE_DNS_NAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** Maps Tailscale CLI stderr into fixed, safe diagnostics so auth keys or local paths never leak. */
export function classifyTailscaleStderr(stderr: string): string {
  if (
    /failed to connect to local tailscaled|is tailscaled running|connection refused/i.test(stderr)
  ) {
    return "Tailscale daemon is not running on this PC.";
  }
  if (/logged out|needs login|not logged in/i.test(stderr)) {
    return "Sign in to Tailscale to connect your PCs across networks.";
  }
  if (/permission denied|access is denied/i.test(stderr)) {
    return "Versionstead does not have permission to read Tailscale status.";
  }
  return "Tailscale status could not be read on this PC.";
}

/** Parses `tailscale status --json --peers=false` output into a safe, bounded status record. */
export function parseTailscaleStatus(rawJson: string): TailscaleStatus {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      running: false,
      ip: null,
      dnsName: null,
      error: "Tailscale returned unreadable status output.",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      running: false,
      ip: null,
      dnsName: null,
      error: "Tailscale returned unreadable status output.",
    };
  }
  const data = parsed as Record<string, unknown>;
  const backendState = typeof data.BackendState === "string" ? data.BackendState : "";
  const running = backendState === "Running";
  const self =
    data.Self && typeof data.Self === "object" && !Array.isArray(data.Self)
      ? (data.Self as Record<string, unknown>)
      : null;
  const ips = Array.isArray(self?.TailscaleIPs)
    ? self.TailscaleIPs.filter((v): v is string => typeof v === "string")
    : [];
  const ip = ips.find((candidate) => isTailscalePeerAddress(candidate)) ?? null;
  const rawDns = typeof self?.DNSName === "string" ? self.DNSName.trim().replace(/\.$/, "") : "";
  const dnsName = rawDns && rawDns.length <= 253 && SAFE_DNS_NAME.test(rawDns) ? rawDns : null;
  const error = running
    ? null
    : backendState === "NeedsLogin" || backendState === "NoState"
      ? "Sign in to Tailscale to connect your PCs across networks."
      : backendState === "Stopped"
        ? "Tailscale is stopped on this PC."
        : "Tailscale is not connected on this PC.";
  return { running, ip, dnsName, error };
}

export type TailscaleRunner = (
  executable: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultRunner: TailscaleRunner = async (executable, args) => {
  try {
    const result = await exec(executable, args, {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      encoding: "utf8",
      env: { ...process.env, ...noAutoInstall, NODE_OPTIONS: "" },
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : "",
    };
  }
};

/** Probes `tailscale status --json --peers=false` when Tailscale is installed; returns null if absent. */
export async function probeTailscaleStatus(
  options: {
    executable?: string | null;
    run?: TailscaleRunner;
  } = {},
): Promise<TailscaleStatus | null> {
  const executable =
    options.executable !== undefined ? options.executable : await toolExecutable("tailscale");
  if (!executable) return null;
  // `--peers=false` keeps output tiny on large tailnets and avoids reading other devices' metadata.
  const result = await (options.run ?? defaultRunner)(executable, [
    "status",
    "--json",
    "--peers=false",
  ]);
  if (result.code !== 0) {
    if (result.stdout.trim().startsWith("{")) {
      return parseTailscaleStatus(result.stdout);
    }
    return {
      running: false,
      ip: null,
      dnsName: null,
      error: classifyTailscaleStderr(result.stderr),
    };
  }
  return parseTailscaleStatus(result.stdout);
}
