import { useDeferredValue, type ReactNode } from "react";
import {
  ArrowRight,
  ArrowUpCircle,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  TriangleAlert,
} from "lucide-react";
import {
  globalManagerNames,
  systemUpdaters,
  type Finding,
  type Installation,
  type MonitoringSnapshot,
  type SystemPackages,
} from "@versionstead/contracts/monitoring";
import { usePlaceState } from "../lib/place-state";
import { ToolIcon } from "../components/tool-icons";
import {
  GlobalToolUpdateButton,
  GlobalToolUpdateDetails,
  GlobalToolUpdateHistory,
  type Updater,
} from "../global-tool-updates";
import {
  filterInstallations,
  globalToolSourceState,
  advisoryName,
  advisoryTone,
  groupInstallations,
  installationAdvisories,
  installationCandidate,
  installationFindings,
  installationUpdate,
  pcAdvisoryNote,
  pcHeadline,
  pcUpdateState,
  plural,
  type InventoryFilter,
} from "../monitoring-view";
import {
  Badge,
  CommandBlock,
  Dialog,
  EmptyState,
  Evidence,
  Input,
  ReleaseFacts,
  RowActions,
  safeExternalUrl,
  StaleBadge,
  timestamp,
  UpdateKindBadge,
} from "../ui";
import {
  FindingMenuItems,
  PackageMenuItems,
  PackageSignals,
  PagedTable,
  SelectControl,
} from "./shared";

const filters: { value: InventoryFilter; label: string }[] = [
  { value: "all", label: "All tools" },
  { value: "updates", label: "Updates available" },
  { value: "current", label: "Up to date" },
  { value: "unverified", label: "Unverified" },
];
const groupNames = {
  vendor: "AI tools",
  ...globalManagerNames,
  other: "Other tools",
} as const;
const headlineIcons = {
  success: CircleCheck,
  info: ArrowUpCircle,
  warning: TriangleAlert,
  neutral: CircleDashed,
} as const;

/** The line under a tool's name: only what its group heading does not already say. */
const toolDetail = (item: Installation) =>
  [
    item.manager && !item.system
      ? item.origin === "registry"
        ? "Public registry"
        : item.origin === "local"
          ? "Local or linked"
          : "Unknown origin"
      : item.source,
    ...(item.channel.toLowerCase() === "stable" ? [] : [item.channel]),
  ].join(" · ");

/** How many known advisories a tool's installed version has, toned by the most severe. */
function AdvisoryBadge({ advisories }: { advisories: readonly Finding[] }) {
  return advisories.length > 0 ? (
    <Badge tone={advisoryTone(advisories)}>
      {plural(advisories.length, "known advisory", "known advisories")}
    </Badge>
  ) : null;
}

/**
 * What the PC's system package manager holds an update for. Versionstead only reads it: the owner's
 * own command updates the whole system, and no advisory source is asked about these packages.
 */
function SystemPackagesSection({ system }: { system: SystemPackages }) {
  const { updates } = system;
  const pending = updates.length > 0 ? plural(updates.length, "update") : "No updates";
  const unlisted = [
    system.foreign > 0 &&
      `${system.foreign} installed from outside the repositories (the AUR or a local build) have no list to compare with.`,
    system.held > 0 && `${plural(system.held, "update")} held back by this PC's settings.`,
  ].filter(Boolean);
  return (
    <section className="tool-group" aria-labelledby="system-packages">
      <div className="tool-group-head">
        <h2 id="system-packages">System packages</h2>
        <span className="tool-group-count">{system.installed} installed with pacman</span>
      </div>
      <p className="tool-group-note">
        {system.refreshed
          ? `${pending} in the package lists, checked`
          : `${pending} in this PC's own package lists, last refreshed`}{" "}
        {system.listsCheckedAt ? timestamp(system.listsCheckedAt) : "at an unknown time"}.
        {!system.refreshed &&
          " A scan did not refresh them, so newer updates may exist; with pacman-contrib installed, scans check a private copy of the lists instead."}{" "}
        {unlisted.join(" ")} Security advisories for system packages are not checked.
      </p>
      {updates.length > 0 && (
        <PagedTable
          label="System packages with an update"
          head={
            <tr>
              {["System package", "Version", "Update check", ""].map((column) => (
                <th scope="col" key={column}>
                  <span className="sr-only">{column}</span>
                </th>
              ))}
            </tr>
          }
          rows={updates}
          renderRow={(item) => (
            <tr key={item.name} className="tool-row system-package-row">
              <td>{item.name}</td>
              <td className="tool-row-version mono">
                {item.installed}
                <ArrowRight aria-hidden="true" />
                <span className="sr-only"> to </span>
                <strong>{item.available}</strong>
              </td>
              <td>
                <Badge tone="info">Update available</Badge>
              </td>
              <td />
            </tr>
          )}
        />
      )}
      {updates.length > 0 && (
        <div className="tool-group-note mt-3">
          <p className="mb-2">
            System packages update together, with the owner&apos;s own command. Versionstead does
            not run it:
          </p>
          <CommandBlock
            command={systemUpdaters[system.updater]}
            label="Copy the system update command"
          />
        </div>
      )}
    </section>
  );
}

/** A PC's result, filters, and global tools, for This PC and for a connected PC's page. */
export function ToolList({
  snapshot,
  updater,
  retained = false,
  scan,
  rules,
  select,
}: {
  snapshot: MonitoringSnapshot;
  updater: Updater;
  /** Opens the dialogs that snooze or ignore a tool's update; only this PC's own tools take a rule here. */
  rules?: {
    snoozeUntil: (findings: readonly Finding[]) => void;
    ignore: (finding: Finding) => void;
  };
  /** The PC cannot be read now, so its results are earlier ones. */
  retained?: boolean;
  /** The scan button an empty list offers. */
  scan?: ReactNode;
  select: (id: string) => void;
}) {
  const [query, setQuery] = usePlaceState("tools.query", "");
  const search = useDeferredValue(query);
  const [source, setSource] = usePlaceState("tools.source", "all");
  const [filter, setFilter] = usePlaceState<InventoryFilter>("tools.filter", "all");
  const { findings, inventory } = snapshot;
  const { installations } = inventory;
  const managers = inventory.managers ?? [];
  const cooldownDays = snapshot.settings.releaseCooldownDays ?? 3;
  const deviceId = snapshot.device.id;
  const previous = retained || inventory.updateEvidence?.status === "failed";
  const visible = filterInstallations(installations, filter, source, search);
  const unverified = installations.filter((item) => item.updateStatus === "unknown").length;
  const emptyUpdateState = pcUpdateState(inventory);
  const headline = pcHeadline(inventory, retained);
  const HeadlineIcon = headlineIcons[headline.tone];
  const narrowed = source !== "all" || search.trim() !== "";
  const groups = groupInstallations(visible).flatMap((group) => {
    const manager = managers.find((item) => item.manager === group.source);
    // An unreadable manager always shows, whatever the filter: its tools are missing, not absent.
    const show =
      group.items.length > 0 ||
      (manager &&
        (source === "all" || source === manager.manager) &&
        (manager.status === "unavailable" || (filter === "all" && !search.trim())));
    return show ? [{ ...group, manager }] : [];
  });
  const lastChecked = (inventory.updateEvidence ?? inventory.evidence).lastSuccess;
  return (
    <>
      <div className="tools-summary" data-tone={headline.tone}>
        <HeadlineIcon className="tools-summary-icon" aria-hidden="true" />
        <div>
          <p className="tools-summary-title">{headline.text}</p>
          <p className="muted small">
            {plural(installations.length, "tool")} installed
            {unverified > 0 ? ` · ${unverified} unverified` : ""}
            {lastChecked && (
              <>
                {" "}
                · Last checked {timestamp(lastChecked)}{" "}
                <StaleBadge
                  lastSuccess={lastChecked}
                  intervalMinutes={snapshot.settings.pcIntervalMinutes}
                />
              </>
            )}
          </p>
          {installations.length > 0 && (
            // The headline is about updates alone, so "up to date" must not read as "safe".
            <p className="muted small">
              {pcAdvisoryNote(
                inventory,
                installations.filter(
                  (item) => installationAdvisories(findings, deviceId, item).length > 0,
                ).length,
              )}
            </p>
          )}
          {unverified > 0 && (
            <p className="muted small">
              Unverified means no confirmed update result, as for private, linked and unsupported
              packages. See the scan evidence below.
            </p>
          )}
          {!updater.desktop && installations.some((item) => item.updateStatus === "available") && (
            <p className="muted small">Updates run in the Versionstead desktop app.</p>
          )}
        </div>
      </div>
      <div className="table-toolbar tools-toolbar">
        <div className="tabs" role="group" aria-label="Global tool update filter">
          {filters.map(({ value, label }) => (
            <button
              key={value}
              className="tab"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}{" "}
              <span>{filterInstallations(installations, value, source, search).length}</span>
            </button>
          ))}
        </div>
        <SelectControl
          label="Global tool source"
          value={source}
          onChange={setSource}
          items={[
            { value: "all", label: "All sources" },
            { value: "vendor", label: "AI tools" },
            { value: "npm", label: "npm" },
            { value: "bun", label: "Bun" },
            { value: "pnpm", label: "pnpm" },
          ]}
        />
        <label className="search-control">
          <span className="sr-only">Search global tools</span>
          <Input
            type="search"
            placeholder="Search global tools…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      {visible.length === 0 && (
        <EmptyState
          title={
            installations.length > 0 && (narrowed || filter !== "updates")
              ? "No global tools match this filter"
              : emptyUpdateState.title
          }
          action={scan}
        >
          <p>
            {installations.length > 0 && (narrowed || filter !== "updates")
              ? "Change the update filter, source, or search to see other collected global tools."
              : emptyUpdateState.description}
          </p>
        </EmptyState>
      )}
      {groups.map(({ source: name, items, manager }) => {
        const state = manager && globalToolSourceState(manager);
        return (
          <section className="tool-group" key={name} aria-labelledby={`tools-${name}`}>
            <div className="tool-group-head">
              <h2 id={`tools-${name}`}>{groupNames[name]}</h2>
              <span className="tool-group-count">
                {items.length > 0
                  ? plural(items.length, "tool")
                  : manager?.status === "detected"
                    ? "No global tools installed"
                    : null}
                {name === "pnpm" && " · read from pnpm's lockfiles"}
              </span>
              {state &&
                (state.tone === "warning" ? (
                  <Badge tone="warning">{state.label}</Badge>
                ) : (
                  <span className="tool-group-state">{state.label}</span>
                ))}
            </div>
            {items.length > 0 && (
              <PagedTable
                key={`${filter}:${source}:${search}`}
                label={`${groupNames[name]}, globally installed`}
                head={
                  <tr>
                    {["Global tool", "Version", "Update check", "Update"].map((column) => (
                      <th scope="col" key={column}>
                        <span className="sr-only">{column}</span>
                      </th>
                    ))}
                  </tr>
                }
                rows={items}
                renderRow={(item) => {
                  const update = rules && installationUpdate(findings, deviceId, item);
                  return (
                    <tr key={item.id} className="tool-row">
                      <td className="tool-row-name">
                        <ToolIcon item={item} />
                        <div className="min-w-0">
                          {/* Stretched over the row by CSS, so a click anywhere opens the details. */}
                          <button className="item-label" onClick={() => select(item.id)}>
                            {item.name}
                          </button>
                          <span className="table-subtext">{toolDetail(item)}</span>
                        </div>
                      </td>
                      <td className="tool-row-version mono">
                        {item.version}
                        {item.availableVersion && (
                          <>
                            <ArrowRight aria-hidden="true" />
                            <span className="sr-only"> to </span>
                            <strong>{installationCandidate(item, previous)}</strong>
                          </>
                        )}
                      </td>
                      <td className="tool-row-status">
                        <div className="package-checks">
                          {item.updateStatus === "unknown" ? (
                            <span className="tool-status">
                              <CircleDashed aria-hidden="true" />
                              Unverified
                            </span>
                          ) : previous ? (
                            <Badge>Previous result</Badge>
                          ) : item.updateStatus === "available" ? (
                            <>
                              <Badge tone="info">Update available</Badge>
                              <UpdateKindBadge
                                installed={item.version}
                                candidate={item.availableVersion}
                              />
                            </>
                          ) : (
                            <span className="tool-status" data-tone="success">
                              <CircleCheck aria-hidden="true" />
                              Up to date
                            </span>
                          )}
                          <AdvisoryBadge
                            advisories={installationAdvisories(findings, deviceId, item)}
                          />
                          <PackageSignals
                            findings={installationFindings(findings, deviceId, item)}
                            cooldownDays={cooldownDays}
                          />
                        </div>
                      </td>
                      <td className="tool-row-action">
                        <div>
                          <GlobalToolUpdateButton item={item} updater={updater} />
                          {/* A tool that is no registry package and has no update has nothing to offer. */}
                          {(update || item.packageId) && (
                            <RowActions label={`Actions for ${item.name}`}>
                              {update ? (
                                <FindingMenuItems finding={update} project={null} {...rules} />
                              ) : (
                                <PackageMenuItems
                                  packageName={item.packageId ?? null}
                                  upgrades={[]}
                                  project={null}
                                />
                              )}
                            </RowActions>
                          )}
                          <ChevronRight className="tool-row-chevron" aria-hidden="true" />
                        </div>
                      </td>
                    </tr>
                  );
                }}
              />
            )}
            {state && manager.status !== "detected" && (
              <p className="tool-group-note">{state.description}</p>
            )}
            {manager?.error && manager.status !== "unavailable" && (
              <p className="tool-group-note error-text">{manager.error}</p>
            )}
          </section>
        );
      })}
      {inventory.system && <SystemPackagesSection system={inventory.system} />}
    </>
  );
}

export function ToolCoverage({ snapshot }: { snapshot: MonitoringSnapshot }) {
  return (
    <details className="inventory-coverage">
      <summary>Source coverage & scan evidence</summary>
      {(snapshot.inventory.managers ?? []).map(
        (manager) =>
          manager.root && (
            <p className="tool-location small" key={manager.manager}>
              <strong>{groupNames[manager.manager]} global location</strong>
              <span className="mono">{manager.root}</span>
              <span className="muted">Read {timestamp(manager.checkedAt)}</span>
            </p>
          ),
      )}
      {(snapshot.inventory.managers ?? []).map(
        (manager) =>
          (manager.nodeVersion !== undefined || manager.blockedScopes.length > 0) && (
            <p className="tool-location small" key={`facts-${manager.manager}`}>
              {manager.nodeVersion !== undefined && (
                <span>
                  Node.js on the search path:{" "}
                  <span className="mono">{manager.nodeVersion ?? "not found"}</span>
                </span>
              )}
              {manager.blockedScopes.length > 0 && (
                // These scopes point at a registry that is not the public one, so nothing is asked about them.
                <span>
                  {groupNames[manager.manager]} scopes not checked:{" "}
                  <span className="mono">{manager.blockedScopes.join(", ")}</span>
                </span>
              )}
            </p>
          ),
      )}
      <Evidence evidence={snapshot.inventory.evidence} title="Inventory collection" />
      {snapshot.inventory.updateEvidence && (
        <Evidence evidence={snapshot.inventory.updateEvidence} title="Global tool upgrade checks" />
      )}
    </details>
  );
}

/** The evidence behind one installed tool. */
export function ToolSheet({
  snapshot,
  updater,
  retained = false,
  id,
  close,
}: {
  snapshot: MonitoringSnapshot;
  updater: Updater;
  retained?: boolean;
  id: string | null;
  close: () => void;
}) {
  const { findings, inventory } = snapshot;
  const selected = inventory.installations.find((item) => item.id === id);
  if (!selected) return null;
  const previous = retained || inventory.updateEvidence?.status === "failed";
  const cooldownDays = snapshot.settings.releaseCooldownDays ?? 3;
  const deviceId = snapshot.device.id;
  const selectedUpdate = installationUpdate(findings, deviceId, selected);
  const selectedDeprecation = installationFindings(findings, deviceId, selected).find(
    (finding) => finding.kind === "lifecycle",
  );
  const selectedAdvisories = installationAdvisories(findings, deviceId, selected);
  return (
    <Dialog title="Installation evidence" onClose={close} drawer>
      <div className="tool-heading">
        <ToolIcon item={selected} />
        <h3>{selected.name}</h3>
      </div>
      <GlobalToolUpdateDetails key={selected.id} item={selected} updater={updater} />
      <GlobalToolUpdateHistory item={selected} updater={updater} />
      <dl className="details-list">
        <dt>Installation identity</dt>
        <dd className="mono">{selected.id}</dd>
        <dt>Installed version</dt>
        <dd className="mono">{selected.version}</dd>
        <dt>Available version</dt>
        <dd className="mono">{installationCandidate(selected, previous)}</dd>
        <dt>Source</dt>
        <dd>{selected.source}</dd>
        {selected.rootId && (
          <>
            <dt>Observed installation root identity</dt>
            <dd className="mono">{selected.rootId}</dd>
          </>
        )}
        {selected.origin && (
          <>
            <dt>Package origin</dt>
            <dd>{selected.origin}</dd>
          </>
        )}
        {selected.packageId && (
          <>
            <dt>Package identity</dt>
            <dd className="mono">{selected.packageId}</dd>
          </>
        )}
        {selected.updateCheckedAt && (
          <>
            <dt>Update check time</dt>
            <dd>{timestamp(selected.updateCheckedAt)}</dd>
          </>
        )}
        <dt>Scope</dt>
        <dd>{selected.scope}</dd>
        <dt>Channel</dt>
        <dd>{selected.channel}</dd>
        {selectedUpdate && <ReleaseFacts finding={selectedUpdate} cooldownDays={cooldownDays} />}
        {selectedDeprecation && (
          <>
            <dt>Installed version deprecation</dt>
            <dd>{selectedDeprecation.description}</dd>
          </>
        )}
        {selectedAdvisories.length > 0 && (
          <>
            <dt>Known advisories for the installed version</dt>
            <dd>
              <ul>
                {selectedAdvisories.map((finding) => {
                  const url = safeExternalUrl(finding.advisoryUrl);
                  return (
                    <li key={finding.id}>
                      <span>{finding.description}</span>
                      {finding.availableVersion && (
                        <>
                          {" · fixed in "}
                          <span className="mono">{finding.availableVersion}</span>
                        </>
                      )}
                      {url && (
                        <>
                          {" · "}
                          <a href={url} target="_blank" rel="noreferrer">
                            {advisoryName(url)}
                          </a>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </dd>
          </>
        )}
      </dl>
      <Evidence level={3} evidence={snapshot.inventory.evidence} />
      {snapshot.inventory.updateEvidence && (
        <Evidence
          level={3}
          evidence={snapshot.inventory.updateEvidence}
          title="Global tool upgrade checks"
        />
      )}
      <p className="notice warning">
        Background monitoring reads the owner's saved global locations. Inaccessible folders and
        unverified package origins retain previous evidence without claiming a fresh check.
      </p>
    </Dialog>
  );
}
