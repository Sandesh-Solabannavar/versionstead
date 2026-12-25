import type { Finding, MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import type { Command } from "./keybindings.ts";
import {
  advisoryName,
  attentionGroups,
  dependencyFindings,
  driftView,
  failedTargetCount,
  newestDetection,
  uniqueRowLabels,
  workspaceLabel,
  type AttentionFilter,
} from "./monitoring-view.ts";
import { updatableInstallations } from "./update-all.ts";
import { searchSettings, settingsSections, type SettingsPath } from "./settings-navigation.ts";
import { builtInThemes } from "./theme-palettes.ts";

/** At most this many options, so a large workspace stays quick to search and to read. */
export const paletteLimit = 50;

export type PaletteAction =
  | {
      kind: "go";
      to: "/" | "/pc" | "/projects" | "/service" | "/welcome" | SettingsPath;
      hash?: string;
    }
  /** One of the Needs attention tabs. */
  | { kind: "attention"; filter: AttentionFilter }
  /** A project, or Version drift when `projectId` is `driftView`. */
  | { kind: "project"; projectId: string; dependencyId?: string }
  | { kind: "installation"; installationId: string }
  /** A connected PC's own page. */
  | { kind: "computer"; computerId: string }
  /** Opens Find everywhere on the text, which also searches indirect packages and paired PCs. */
  | { kind: "find"; query: string }
  | { kind: "scan"; target: "pc" | "projects" | "all" | "failed"; projectId?: string }
  | { kind: "cancel"; scanId: string }
  | { kind: "pause"; paused: boolean }
  /** Mark all as seen: every finding detected up to `at`. */
  | { kind: "seen"; at: string }
  /** Opens Versionstead's own update drawer and checks for a release. */
  | { kind: "updates" }
  | { kind: "theme-mode"; theme: "system" | "light" | "dark" }
  | { kind: "theme-palette"; paletteId: string; label: string }
  | { kind: "add-project" }
  | { kind: "export" };
/** The heading an option is listed under. */
export type PaletteGroup =
  | "Pages"
  | "Actions"
  | "Projects"
  | "Packages"
  | "Global tools"
  | "Advisories"
  | "Settings"
  | "Appearance";
export type PaletteItem = {
  id: string;
  group: PaletteGroup;
  label: string;
  detail: string;
  action: PaletteAction;
  /** Optional keybinding command id whose formatted shortcut chip renders beside the item. */
  command?: Command;
};

const pages = [
  ["/", "Needs attention", "attention"],
  ["/pc", "This PC", "pc"],
  ["/projects", "Projects", "projects"],
  ["/service", "Background service", "service"],
] as const;

const attentionTabs = [
  ["new", "New"],
  ["updates", "Updates"],
  ["advisories", "Advisories"],
  ["lifecycle", "Lifecycle"],
  ["coverage", "Incomplete checks"],
  ["suppressed", "Snoozed & ignored"],
  ["resolved", "Resolved"],
] as const;

const themeModes = [
  ["system", "Theme: System", "Appearance · Follow OS light/dark mode"],
  ["light", "Theme: Light", "Appearance · Switch to light mode"],
  ["dark", "Theme: Dark", "Appearance · Switch to dark mode"],
] as const;

type IndexedEntry = {
  readonly item: PaletteItem;
  readonly labelLower: string;
  readonly textLower: string;
};

type ProjectSearchIndex = {
  readonly names: ReadonlyMap<string, string>;
  readonly projects: readonly IndexedEntry[];
  readonly dependencies: readonly IndexedEntry[];
};

// Key caches on the stable arrays (projects / installations) rather than the top-level snapshot
// object, because `withProgress` creates a new snapshot wrapper on every 1 s scan-progress tick
// while preserving the exact same `projects` and `inventory.installations` array references.
const projectIndexCache = new WeakMap<MonitoringSnapshot["projects"], ProjectSearchIndex>();
const installationIndexCache = new WeakMap<
  MonitoringSnapshot["inventory"]["installations"],
  readonly IndexedEntry[]
>();

function indexEntry(item: PaletteItem): IndexedEntry {
  return {
    item,
    labelLower: item.label.toLowerCase(),
    textLower: `${item.label} ${item.detail}`.toLowerCase(),
  };
}

function getProjectIndex(projectsList: MonitoringSnapshot["projects"]): ProjectSearchIndex {
  const cached = projectIndexCache.get(projectsList);
  if (cached) return cached;
  // Folders can share a name (two checkouts of one repository); the options number the ones that do.
  const names = uniqueRowLabels(
    projectsList,
    (project) => project.name,
    (project) => project.id,
  );
  const projects = projectsList.map((project) =>
    indexEntry({
      id: `project:${project.id}`,
      group: "Projects",
      label: names.get(project.id) ?? project.name,
      detail: "Project",
      action: { kind: "project", projectId: project.id },
    }),
  );
  const dependencies: IndexedEntry[] = [];
  for (const project of projectsList) {
    const projectName = names.get(project.id) ?? project.name;
    for (const dependency of project.dependencies) {
      // A lockfile holds hundreds of indirect packages; only those with a known advisory are listed.
      const indirect = dependency.role === "transitive";
      if (indirect && dependency.advisoryIds.length === 0) continue;
      dependencies.push(
        indexEntry({
          id: `dependency:${project.id}:${dependency.id}`,
          group: "Packages",
          label: dependency.name,
          detail: `${dependency.resolved ?? dependency.requested ?? "Unresolved"} · ${projectName} (${indirect ? "indirect, with a known advisory" : workspaceLabel(dependency.importer)})`,
          action: { kind: "project", projectId: project.id, dependencyId: dependency.id },
        }),
      );
    }
  }
  const index: ProjectSearchIndex = { names, projects, dependencies };
  projectIndexCache.set(projectsList, index);
  return index;
}

function getInstallationIndex(
  installationsList: MonitoringSnapshot["inventory"]["installations"],
): readonly IndexedEntry[] {
  const cached = installationIndexCache.get(installationsList);
  if (cached) return cached;
  const installations = installationsList.map((installation) =>
    indexEntry({
      id: `installation:${installation.id}`,
      group: "Global tools",
      label: installation.name,
      detail: `${installation.version} · This PC · ${installation.source}`,
      action: { kind: "installation", installationId: installation.id },
    }),
  );
  installationIndexCache.set(installationsList, installations);
  return installations;
}

function getSearchIndex(snapshot: MonitoringSnapshot) {
  const { names, projects, dependencies } = getProjectIndex(snapshot.projects);
  const installations = getInstallationIndex(snapshot.inventory.installations);
  return { names, projects, installations, dependencies };
}

/** Options under their headings, in the order each heading first appears. */
export function groupedItems(items: readonly PaletteItem[]): [PaletteGroup, PaletteItem[]][] {
  const groups = new Map<PaletteGroup, PaletteItem[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  return [...groups];
}

/** Opens the package an advisory affects, or the project when its package is no longer listed. */
function advisoryAction(snapshot: MonitoringSnapshot, finding: Finding): PaletteAction {
  const project = snapshot.projects.find((item) => item.id === finding.subjectId);
  if (project) {
    const dependency = project.dependencies.find(
      (item) => dependencyFindings(item, [finding]).length > 0,
    );
    return {
      kind: "project",
      projectId: project.id,
      ...(dependency ? { dependencyId: dependency.id } : {}),
    };
  }
  const installation = snapshot.inventory.installations.find(
    (item) =>
      (item.packageId ?? item.name) === finding.packageName &&
      item.version === finding.installedVersion,
  );
  return installation
    ? { kind: "installation", installationId: installation.id }
    : { kind: "go", to: "/pc" };
}

/**
 * The palette's options: pages, settings rows (the settings search), projects, direct dependencies
 * and global tools (each opens its evidence sheet), advisories by ID (each opens the package it
 * affects), Find everywhere on the text, appearance switches, and actions while connected. An empty query lists pages and actions.
 * Labels that start with the query come first and bring their group with them; at most
 * `paletteLimit`. `desktop` names the desktop-only settings rows to list too.
 */
export function paletteItems(
  snapshot: MonitoringSnapshot | null,
  query: string,
  connected: boolean,
  desktop: readonly string[] = [],
  themes: readonly { id: string; label: string }[] = builtInThemes,
  computers: readonly { id: string; label: string }[] = [],
): PaletteItem[] {
  const text = query.trim().toLowerCase();
  const words = text.split(/\s+/).filter(Boolean);
  const index = snapshot ? getSearchIndex(snapshot) : null;
  const matches = (item: PaletteItem) =>
    words.every((word) => `${item.label} ${item.detail}`.toLowerCase().includes(word));
  const matchesIndexed = (entry: IndexedEntry) =>
    words.every((word) => entry.textLower.includes(word));
  // A package matches by its own name too, so a project's name does not list every package in it.
  const matchesIndexedPackage = (entry: IndexedEntry) =>
    matchesIndexed(entry) && words.some((word) => entry.labelLower.includes(word));
  const items: PaletteItem[] = pages
    .map(([to, label, command]) => ({
      id: `page:${to}`,
      group: "Pages" as const,
      label,
      detail: "Page",
      action: { kind: "go" as const, to },
      command,
    }))
    .filter(matches);
  const find: PaletteItem = {
    id: "page:/find",
    group: "Pages",
    label: "Find everywhere",
    detail: "Page",
    action: { kind: "find", query: "" },
  };
  if (matches(find)) items.push(find);
  if (words.length) {
    for (const computer of computers) {
      const item: PaletteItem = {
        id: `computer:${computer.id}`,
        group: "Pages",
        label: computer.label,
        detail: "Connected PC",
        action: { kind: "computer", computerId: computer.id },
      };
      if (matches(item)) items.push(item);
    }
    // The tabs and Version drift only for a query, so the empty palette stays short.
    for (const [filter, label] of attentionTabs) {
      const tab: PaletteItem = {
        id: `page:/?filter=${filter}`,
        group: "Pages",
        label: `Needs attention: ${label}`,
        detail: "Page",
        action: { kind: "attention", filter },
      };
      if (matches(tab)) items.push(tab);
    }
    const drift: PaletteItem = {
      id: "page:/projects/drift",
      group: "Pages",
      label: "Version drift",
      detail: "Page",
      action: { kind: "project", projectId: driftView },
    };
    // It compares projects, so one project has none.
    if (snapshot && snapshot.projects.length > 1 && matches(drift)) items.push(drift);
    for (const setting of searchSettings(query, desktop))
      items.push({
        id: `setting:${setting.id}`,
        group: "Settings",
        label: setting.label,
        detail:
          setting.target === null
            ? "Settings"
            : `Settings › ${settingsSections.find((section) => section.path === setting.path)!.label}`,
        action: {
          kind: "go",
          to: setting.path,
          ...(setting.target ? { hash: setting.target } : {}),
        },
        ...(setting.path === "/settings/general" && setting.target === null
          ? { command: "settings" as const }
          : {}),
      });
    for (const [mode, label, detail] of themeModes) {
      const item: PaletteItem = {
        id: `theme-mode:${mode}`,
        group: "Appearance",
        label,
        detail,
        action: { kind: "theme-mode", theme: mode },
      };
      if (matches(item)) items.push(item);
    }
    const welcomeItem: PaletteItem = {
      id: "page:/welcome",
      group: "Pages",
      label: "Welcome checklist",
      detail: "Page · Quick start setup",
      action: { kind: "go", to: "/welcome" },
    };
    if (matches(welcomeItem)) items.push(welcomeItem);
    for (const palette of themes) {
      const item: PaletteItem = {
        id: `theme-palette:${palette.id}`,
        group: "Appearance",
        label: `Palette: ${palette.label}`,
        detail: "Appearance · Color theme",
        action: { kind: "theme-palette", paletteId: palette.id, label: palette.label },
      };
      if (matches(item)) items.push(item);
    }
    if (index) {
      for (const entry of index.projects) {
        if (matchesIndexed(entry)) items.push(entry.item);
      }
      for (const entry of index.installations) {
        if (matchesIndexedPackage(entry)) items.push(entry.item);
      }
      for (const entry of index.dependencies) {
        if (matchesIndexedPackage(entry)) items.push(entry.item);
      }
    }
  }
  if (connected && snapshot && index) {
    const action = (
      id: string,
      label: string,
      run: PaletteAction,
      command?: Command,
    ): PaletteItem => ({
      id: `action:${id}`,
      group: "Actions",
      label,
      detail: "Action",
      action: run,
      ...(command ? { command } : {}),
    });
    const failed = failedTargetCount(snapshot);
    const active = snapshot.scanProgress?.active;
    const actions = [
      // The Scan now buttons for the PC and for all sources are off on an older background host.
      ...(snapshot.inventory.collector === "npm-bun-global-v1"
        ? [
            action("scan-pc", "Scan this PC", { kind: "scan", target: "pc" }),
            action("scan-all", "Scan all sources", { kind: "scan", target: "all" }, "scan"),
          ]
        : []),
      ...(failed
        ? [action("retry", `Retry failed checks (${failed})`, { kind: "scan", target: "failed" })]
        : []),
      ...(active && !active.writing
        ? [
            action(`cancel:${active.scanId}`, `Cancel scan: ${active.targetLabel}`, {
              kind: "cancel",
              scanId: active.scanId,
            }),
          ]
        : []),
      action(
        "pause",
        snapshot.settings.paused ? "Resume scheduled scans" : "Pause scheduled scans",
        { kind: "pause", paused: !snapshot.settings.paused },
        "pause",
      ),
      action("add-project", "Add project", { kind: "add-project" }),
      action("export", "Export findings", { kind: "export" }),
      // One scan per project only for a query, so the empty palette stays short.
      ...(words.length
        ? snapshot.projects.map((project) =>
            action(`scan:${project.id}`, `Scan ${index.names.get(project.id) ?? project.name}`, {
              kind: "scan",
              target: "projects",
              projectId: project.id,
            }),
          )
        : []),
      ...(words.length ? [action("updates", "Check for updates", { kind: "updates" })] : []),
    ];
    items.push(...actions.filter(matches));
    if (words.length) {
      // What the New tab's own button does, offered while that tab lists anything.
      const newest = newestDetection(snapshot.findings);
      const seen = newest && action("seen", "Mark all as seen", { kind: "seen", at: newest });
      if (
        seen &&
        matches(seen) &&
        attentionGroups(snapshot, "new").some((group) => group.findings.length > 0)
      )
        items.push(seen);
      // The button is on This PC, which also says when updates run only in the desktop app.
      const updatable = updatableInstallations(snapshot.inventory.installations).length;
      const updateAll: PaletteItem = {
        ...action("update-all", `Update all global tools (${updatable})`, {
          kind: "go",
          to: "/pc",
        }),
        detail: "This PC",
      };
      if (updatable > 0 && matches(updateAll)) items.push(updateAll);
    }
  }
  if (snapshot && index) {
    // By ID only: a package's name lists the package, not each of its advisories. Nearly every ID
    // holds any one letter, so a word needs three.
    const parts = words.filter((word) => word.length > 2);
    // The ID the advisory is filed under, then its other IDs, such as a CVE number.
    const found = snapshot.findings.flatMap((finding) => {
      if (finding.kind !== "advisory" || !finding.advisoryUrl) return [];
      const filed = advisoryName(finding.advisoryUrl);
      const hit = [filed, ...(finding.aliases ?? [])].find((id) =>
        parts.some((word) => id.toLowerCase().includes(word)),
      );
      return hit ? [{ finding, filed, hit }] : [];
    });
    for (const { finding, filed, hit } of found.slice(0, paletteLimit)) {
      const item: PaletteItem = {
        id: `advisory:${finding.id}`,
        group: "Advisories",
        label: hit,
        detail:
          (hit === filed ? "" : `${filed} · `) +
          `${finding.name} ${finding.installedVersion ?? ""}`.trim() +
          ` · ${index.names.get(finding.subjectId) ?? "This PC"}`,
        action: advisoryAction(snapshot, finding),
      };
      if (matches(item)) items.push(item);
    }
  }
  const later = (item: PaletteItem) => Number(!item.label.toLowerCase().startsWith(text));
  // Any other question can be asked there, after what matched here; a single letter is in nearly
  // every name.
  const ask: PaletteItem[] =
    text.length > 1 && !matches(find)
      ? [
          {
            ...find,
            id: "find",
            label: `Find “${query.trim()}” everywhere`,
            detail: "Every project and PC that uses a package, or that an advisory affects",
            action: { kind: "find", query: query.trim() },
          },
        ]
      : [];
  const best = [
    ...items.sort((a, b) => later(a) - later(b)).slice(0, paletteLimit - ask.length),
    ...ask,
  ];
  // A group sits where its best option does, and keeps its options together.
  return groupedItems(best).flatMap(([, options]) => options);
}

/**
 * What a key does in the palette input; keys during IME composition belong to the composition, and
 * Enter waits while `stale` (the list still shows an earlier query), so it never runs an option the
 * owner cannot see.
 */
export function paletteKey(
  key: string,
  composing: boolean,
  active: number,
  count: number,
  stale = false,
): { active: number } | { choose: number } | null {
  if (composing || count === 0) return null;
  if (key === "ArrowDown") return { active: (active + 1) % count };
  if (key === "ArrowUp") return { active: (active + count - 1) % count };
  if (key === "Enter" && !stale) return { choose: Math.min(active, count - 1) };
  return null;
}

/** The row of the option the owner moved to, found by identity so a refreshed list never moves the highlight onto another option. */
export const activeIndex = (items: readonly { id: string }[], id: string | null) =>
  Math.max(
    0,
    items.findIndex((item) => item.id === id),
  );

/** The line under the options: how many there are, or that none match (read aloud as the list changes). */
export const resultsNotice = (count: number) =>
  count === 0
    ? "No matching pages, settings, projects, packages, advisories, or actions"
    : `${count} ${count === 1 ? "result" : "results"}`;
