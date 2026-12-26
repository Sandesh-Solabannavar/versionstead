#!/usr/bin/env node
// Builds the release packages of the system it runs on, after `pnpm build`:
//   pnpm dist:win [--tag vX.Y.Z] [--stage-only] [--mock-updates [--mock-update-port 4319]]
//   pnpm dist:linux [--tag vX.Y.Z] [--stage-only] [--mock-updates [--mock-update-port 4319]]
// Stages a self-contained copy of the app outside the repository (the repository layout with real
// production node_modules), checks it, then runs electron-builder. Linux gets an x64 AppImage and .deb,
// latest-linux.yml and SHA256SUMS in release/ (or release-mock/ with --mock-updates). Windows gets a per-user NSIS installer: release/Versionstead-Setup-<version>.exe (or release-mock/ with --mock-updates), its .blockmap, latest.yml and SHA256SUMS.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import nodePath, { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** The version to release: all workspace manifests must agree, and a tag must be `v` + that version. */
export function releaseVersion(versions, tag) {
  for (const name of ["desktop", "server", "web", "contracts"])
    if (versions[name] !== versions.root)
      throw new Error(
        `The ${name} version ${versions[name]} differs from the root version ${versions.root}.`,
      );
  if (tag !== undefined && tag !== `v${versions.root}`)
    throw new Error(`The tag ${tag} does not match version v${versions.root}.`);
  return versions.root;
}

/** Whether `child` lies outside `parent`; on Windows another drive makes `relative` return an absolute path. */
export function outsideFolder(parent, child, path = nodePath) {
  const rel = path.relative(parent, child);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/** Where to stage: the temp folder, unless it is on another drive, which pnpm deploy cannot reach. */
export function stageParent(repoDir, temp, path = nodePath) {
  const sameDrive = path.parse(repoDir).root.toLowerCase() === path.parse(temp).root.toLowerCase();
  return sameDrive ? temp : path.dirname(repoDir);
}

// `owner/repo`, or an https, ssh or scp-style github.com remote; nothing else (no credentials in the URL).
const githubSlug =
  /^(?:(?:https:\/\/|ssh:\/\/git@|git@)github\.com[/:])?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?$/;

/** The release's GitHub repository, from GITHUB_REPOSITORY or the origin remote's URL. */
export function githubRepository(value) {
  const match = githubSlug.exec(value ?? "");
  const [owner, repository] = match ? [match[1], match[2]] : [];
  // The value is never echoed: a remote URL can hold a credential.
  check(
    owner && repository && repository !== "." && repository !== "..",
    "the GitHub repository is unknown: set GITHUB_REPOSITORY to owner/repo or add a github.com origin remote.",
  );
  return { owner, repo: repository };
}

export const DEFAULT_MOCK_UPDATE_PORT = 4319;

/** Validates --mock-updates / --mock-update-port / --tag combinations up front before staging. */
export function validateMockUpdateOptions({ mockUpdates = false, mockUpdatePort, tag }) {
  if (!mockUpdates) {
    check(mockUpdatePort === undefined, "--mock-update-port requires --mock-updates.");
    return null;
  }
  check(tag === undefined, "--mock-updates cannot be combined with --tag.");
  const port = mockUpdatePort === undefined ? DEFAULT_MOCK_UPDATE_PORT : Number(mockUpdatePort);
  check(
    Number.isInteger(port) && port >= 1 && port <= 65535,
    "the mock update server port must be an integer between 1 and 65535.",
  );
  return port;
}

/** Selects either the GitHub release feed or a loopback generic feed for local update testing. */
export function resolvePublishConfig({ mockUpdates = false, mockUpdatePort, tag, repository }) {
  const port = validateMockUpdateOptions({ mockUpdates, mockUpdatePort, tag });
  if (port !== null) {
    return {
      outputDir: "release-mock",
      publish: {
        provider: "generic",
        url: `http://127.0.0.1:${port}`,
        // Single-range requests match GitHub's behavior and work cleanly with mock-update-server.mjs.
        useMultipleRangeRequest: false,
      },
    };
  }
  return {
    outputDir: "release",
    publish: { provider: "github", ...githubRepository(repository) },
  };
}

/** `sha256sum` format: `<hex>  <basename>` per file, in the order given. */
export async function sha256sums(files) {
  let out = "";
  for (const file of files)
    out += `${createHash("sha256")
      .update(await readFile(file))
      .digest("hex")}  ${basename(file)}\n`;
  return out;
}

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
// Messages name the step and carry no full paths: the repository, temp and home folders are masked.
const redact = (text) =>
  text.replaceAll(repo, "<repo>").replaceAll(tmpdir(), "<tmp>").replaceAll(homedir(), "~");
async function step(name, work) {
  try {
    return await work();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`dist: the ${name} step failed: ${redact(reason)}`, { cause: error });
  }
}

// Children inherit no module search paths, so only the stage's own node_modules can satisfy imports.
const childEnv = () => {
  const env = { ...process.env };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  return env;
};
function run(command, args, { cwd, timeout, capture = false }) {
  const result = spawnSync(command, args, {
    cwd,
    env: childEnv(),
    timeout,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    // A failing check's own error output stays visible on the build machine.
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  check(result.error === undefined, `${basename(command)} did not run (${result.error?.code}).`);
  check(result.status === 0, `${basename(command)} exited with ${result.status ?? result.signal}.`);
  return result.stdout ?? "";
}
// The pnpm running this script (`pnpm dist:win` or `pnpm dist:linux`), else the pnpm on PATH. Never through a shell.
function pnpm(args, options) {
  const execPath = process.env.npm_execpath;
  if (execPath && /pnpm/i.test(basename(execPath)))
    return /\.[cm]?js$/.test(execPath)
      ? run(process.execPath, [execPath, ...args], options)
      : run(execPath, args, options);
  return run("pnpm", args, options);
}

const readJson = async (file) => JSON.parse(await readFile(join(repo, file), "utf8"));
// What the installed app runs, relative to the repository and to the stage (spec §1).
const copied = [
  "apps/desktop/dist",
  "apps/desktop/package.json",
  "apps/server/dist",
  "apps/server/package.json",
  "apps/web/dist",
  "packages/contracts/dist",
  "packages/contracts/package.json",
  "scripts/versionstead.mjs",
  "scripts/run-as-node.cmd",
  "LICENSE",
];
// Workspace packages the deploy put in node_modules, refreshed from the repository's build.
const workspacePackages = { server: "apps/server", contracts: "packages/contracts" };
const built = [
  "apps/desktop/dist/bootstrap.js",
  "apps/desktop/dist/main.js",
  "apps/server/dist/bin.js",
  "apps/web/dist/index.html",
  "packages/contracts/dist/status.js",
];

// Not `versionstead`: /usr/bin would then hold the app where users expect the command.
const linuxExecutable = "versionstead-desktop";

// What pnpm needs to install the desktop app's packages from the lockfile.
const manifests = [
  "package.json",
  "pnpm-workspace.yaml",
  ".npmrc",
  "apps/desktop/package.json",
  "apps/server/package.json",
  "packages/contracts/package.json",
];

async function stage(temp, version) {
  const workspace = join(temp, "workspace");
  const deploy = join(temp, "deploy");
  const app = join(temp, "app");
  // pnpm deploys from the lockfile only with injected workspace packages, a setting the lockfile must
  // name too. Both are set on a copy: in the repository they would replace the links development uses.
  await step("deploy", async () => {
    for (const file of manifests) await cp(join(repo, file), join(workspace, file));
    const lock = await readFile(join(repo, "pnpm-lock.yaml"), "utf8");
    const injected = lock.replace(/^settings:$/m, "settings:\n  injectWorkspacePackages: true");
    check(injected !== lock, "pnpm-lock.yaml has no settings.");
    await writeFile(join(workspace, "pnpm-lock.yaml"), injected);
    pnpm(
      [
        "--dir",
        workspace,
        "--filter",
        "@versionstead/desktop",
        "deploy",
        "--prod",
        "--config.inject-workspace-packages=true",
        "--config.node-linker=hoisted",
        deploy,
      ],
      { cwd: repo, timeout: 600_000 },
    );
  });
  await step("stage", async () => {
    await mkdir(app);
    await rename(join(deploy, "node_modules"), join(app, "node_modules"));
    // Command shims (symlinks on Unix), including those of nested dependency copies; the app never runs them.
    const modules = join(app, "node_modules");
    // pnpm's own records name the build machine's folders; hoisted packages are not kept in .pnpm.
    for (const record of [".modules.yaml", ".pnpm", ".pnpm-workspace-state-v1.json"])
      await rm(join(modules, record), { recursive: true, force: true });
    for (const entry of await readdir(modules, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory() && entry.name === ".bin")
        await rm(join(entry.parentPath, entry.name), { recursive: true, force: true });
    const targets = copied.map((path) => [path, path]);
    for (const [name, path] of Object.entries(workspacePackages))
      for (const file of ["dist", "package.json"])
        targets.push([`${path}/${file}`, `node_modules/@versionstead/${name}/${file}`]);
    for (const [from, to] of targets) {
      // Remove first: the deploy may have hard-linked these to the repository's own files.
      await rm(join(app, to), { recursive: true, force: true });
      await cp(join(repo, from), join(app, to), { recursive: true });
    }
    // Never ship the unpackaged smoke harness inside the production installer.
    for (const file of ["smoke.js", "smoke.d.ts", "smoke.js.map"])
      await rm(join(app, "apps/desktop/dist", file), { force: true });
    // From the repository: the deployed manifest names workspace packages by their path on this machine.
    const { dependencies } = await readJson("apps/desktop/package.json");
    const { license } = await readJson("package.json");
    await writeFile(
      join(app, "package.json"),
      `${JSON.stringify(
        {
          name: "versionstead",
          productName: "Versionstead",
          version,
          // The .deb's control file says "unknown" without it.
          license,
          private: true,
          type: "module",
          main: "apps/desktop/dist/bootstrap.js",
          // Electron names its Linux windows after this, which ties them to the launcher entry and its icon.
          desktopName: `${linuxExecutable}.desktop`,
          // The NSIS publisher and the exe's CompanyName.
          author: "Versionstead",
          dependencies,
        },
        null,
        2,
      )}\n`,
    );
  });
  return app;
}

async function checkStage(temp, app) {
  await step("stage check", async () => {
    check(outsideFolder(repo, app), "the stage is inside the repository.");
    for (let dir = dirname(app); ; dir = dirname(dir)) {
      check(
        !existsSync(join(dir, "node_modules")),
        "a node_modules folder above the stage could satisfy its imports.",
      );
      if (dirname(dir) === dir) break;
    }
    const links = (await readdir(app, { recursive: true, withFileTypes: true })).filter((entry) =>
      entry.isSymbolicLink(),
    );
    check(
      links.length === 0,
      `the stage holds a symlink: ${relative(app, join(links[0]?.parentPath ?? app, links[0]?.name ?? ""))}.`,
    );
    for (const path of [
      ...copied,
      "package.json",
      "node_modules/effect/package.json",
      "node_modules/electron-updater/package.json",
    ])
      check(existsSync(join(app, path)), `the stage lacks ${path}.`);
    check(
      !existsSync(join(app, "apps/desktop/dist/smoke.js")),
      "the stage must not include apps/desktop/dist/smoke.js.",
    );
    // The release must hold the versions the tests ran against, not what the registry offers on the day.
    const [desktop] = JSON.parse(
      pnpm(
        ["--filter", "@versionstead/desktop", "list", "--prod", "--depth", "Infinity", "--json"],
        { cwd: repo, timeout: 60_000, capture: true },
      ),
    );
    const tested = new Set();
    const collect = (dependencies = {}) => {
      for (const [name, entry] of Object.entries(dependencies)) {
        if (!name.startsWith("@versionstead/")) tested.add(`${name}@${entry.version}`);
        collect(entry.dependencies);
      }
    };
    collect(desktop.dependencies);
    const staged = new Set();
    for (const entry of await readdir(join(app, "node_modules"), {
      recursive: true,
      withFileTypes: true,
    })) {
      const folder = relative(app, entry.parentPath).replaceAll("\\", "/");
      // A package's own manifest, at the top or nested; not a package.json deeper inside one.
      const [, name] = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(folder) ?? [];
      if (entry.name !== "package.json" || !name || name.startsWith("@versionstead/")) continue;
      const manifest = await readFile(join(entry.parentPath, entry.name), "utf8");
      staged.add(`${name}@${JSON.parse(manifest).version}`);
    }
    const differing = [...staged.symmetricDifference(tested)].sort();
    check(
      staged.size > 0 && differing.length === 0,
      `the stage and the installed packages differ: ${differing.join(", ")}.`,
    );
    const help = run(process.execPath, [join(app, "scripts/versionstead.mjs"), "help"], {
      cwd: temp,
      timeout: 60_000,
      capture: true,
    });
    check(help.includes("Usage: versionstead"), "versionstead help printed no usage.");
    const modules = [
      "apps/server/dist/server.js",
      "apps/server/dist/mcp.js",
      "apps/desktop/dist/coordinator.js",
      "node_modules/@versionstead/server/dist/runtime.js",
    ].map((path) => pathToFileURL(join(app, path)).href);
    run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "for (const url of process.argv.slice(1)) await import(url);",
        ...modules,
      ],
      { cwd: temp, timeout: 60_000, capture: true },
    );
  });
}

// The origin remote's URL, or "" when git or the remote is missing. Never through a shell.
function originUrl() {
  const result = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

/** Takes group and other write access off a tree; Electron's zip can hold world-writable files, which the
 * .deb would install as they are. */
export async function removeSharedWrite(path) {
  const stats = await lstat(path);
  if (stats.isSymbolicLink()) return;
  if (stats.mode & 0o022) await chmod(path, stats.mode & 0o7755);
  if (stats.isDirectory())
    for (const entry of await readdir(path)) await removeSharedWrite(join(path, entry));
}

// Every platform's app: plain files, since the command and the service run its scripts by path.
const appConfig = async () => ({
  appId: "Versionstead.Desktop",
  productName: "Versionstead",
  electronVersion: (await readJson("apps/desktop/package.json")).devDependencies.electron,
  electronLanguages: ["en-US"],
  electronFuses: { enableNodeCliInspectArguments: false },
  asar: false,
  npmRebuild: false,
  icon: join(repo, "apps/desktop/build/icon.png"),
});

function checkUnpacked(folder) {
  const unpacked = join(folder, "resources");
  for (const path of [
    "apps/server/dist/bin.js",
    "apps/web/dist/index.html",
    "scripts/run-as-node.cmd",
    "node_modules/effect/package.json",
  ])
    check(
      existsSync(join(unpacked, "app", path)),
      `${basename(folder)} lacks resources/app/${path}.`,
    );
  check(!existsSync(join(unpacked, "app.asar")), `${basename(folder)} holds an app.asar.`);
}

async function buildLinux(app, version, options) {
  const repository = process.env.GITHUB_REPOSITORY || originUrl();
  const { owner, repo: name } = await step("repository", async () => githubRepository(repository));
  const target = resolvePublishConfig({ ...options, repository });
  const output = join(repo, target.outputDir);
  const homepage = `https://github.com/${owner}/${name}`;
  await step("electron-builder", async () => {
    await rm(output, { recursive: true, force: true });
    const { Arch, Platform, build } = await import("electron-builder");
    await build({
      projectDir: app,
      targets: Platform.LINUX.createTarget(["AppImage", "deb"], Arch.x64),
      publish: "never",
      config: {
        ...(await appConfig()),
        // Names the feed for latest-linux.yml/app-update.yml, which only the AppImage's updater reads.
        publish: target.publish,
        directories: { output, buildResources: join(repo, "apps/desktop/build") },
        extraMetadata: { homepage, description: "Local-first update and advisory monitoring" },
        afterPack: ({ appOutDir }) => removeSharedWrite(appOutDir),
        // The static runtime needs no libfuse2, which current distributions no longer install.
        toolsets: { appimage: "1.0.3" },
        linux: {
          executableName: linuxExecutable,
          category: "Development",
          synopsis: "Dependency updates and advisories for this PC and your projects",
          maintainer: `Versionstead (${homepage})`,
        },
        // No version: the login entry, the command and the service name this file, so a newer one
        // downloaded over it keeps them working.
        appImage: { artifactName: "Versionstead-${arch}.${ext}" },
        deb: {
          artifactName: "Versionstead-${version}-${arch}.${ext}",
          // electron-builder's defaults, and the sound and graphics libraries Electron links but they miss.
          depends: [
            "libgtk-3-0t64 | libgtk-3-0",
            "libatspi2.0-0t64 | libatspi2.0-0",
            "libasound2t64 | libasound2",
            "libgbm1",
            "libnotify4",
            "libnss3",
            "libxss1",
            "libxtst6",
            "xdg-utils",
            "libuuid1",
            "libsecret-1-0",
          ],
        },
      },
    });
  });
  const artifacts = [
    "Versionstead-x86_64.AppImage",
    `Versionstead-${version}-amd64.deb`,
    "latest-linux.yml",
  ].map((file) => join(output, file));
  await step("package check", async () => {
    checkUnpacked(join(output, "linux-unpacked"));
    for (const file of artifacts) check(existsSync(file), `release lacks ${basename(file)}.`);
  });
  await step("checksums", async () =>
    writeFile(join(output, "SHA256SUMS"), await sha256sums(artifacts)),
  );
  return artifacts.map((file) => relative(repo, file)).join("\n");
}

async function buildInstaller(app, version, { mockUpdates, mockUpdatePort, tag }) {
  const resources = join(repo, "apps/desktop/build");
  // electron-builder writes latest.yml (and the app's app-update.yml) only from a publish config.
  const target = await step("repository", async () =>
    resolvePublishConfig({
      mockUpdates,
      mockUpdatePort,
      tag,
      repository: process.env.GITHUB_REPOSITORY || originUrl(),
    }),
  );
  const output = join(repo, target.outputDir);
  await step("electron-builder", async () => {
    await rm(output, { recursive: true, force: true });
    const { Arch, Platform, build } = await import("electron-builder");
    await build({
      projectDir: app,
      targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
      publish: "never",
      config: {
        ...(await appConfig()),
        // Names the feed for latest.yml/app-update.yml; `publish: "never"` above still uploads nothing.
        publish: target.publish,
        directories: { output, buildResources: resources },
        nsis: {
          oneClick: true,
          perMachine: false,
          artifactName: "Versionstead-Setup-${version}.exe",
          include: join(resources, "installer.nsh"),
        },
      },
    });
  });
  const installer = join(output, `Versionstead-Setup-${version}.exe`);
  const artifacts = [installer, `${installer}.blockmap`, join(output, "latest.yml")];
  await step("installer check", async () => {
    checkUnpacked(join(output, "win-unpacked"));
    for (const file of artifacts) check(existsSync(file), `release lacks ${basename(file)}.`);
  });
  await step("checksums", async () =>
    writeFile(join(output, "SHA256SUMS"), await sha256sums(artifacts)),
  );
  return relative(repo, installer);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tag: { type: "string" },
      "stage-only": { type: "boolean", default: false },
      "mock-updates": { type: "boolean", default: false },
      "mock-update-port": { type: "string" },
    },
  });
  const target = positionals[0];
  await step("options", async () => {
    check(
      positionals.length === 1 && (target === "win" || target === "linux"),
      "name one target: win or linux.",
    );
    validateMockUpdateOptions({
      mockUpdates: values["mock-updates"],
      mockUpdatePort: values["mock-update-port"],
      tag: values.tag,
    });
  });
  const version = await step("version check", async () => {
    const [root, desktop, server, web, contracts] = await Promise.all(
      [
        "package.json",
        "apps/desktop/package.json",
        "apps/server/package.json",
        "apps/web/package.json",
        "packages/contracts/package.json",
      ].map(readJson),
    );
    const checked = releaseVersion(
      {
        root: root.version,
        desktop: desktop.version,
        server: server.version,
        web: web.version,
        contracts: contracts.version,
      },
      values.tag,
    );
    for (const path of built)
      check(existsSync(join(repo, path)), `${path} is missing; run pnpm build first.`);
    return checked;
  });
  const temp = await step("stage", () =>
    mkdtemp(join(stageParent(repo, tmpdir()), "versionstead-stage-")),
  );
  try {
    const app = await stage(temp, version);
    await checkStage(temp, app);
    if (values["stage-only"]) return "Stage check passed.";
    check(
      process.platform === (target === "win" ? "win32" : "linux"),
      `dist:${target} builds only on ${target === "win" ? "Windows" : "Linux"}.`,
    );
    return await (target === "linux" ? buildLinux : buildInstaller)(app, version, {
      mockUpdates: values["mock-updates"],
      mockUpdatePort: values["mock-update-port"],
      tag: values.tag,
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (import.meta.main)
  main().then(
    (last) => console.log(last),
    (error) => {
      console.error(error instanceof Error ? error.message : "dist failed.");
      // Set at exit: electron-builder's async-exit-hook ends the process with 0 whatever was set before.
      process.on("exit", () => (process.exitCode = 1));
    },
  );
