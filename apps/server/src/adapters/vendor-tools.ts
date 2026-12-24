import { access, lstat, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, posix, win32 } from "node:path";
import semver from "semver";
import { VendorTool, vendorTools, type Installation } from "@versionstead/contracts/monitoring";
import { identity, InputError, inside, object, readSelectedFile } from "./projects.ts";
import { readSource } from "./source-http.ts";
import { readSystemPackages, type SystemPackage } from "./system-packages.ts";
import {
  firstExecutable,
  localPath,
  miseShim,
  runBounded,
  toolDirectories,
  type ToolRunner,
} from "./tool-paths.ts";

/** Where to look and how to ask. Tests replace parts of it; the app uses this process. */
export type VendorHost = {
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
  home: string;
  directories: readonly string[];
  run: ToolRunner;
  fetcher: typeof fetch;
  /** Which of these files (by real path, with its installed version) the system package manager owns. */
  system: (
    files: ReadonlyMap<string, string>,
    signal?: AbortSignal,
  ) => Promise<Map<string, SystemPackage>>;
  /** The folder of Claude's administrator settings, when not the platform's own. */
  managedSettings?: string;
};
export type VendorResult = {
  installations: Installation[];
  unreadRoots: string[];
  coverage: string[];
  errors: string[];
};

export function vendorHost(overrides: Partial<VendorHost> = {}): VendorHost {
  const host = {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    home: homedir(),
    run: runBounded,
    fetcher: fetch,
    system: readSystemPackages,
    ...overrides,
  };
  return {
    ...host,
    directories: overrides.directories ?? toolDirectories(host.env, host.platform, host.home),
  };
}

const commands = { claude: "claude", codex: "codex", antigravity: "agy" } as const;
// Antigravity has no npm package.
const npmPackages = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  antigravity: null,
} as const;
const pathsFor = (host: VendorHost) => (host.platform === "win32" ? win32 : posix);
const fileName = (tool: VendorTool, host: VendorHost) =>
  host.platform === "win32" ? `${commands[tool]}.exe` : commands[tool];
/** An absolute folder named by the environment, or the default; a relative one would depend on this process. */
const configured = (value: string | undefined, fallback: string, host: VendorHost) =>
  value && localPath(value, host.platform) ? value : fallback;
const rootId = (tool: VendorTool, executable: string) => identity("vendor-tool", tool, executable);
const unreadable = (tool: VendorTool) =>
  `${vendorTools[tool].name}: the installed version could not be read.`;

/** Where the vendor's own installer puts the tool, whether or not it is there. */
export function vendorLocation(
  tool: VendorTool,
  host: VendorHost,
): { executable: string; codexHome: string | null } | null {
  const paths = pathsFor(host);
  const file = fileName(tool, host);
  let executable = paths.join(host.home, ".local", "bin", file);
  let codexHome: string | null = null;
  if (tool === "codex") {
    codexHome = configured(host.env.CODEX_HOME, paths.join(host.home, ".codex"), host);
    executable = paths.join(codexHome, "packages", "standalone", "current", "bin", file);
  } else if (tool === "antigravity" && host.platform === "win32")
    executable = paths.join(host.env.LOCALAPPDATA ?? "", "agy", "bin", file);
  return localPath(executable, host.platform) ? { executable, codexHome } : null;
}

const missing = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: unknown) => !missing(error),
  );

/**
 * The vendor install and its real file, or null when nothing there has the shape that installer leaves.
 * Rejects when something is there but cannot be followed, as while an update replaces it.
 */
async function provenInstall(tool: VendorTool, host: VendorHost) {
  const location = vendorLocation(tool, host);
  if (!location) return null;
  const paths = pathsFor(host);
  const { executable, codexHome } = location;
  let real: string;
  try {
    real = await realpath(executable);
    if (!(await stat(real)).isFile()) return null;
  } catch (error) {
    const current = codexHome && paths.join(codexHome, "packages", "standalone", "current");
    if (
      !missing(error) ||
      (await exists(executable)) ||
      // A release folder without bin/codex is another layout, not a missing target.
      (current && (await exists(current)) && (await realpath(current).catch(() => null)) === null)
    )
      throw new InputError(unreadable(tool));
    return null;
  }
  try {
    let proven: boolean;
    if (codexHome)
      proven = inside(await realpath(paths.join(codexHome, "packages", "standalone")), real);
    else if (tool === "claude" && host.platform !== "win32") {
      const data = configured(
        host.env.XDG_DATA_HOME,
        paths.join(host.home, ".local", "share"),
        host,
      );
      proven = inside(await realpath(paths.join(data, "claude", "versions")), real);
    } else proven = (await lstat(executable)).isFile();
    return proven ? { executable, real } : null;
  } catch (error) {
    if (missing(error)) return null;
    throw new InputError(unreadable(tool));
  }
}

/** Runs the CLI's `--version` with its self-updater switched off. */
async function readInstallation(
  tool: VendorTool,
  executable: string,
  proven: boolean,
  host: VendorHost,
  signal?: AbortSignal,
): Promise<Installation> {
  if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
  const output = await host
    .run(executable, ["--version"], {
      timeout: 15000,
      ...(signal ? { signal } : {}),
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", DISABLE_AUTOUPDATER: "1" },
    })
    .catch(() => "");
  if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
  const version = output
    .match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g)
    ?.find((candidate) => semver.valid(candidate));
  if (!version) throw new InputError(unreadable(tool));
  return {
    id: identity("vendor-tool", tool, executable, version),
    rootId: rootId(tool, executable),
    name: vendorTools[tool].name,
    version,
    vendor: tool,
    ...(proven
      ? { source: vendorTools[tool].source, scope: "user" }
      : {
          source: "Other install",
          scope: inside(host.home, executable) ? "user" : "unknown",
          origin: "unknown",
        }),
    channel: semver.prerelease(version) ? "Prerelease" : "Stable",
    availableVersion: null,
    updateStatus: "unknown",
    updateCheckedAt: null,
  };
}

export async function readVendorInstallation(
  tool: VendorTool,
  host: VendorHost,
): Promise<Installation | null> {
  const install = await provenInstall(tool, host);
  return install && readInstallation(tool, install.executable, true, host);
}

async function claudeChannel(host: VendorHost) {
  const paths = pathsFor(host);
  const read = async (folder: string, name: string) => {
    try {
      // Dotfile managers link settings in from elsewhere, so the real file is the one to read.
      const file = await realpath(paths.join(folder, name));
      const text = await readSelectedFile(dirname(file), basename(file), 256 * 1024);
      const channel = object(JSON.parse(text ?? "null")).autoUpdatesChannel;
      return channel === "latest" || channel === "stable" ? channel : null;
    } catch {
      return null;
    }
  };
  // shortcut: managed-settings.d drop-ins are not read, add them if a managed PC shows a wrong latest version
  const managed =
    host.managedSettings ??
    (host.platform === "win32"
      ? host.env.ProgramFiles && paths.join(host.env.ProgramFiles, "ClaudeCode")
      : host.platform === "darwin"
        ? "/Library/Application Support/ClaudeCode"
        : "/etc/claude-code");
  const owner = configured(host.env.CLAUDE_CONFIG_DIR, paths.join(host.home, ".claude"), host);
  return (
    (managed ? await read(managed, "managed-settings.json") : null) ??
    (await read(owner, "settings.json")) ??
    "latest"
  );
}

/** The newest release in the vendor's own feed. Rejects on anything but a plain x.y.z version. */
export async function latestVendorVersion(
  tool: VendorTool,
  host: VendorHost,
  signal?: AbortSignal,
): Promise<string> {
  const read = async (url: string) =>
    (await readSource(url, {
      fetcher: host.fetcher,
      limit: 1024 * 1024,
      ...(signal ? { signal } : {}),
    })) ?? "";
  let version: unknown;
  if (tool === "claude")
    version = (
      await read(`https://downloads.claude.ai/claude-code-releases/${await claudeChannel(host)}`)
    ).trim();
  else if (tool === "codex") {
    const tag = object(
      JSON.parse(await read("https://releases.openai.com/codex/channels/latest")),
    ).tag_name;
    version = typeof tag === "string" && tag.startsWith("rust-v") ? tag.slice(6) : null;
  } else {
    const os = host.platform === "win32" ? "windows" : host.platform;
    const arch = host.arch === "x64" ? "amd64" : host.arch;
    version = object(
      JSON.parse(
        await read(
          `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${arch}.json`,
        ),
      ),
    ).version;
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) || !semver.valid(version))
    throw new InputError("The vendor's latest version is not a plain release.");
  return version;
}

/** Whether a file starts as a script does: a launcher, or a tool written as one. */
const isScript = async (path: string) => {
  try {
    const file = await open(path);
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(2), 0, 2, 0);
      return bytesRead === 2 && buffer.toString("latin1") === "#!";
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
};

/** The copies on the search path, in its order, that are neither the vendor's install nor in the npm and Bun inventory. */
async function otherCopy(
  tool: VendorTool,
  host: VendorHost,
  vendor: { executable: string; real: string | null } | null,
  listed: readonly Installation[],
) {
  const paths = pathsFor(host);
  const inInventory = listed.some((item) => item.manager && item.packageId === npmPackages[tool]);
  const winget =
    host.platform === "win32" && host.env.LOCALAPPDATA
      ? [paths.join(host.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links")]
      : [];
  // A file at the vendor's location that is not the vendor's is another copy too.
  const location = vendorLocation(tool, host);
  let shim = false;
  // One entry per real file: /bin and /usr/bin are often the same folder.
  const copies = new Map<string, string>();
  for (const candidate of [
    ...(location ? [location.executable] : []),
    ...[...host.directories, ...winget].map((folder) => paths.join(folder, fileName(tool, host))),
  ]) {
    let real = "";
    const executable = await firstExecutable([candidate], async () => {
      if (await miseShim(candidate, host.env, host.platform)) {
        shim = true;
        return false;
      }
      if (candidate === vendor?.executable) return false;
      real = await realpath(candidate);
      // An update can relink the vendor's launcher after it was proven, so its present target counts too.
      if (
        vendor &&
        (real === vendor.real || real === (await realpath(vendor.executable).catch(() => null)))
      )
        return false;
      if (!inInventory) return true;
      if (/[\\/]node_modules[\\/]/.test(real)) return false;
      // Bun's launcher on Windows is an .exe outside node_modules, with its metadata beside it.
      return access(candidate.replace(/(\.exe)?$/i, ".bunx")).then(
        () => false,
        () => true,
      );
    });
    if (executable && !copies.has(real)) copies.set(real, executable);
  }
  return { copies: [...copies].map(([real, executable]) => ({ real, executable })), shim };
}

async function inspectVendorTool(
  tool: VendorTool,
  listed: readonly Installation[],
  host: VendorHost,
  signal?: AbortSignal,
): Promise<VendorResult> {
  const { name } = vendorTools[tool];
  const result: VendorResult = { installations: [], unreadRoots: [], coverage: [], errors: [] };
  const unread = (executable: string) => {
    result.unreadRoots.push(rootId(tool, executable));
    if (!result.errors.includes(unreadable(tool))) result.errors.push(unreadable(tool));
  };
  // A null real file: something is at the vendor's location, but it could not be inspected.
  let install: { executable: string; real: string | null } | null;
  try {
    install = await provenInstall(tool, host);
  } catch {
    install = { executable: vendorLocation(tool, host)!.executable, real: null };
  }
  const other = await otherCopy(tool, host, install, listed);
  if (other.shim) result.coverage.push(`${name}: a mise shim was found and not run.`);

  if (install && install.real === null) unread(install.executable);
  else if (install)
    try {
      const row = await readInstallation(tool, install.executable, true, host, signal);
      if (semver.prerelease(row.version)) result.installations.push(row);
      else
        try {
          const latest = await latestVendorVersion(tool, host, signal);
          const behind = semver.gt(latest, row.version);
          result.installations.push({
            ...row,
            availableVersion: behind ? latest : null,
            updateStatus: behind ? "available" : "current",
            updateCheckedAt: new Date().toISOString(),
          });
        } catch {
          if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
          result.installations.push(row);
          result.errors.push(`${name}: the latest version could not be checked.`);
        }
    } catch {
      if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
      unread(install.executable);
    }
  let [copy] = other.copies;
  if (copy) {
    // No answer leaves the copy as any other install: unverified, never "not a system package".
    const owners = (files: ReadonlyMap<string, string>) =>
      host.system(files, signal).catch(() => new Map<string, SystemPackage>());
    // A script in front of a copy the system installed only launches it. A program in front is the
    // copy in use. The versions here are placeholders: only ownership is asked.
    if (other.copies.length > 1 && (await isScript(copy.real))) {
      const later = other.copies.slice(1);
      const owned = await owners(new Map(later.map((item) => [item.real, "0.0.0"])));
      const behind = later.find((item) => owned.has(item.real));
      if (behind) {
        copy = behind;
        result.coverage.push(
          `${name}: a launcher script comes first on the search path; the system package behind it is listed.`,
        );
      }
    }
    try {
      const row = await readInstallation(tool, copy.executable, false, host, signal);
      const owner = (await owners(new Map([[copy.real, row.version]]))).get(copy.real);
      if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
      if (owner) {
        // `origin` stays: the vendor's updater must never replace the system's files.
        const { package: system, updater, checkedAt, ...update } = owner;
        result.installations.push({
          ...row,
          ...update,
          system: { package: system, updater },
          source: "Arch package",
          scope: "machine",
          updateCheckedAt: checkedAt,
        });
        result.coverage.push(
          update.updateStatus === "unknown"
            ? `${name}: installed as the Arch package ${system}, which has no version check (AUR, local or held back).`
            : `${name}: installed as the Arch package ${system}; compared with this PC's synced package lists, which a scan does not refresh.`,
        );
      } else {
        result.installations.push(row);
        result.coverage.push(`${name}: another copy is listed but not checked or updated.`);
      }
    } catch {
      if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
      unread(copy.executable);
    }
  }
  return result;
}

/** Finds the AI coding CLIs on this PC and compares each vendor's own install with its latest release. */
export async function inspectVendorTools(
  listed: readonly Installation[],
  signal?: AbortSignal,
  host: VendorHost = vendorHost(),
): Promise<VendorResult> {
  const interrupted = () => {
    if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
  };
  interrupted();
  const results = await Promise.all(
    VendorTool.literals.map((tool) => inspectVendorTool(tool, listed, host, signal)),
  );
  interrupted();
  return {
    installations: results.flatMap((result) => result.installations),
    unreadRoots: results.flatMap((result) => result.unreadRoots),
    coverage: results.flatMap((result) => result.coverage),
    errors: results.flatMap((result) => result.errors),
  };
}
