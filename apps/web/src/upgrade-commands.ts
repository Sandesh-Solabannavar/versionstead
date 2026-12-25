import {
  addCommand,
  dependencyUpgradeCommand,
  highestVersion,
  upgradeSpec,
  validName,
  type Role,
} from "@versionstead/contracts/attention";
import {
  systemUpdaters,
  vendorTools,
  type Finding,
  type Installation,
  type Project,
} from "@versionstead/contracts/monitoring";
import { parseSemver, updateKind, versionAtLeast } from "./versions.ts";
import type { HeldReleases } from "./release-signals.ts";

// Commands for the owner to copy and run themselves; nothing in Versionstead runs them.
// Every value that reaches one is validated here, because it came from a lockfile.

export { dependencyUpgradeCommand };

export const npmPackageUrl = (name: string) =>
  validName(name) ? `https://www.npmjs.com/package/${name}` : null;

/**
 * The command that shows which packages bring a dependency in, or null for a name or package manager
 * it is not known for. Read-only: it prints the installed tree. bun why needs Bun 1.2.19 or newer.
 */
export function dependencyWhyCommand(
  project: Pick<Project, "packageManager">,
  packageName: string | null,
): string | null {
  if (packageName === null || !validName(packageName)) return null;
  switch (project.packageManager) {
    case "npm":
      return `npm explain ${packageName}`;
    case "pnpm":
      return `pnpm why -r ${packageName}`;
    case "bun":
      return `bun why ${packageName}`;
    default:
      return null;
  }
}

export type IndirectFix = {
  /** The highest fixed version the advisories list for any installed copy. */
  to: string;
  /** The override moves some installed copy to another major version. */
  major: boolean;
  /** Re-resolves the package where it sits, within what the packages that depend on it accept. */
  update: string;
  /** The file the override goes in. */
  file: string;
  override: string;
};

/**
 * How to move a package that only other packages bring in to a listed fix, or null when no safe
 * text can be built: no listed fix, an alias, an invalid name, an unknown package manager, or a
 * package the project also declares itself (npm refuses that override, and it would move that copy).
 * Tried against npm 12, pnpm 10, and Bun 1.5; pnpm 9 and older read overrides from package.json.
 */
export function indirectFix(
  project: Pick<Project, "packageManager"> & {
    dependencies: readonly Pick<Project["dependencies"][number], "role" | "packageName">[];
  },
  name: string,
  packageName: string | null,
  copies: readonly { version: string | null; fix: string | null }[],
): IndirectFix | null {
  const to = highestVersion(copies.map((copy) => copy.fix));
  if (
    to === null ||
    packageName !== name ||
    !validName(name) ||
    project.dependencies.some((item) => item.role !== "transitive" && item.packageName === name)
  )
    return null;
  const entry = `{ "${name}": "^${to}" }`;
  const major = copies.some((copy) => updateKind(copy.version, to) === "major");
  const json = { to, major, file: "the root package.json", override: `"overrides": ${entry}` };
  switch (project.packageManager) {
    case "npm":
      return { ...json, update: `npm update ${name}` };
    case "bun":
      return { ...json, update: `bun update ${name}` };
    case "pnpm":
      return {
        to,
        major,
        update: `pnpm update -r ${name}`,
        file: "pnpm-workspace.yaml",
        override: `overrides: ${entry}`,
      };
    default:
      return null;
  }
}

/**
 * For a package only other packages bring in, from its advisory findings: the declared packages
 * above it, as text, and whether refreshing the lockfile reaches every listed fix. One copy that a
 * refresh cannot fix decides; a copy with a fix and no answer leaves it unknown (null).
 */
export function indirectPath(
  advisories: readonly Pick<Finding, "availableVersion" | "broughtInBy" | "refreshReachesFix">[],
): { via: string | null; refresh: boolean | null } {
  const paths = advisories.flatMap((finding) => finding.broughtInBy ?? []);
  const names = [...new Set(paths.flatMap((path) => path.names))].sort();
  const shown = names.slice(0, 3);
  // The server names five of each copy's; beyond three here, or five there, the rest are "others".
  const others = names.length > 3 || paths.some((path) => path.total > path.names.length);
  const answers = advisories
    .filter((finding) => finding.availableVersion !== null)
    .map((finding) => finding.refreshReachesFix);
  return {
    via: !shown.length
      ? null
      : others
        ? `${shown.join(", ")} and others`
        : [shown.slice(0, -1).join(", "), shown.at(-1)].filter(Boolean).join(" and "),
    refresh: answers.includes(false)
      ? false
      : answers.length > 0 && answers.every((answer) => answer === true)
        ? true
        : null,
  };
}

export type UpgradeScope = "compatible" | "major";
export type ProjectUpgradeCommand = {
  where: string;
  role: Role;
  command: string;
  packages: number;
};
export type ProjectUpgradePlan = {
  commands: ProjectUpgradeCommand[];
  /** Packages with a candidate but no safe command: aliases, other sources, unquotable workspaces. */
  unsupported: number;
  /** Packages a snooze or ignore rule hides. */
  held: number;
  /** Packages whose release has a known advisory of its own: left out. */
  affected: number;
  /** Packages whose release is younger than the release cooldown: left out until it is old enough. */
  tooNew: number;
  /** Direct registry packages whose version lookup did not finish: no candidate is known, which is not "up to date". */
  unchecked: number;
};

/** The greater of two candidate versions, or whichever exists. */
const greater = (a: string | null, b: string | null) =>
  a === null || b === null ? (a ?? b) : versionAtLeast(a, b) ? a : b;

const roles: readonly Role[] = ["production", "development", "optional"];
const roleLabels: Record<Role, string> = {
  production: "dependencies",
  development: "devDependencies",
  optional: "optionalDependencies",
};

/**
 * One command per workspace and dependency type for every direct registry dependency with a checked
 * candidate: compatible updates only (never a major version), or the latest release when majors are
 * included. The save flag applies to a whole command, so each dependency type gets its own. Packages
 * a command cannot name safely, packages the owner snoozed or ignored, releases younger than the
 * release cooldown (`young`: dependency id to those releases), releases with a known advisory of
 * their own (`affected`, likewise), and packages whose lookup did not finish are counted instead.
 * ponytail: a package whose latest release is left out is left out of the major commands whole, even
 * when its compatible update is fine; fall back to that update if owners miss it.
 */
export function projectUpgradeCommands(
  project: Pick<Project, "packageManager" | "pnpmWorkspace" | "dependencies">,
  scope: UpgradeScope,
  held: ReadonlySet<string> = new Set(),
  young: HeldReleases = new Map(),
  affected: HeldReleases = new Map(),
): ProjectUpgradePlan {
  const groups = new Map<string, { importer: string; role: Role; specs: Set<string> }>();
  let unsupported = 0;
  let heldCount = 0;
  let affectedCount = 0;
  let tooNew = 0;
  let unchecked = 0;
  for (const dependency of project.dependencies) {
    if (dependency.role === "transitive") continue;
    if (dependency.versionStatus !== "checked") {
      if (dependency.origin === "registry") unchecked += 1;
      continue;
    }
    const version =
      scope === "major"
        ? greater(dependency.latestVersion, dependency.availableVersion)
        : dependency.availableVersion !== null &&
            updateKind(dependency.resolved, dependency.availableVersion) !== "major"
          ? dependency.availableVersion
          : null;
    if (version === null) continue;
    if (held.has(dependency.id)) {
      heldCount += 1;
      continue;
    }
    if (affected.get(dependency.id)?.has(version)) {
      affectedCount += 1;
      continue;
    }
    if (young.get(dependency.id)?.has(version)) {
      tooNew += 1;
      continue;
    }
    const spec = upgradeSpec(dependency, version);
    if (spec === null) {
      unsupported += 1;
      continue;
    }
    const key = JSON.stringify([dependency.importer, dependency.role]);
    const group = groups.get(key) ?? {
      importer: dependency.importer,
      role: dependency.role,
      specs: new Set<string>(),
    };
    group.specs.add(spec);
    groups.set(key, group);
  }
  const commands: ProjectUpgradeCommand[] = [];
  const ordered = [...groups.values()].sort(
    (a, b) =>
      Number(b.importer === ".") - Number(a.importer === ".") ||
      a.importer.localeCompare(b.importer) ||
      roles.indexOf(a.role) - roles.indexOf(b.role),
  );
  for (const group of ordered) {
    const specs = [...group.specs].sort();
    const command = addCommand(project, group.importer, group.role, specs);
    if (command === null) unsupported += specs.length;
    else
      commands.push({
        where: `${group.importer === "." ? "root" : group.importer} · ${roleLabels[group.role]}`,
        role: group.role,
        command,
        packages: specs.length,
      });
  }
  return { commands, unsupported, held: heldCount, affected: affectedCount, tooNew, unchecked };
}

/**
 * What the Upgrade commands dialog says when it has no command. It never reads as "no updates"
 * while a package could not be checked; the counts of what was left out are shown beside it.
 */
export function upgradeEmptyText(unchecked: number, major: boolean): string {
  return unchecked > 0
    ? "No checked package has a command to copy."
    : major
      ? "No update to copy."
      : "No compatible update to copy.";
}

/** The command that installs a global registry package at an exact version, or a vendor CLI's own or the system's update command, or null. */
export function globalUpgradeCommand(
  installation: {
    manager?: Installation["manager"] | undefined;
    name: string;
    packageId?: string | undefined;
    origin?: Installation["origin"] | undefined;
    vendor?: Installation["vendor"] | undefined;
    system?: Installation["system"] | undefined;
    updateStatus?: Installation["updateStatus"] | undefined;
  },
  version: string | null,
): string | null {
  // What the system installed is the system's to update, an AI CLI included.
  if (installation.system)
    return installation.updateStatus === "available"
      ? systemUpdaters[installation.system.updater]
      : null;
  // A proven vendor install updates itself; the command takes no version, so it is not validated.
  if (installation.vendor)
    return installation.origin === undefined && installation.updateStatus === "available"
      ? vendorTools[installation.vendor].command
      : null;
  const name = installation.packageId ?? installation.name;
  if (
    !installation.manager ||
    installation.origin !== "registry" ||
    // A package identity that differs from the installed name is an alias.
    name !== installation.name ||
    !validName(name) ||
    version === null ||
    !parseSemver(version)
  )
    return null;
  return installation.manager === "npm"
    ? `npm install --global ${name}@${version}`
    : `bun add --global ${name}@${version}`;
}
