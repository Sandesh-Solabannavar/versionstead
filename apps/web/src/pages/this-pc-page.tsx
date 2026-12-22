import { useDeferredValue, useEffect, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowRight,
  ArrowUpCircle,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  TriangleAlert,
} from "lucide-react";
import type { Installation } from "@versionstead/contracts/monitoring";
import { ToolIcon } from "../components/tool-icons";
import { useMonitoring } from "../monitoring";
import {
  GlobalToolUpdateButton,
  GlobalToolUpdateDetails,
  UpdateAllButton,
  UpdateAllProgress,
  useGlobalToolUpdates,
} from "../global-tool-updates";
import {
  filterInstallations,
  globalToolSourceState,
  groupInstallations,
  installationCandidate,
  installationFindings,
  installationUpdate,
  pcHeadline,
  pcUpdateState,
  plural,
  restartAdvice,
  type InventoryFilter,
} from "../monitoring-view";
import {
  Badge,
  Dialog,
  EmptyState,
  Evidence,
  PageHeading,
  ReleaseFacts,
  ScanProgress,
  StaleBadge,
  Input,
  timestamp,
  UpdateKindBadge,
} from "../ui";
import {
  CancelScanButton,
  ExportButton,
  noFindings,
  PackageSignals,
  PagedTable,
  ScanButton,
  SelectControl,
} from "./shared";
const filters: { value: InventoryFilter; label: string }[] = [
  { value: "all", label: "All tools" },
  { value: "updates", label: "Updates available" },
  { value: "current", label: "Up to date" },
  { value: "unverified", label: "Unverified" },
];
const groupNames = { vendor: "AI tools", npm: "npm", bun: "Bun", other: "Other tools" } as const;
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

export function ThisPc() {
  const { snapshot, connection } = useMonitoring();
  const updater = useGlobalToolUpdates();
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query);
  const [source, setSource] = useState("all");
  const [filter, setFilter] = useState<InventoryFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // A link to one installation (the command palette) opens its evidence sheet once, then the address
  // goes back to plain /pc.
  const { item: requestedItem } = useSearch({ from: "/pc" });
  const navigate = useNavigate({ from: "/pc" });
  const [openedItem, setOpenedItem] = useState<string | undefined>(undefined);
  if (requestedItem !== openedItem) {
    setOpenedItem(requestedItem);
    if (requestedItem) setSelectedId(requestedItem);
  }
  useEffect(() => {
    if (requestedItem) void navigate({ search: {}, replace: true, resetScroll: false });
  }, [requestedItem, navigate]);
  const installations = snapshot?.inventory.installations ?? [];
  const findings = snapshot?.findings ?? noFindings;
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const deviceId = snapshot?.device.id ?? "";
  const selected = installations.find((item) => item.id === selectedId);
  const selectedFindings = selected ? installationFindings(findings, deviceId, selected) : [];
  const selectedUpdate = selected ? installationUpdate(findings, deviceId, selected) : undefined;
  const selectedDeprecation = selectedFindings.find((finding) => finding.kind === "lifecycle");
  const managers = snapshot?.inventory.managers ?? [];
  const visible = filterInstallations(installations, filter, source, search);
  const unscanned = snapshot?.inventory.evidence.lastAttempt === null && installations.length === 0;
  const unverified = installations.filter((item) => item.updateStatus === "unknown").length;
  const emptyUpdateState = snapshot ? pcUpdateState(snapshot.inventory) : null;
  const headline = snapshot ? pcHeadline(snapshot.inventory) : null;
  const HeadlineIcon = headlineIcons[headline?.tone ?? "neutral"];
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
  const previous = snapshot?.inventory.updateEvidence?.status === "failed";
  const lastChecked =
    (snapshot?.inventory.updateEvidence ?? snapshot?.inventory.evidence)?.lastSuccess ?? null;
  return (
    <>
      <PageHeading
        title="This PC"
        description="Globally installed npm and Bun tools and AI coding CLIs, their installed versions, and available updates."
        actions={
          <>
            <UpdateAllButton updater={updater} />
            <ExportButton initialScope={{ kind: "pc" }} />
            <ScanButton target="pc" />
          </>
        }
      />
      <ScanProgress
        snapshot={snapshot}
        connected={connection === "connected"}
        kind="pc"
        live
        cancel={<CancelScanButton />}
      />
      {updater.error && (
        <p role="alert" className="error-text small mb-4">
          {updater.error}
        </p>
      )}
      <UpdateAllProgress updater={updater} />
      {updater.runs.length > 0 && (
        <div className="panel panel-body mb-4" aria-label="Global tool updates" aria-live="polite">
          {updater.runs.map((run) => (
            <p
              key={`${run.rootId}:${run.name}`}
              className={run.status === "failed" ? "small error-text" : "small"}
            >
              {run.message}
            </p>
          ))}
        </div>
      )}
      {snapshot && snapshot.inventory.collector !== "npm-bun-global-v1" ? (
        <EmptyState title="Global tool scanner update required">
          <p>
            Restart monitoring to detect global tools.{" "}
            {restartAdvice(
              snapshot.runtime.host,
              Boolean(window.versionstead),
              snapshot.runtime.platform,
            )}
          </p>
        </EmptyState>
      ) : snapshot && unscanned ? (
        <EmptyState
          title="Scan this PC to check your global tools"
          action={<ScanButton target="pc" label="Scan this PC" />}
        >
          <p>
            Detect npm and Bun, read their global packages, find AI coding CLIs, and check public
            versions. Scans do not install or upgrade anything.
          </p>
        </EmptyState>
      ) : snapshot ? (
        <>
          <div className="tools-summary" data-tone={headline?.tone}>
            <HeadlineIcon className="tools-summary-icon" aria-hidden="true" />
            <div>
              <p className="tools-summary-title">{headline?.text}</p>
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
              {unverified > 0 && (
                <p className="muted small">
                  Unverified means no confirmed update result, as for private, linked and
                  unsupported packages. See the scan evidence below.
                </p>
              )}
              {!updater.desktop &&
                installations.some((item) => item.updateStatus === "available") && (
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
                  : (emptyUpdateState?.title ?? "Global tool checking unavailable")
              }
              action={<ScanButton target="pc" />}
            >
              <p>
                {installations.length > 0 && (narrowed || filter !== "updates")
                  ? "Change the update filter, source, or search to see other collected global tools."
                  : emptyUpdateState?.description}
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
                    renderRow={(item) => (
                      <tr key={item.id} className="tool-row">
                        <td className="tool-row-name">
                          <ToolIcon item={item} />
                          <div className="min-w-0">
                            {/* Stretched over the row by CSS, so a click anywhere opens the details. */}
                            <button className="item-label" onClick={() => setSelectedId(item.id)}>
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
                            <PackageSignals
                              findings={installationFindings(findings, deviceId, item)}
                              cooldownDays={cooldownDays}
                            />
                          </div>
                        </td>
                        <td className="tool-row-action">
                          <div>
                            <GlobalToolUpdateButton item={item} updater={updater} />
                            <ChevronRight className="tool-row-chevron" aria-hidden="true" />
                          </div>
                        </td>
                      </tr>
                    )}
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
          <details className="inventory-coverage">
            <summary>Source coverage & scan evidence</summary>
            {managers.map(
              (manager) =>
                manager.root && (
                  <p className="tool-location small" key={manager.manager}>
                    <strong>{groupNames[manager.manager]} global location</strong>
                    <span className="mono">{manager.root}</span>
                    <span className="muted">Read {timestamp(manager.checkedAt)}</span>
                  </p>
                ),
            )}
            <Evidence evidence={snapshot.inventory.evidence} title="Inventory collection" />
            {snapshot.inventory.updateEvidence && (
              <Evidence
                evidence={snapshot.inventory.updateEvidence}
                title="Global tool upgrade checks"
              />
            )}
          </details>
        </>
      ) : (
        <EmptyState title="Global tool inventory unavailable">
          <p>Connect to the local coordinator to read collected global tools.</p>
        </EmptyState>
      )}
      {selected && (
        <Dialog title="Installation evidence" onClose={() => setSelectedId(null)} drawer>
          <div className="tool-heading">
            <ToolIcon item={selected} />
            <h3>{selected.name}</h3>
          </div>
          <GlobalToolUpdateDetails key={selected.id} item={selected} updater={updater} />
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
            {selectedUpdate && (
              <ReleaseFacts finding={selectedUpdate} cooldownDays={cooldownDays} />
            )}
            {selectedDeprecation && (
              <>
                <dt>Installed version deprecation</dt>
                <dd>{selectedDeprecation.description}</dd>
              </>
            )}
          </dl>
          {snapshot && <Evidence level={3} evidence={snapshot.inventory.evidence} />}
          {snapshot?.inventory.updateEvidence && (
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
      )}
    </>
  );
}
