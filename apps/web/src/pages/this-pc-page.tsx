import { useDeferredValue, useEffect, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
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
  installationCandidate,
  installationFindings,
  installationUpdate,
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
export function ThisPc() {
  const { snapshot, connection } = useMonitoring();
  const updater = useGlobalToolUpdates();
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query);
  const [source, setSource] = useState("all");
  const [filter, setFilter] = useState<InventoryFilter>("updates");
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
  const updates = installations.filter((item) => item.updateStatus === "available").length;
  const unverified = installations.filter((item) => item.updateStatus === "unknown").length;
  const emptyUpdateState = snapshot ? pcUpdateState(snapshot.inventory) : null;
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
          <section className="manager-statuses" aria-label="Global package managers">
            {managers.map((manager) => {
              const state = globalToolSourceState(manager);
              return (
                <div className="panel panel-body" key={manager.manager}>
                  <div className="coverage-row">
                    <h2>{manager.manager === "npm" ? "npm" : "Bun"}</h2>
                    <Badge tone={state.tone}>{state.label}</Badge>
                  </div>
                  <p className="muted small">{state.description}</p>
                  {manager.status === "detected" && (
                    <p className="small">
                      {plural(
                        installations.filter((item) => item.manager === manager.manager).length,
                        "global tool",
                      )}{" "}
                      collected
                    </p>
                  )}
                  {manager.error && manager.status !== "unavailable" && (
                    <p className="small error-text">{manager.error}</p>
                  )}
                  {manager.root && (
                    <details className="inventory-coverage">
                      <summary>Configured global location</summary>
                      <p className="mono small">{manager.root}</p>
                      <p className="muted small">Source evidence: {timestamp(manager.checkedAt)}</p>
                    </details>
                  )}
                </div>
              );
            })}
          </section>
          <div className="inventory-summary">
            <p>
              <strong>
                {snapshot.inventory.updateEvidence?.status === "complete" ||
                snapshot.inventory.updateEvidence?.status === "partial"
                  ? `${plural(updates, "global tool update")} available`
                  : previous
                    ? plural(updates, "previously recorded global tool update")
                    : snapshot.inventory.evidence.status === "scanning"
                      ? "Checking global tool updates"
                      : snapshot.inventory.updateEvidence?.status === "not-scanned"
                        ? "Ready to check for updates"
                        : "Update checks unavailable"}
              </strong>{" "}
              · {plural(installations.length, "global installation")}
              {unverified > 0 ? ` · ${unverified} unverified` : ""}
              {lastChecked && (
                <>
                  {" "}
                  · Last successful check {timestamp(lastChecked)}{" "}
                  <StaleBadge
                    lastSuccess={lastChecked}
                    intervalMinutes={snapshot.settings.pcIntervalMinutes}
                  />
                </>
              )}
            </p>
            <p className="muted small">
              Blank update cells mean no verified result. Review source coverage below before
              treating a check as complete.
            </p>
            {!updater.desktop && updates > 0 && (
              <p className="muted small">Updates run in the Versionstead desktop app.</p>
            )}
          </div>
          <div className="table-toolbar">
            <div className="inventory-filters">
              <label className="filter-control">
                <span>Show</span>
                <SelectControl
                  label="Global tool update filter"
                  value={filter}
                  onChange={(value) => setFilter(value as InventoryFilter)}
                  items={[
                    { value: "updates", label: "Updates available" },
                    { value: "all", label: "All global tools" },
                    { value: "current", label: "Up to date at checked source" },
                    { value: "unverified", label: "Unverified" },
                  ]}
                />
              </label>
              <label className="filter-control">
                <span>Source</span>
                <SelectControl
                  label="Global tool source"
                  value={source}
                  onChange={setSource}
                  items={[
                    { value: "all", label: "All sources" },
                    { value: "npm", label: "npm" },
                    { value: "bun", label: "Bun" },
                    { value: "vendor", label: "AI tools" },
                  ]}
                />
              </label>
            </div>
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
          {visible.length === 0 ? (
            <EmptyState
              title={
                source !== "all" || search.trim() || filter !== "updates"
                  ? "No global tools match this filter"
                  : (emptyUpdateState?.title ?? "Global tool checking unavailable")
              }
              action={<ScanButton target="pc" />}
            >
              <p>
                {source !== "all" || search.trim() || filter !== "updates"
                  ? "Change the update filter, source, or search to see other collected global tools."
                  : emptyUpdateState?.description}
              </p>
            </EmptyState>
          ) : (
            <>
              <PagedTable
                key={`${filter}:${source}:${search}`}
                label="Globally installed tools"
                head={
                  <tr>
                    <th scope="col">Global tool</th>
                    <th scope="col">Installed</th>
                    <th scope="col">Available</th>
                    <th scope="col">Manager / channel</th>
                    <th scope="col">Update check</th>
                    <th scope="col">
                      <span className="sr-only">Update package</span>
                    </th>
                  </tr>
                }
                rows={visible}
                renderRow={(item) => (
                  <tr key={item.id}>
                    <td>
                      <button className="item-label" onClick={() => setSelectedId(item.id)}>
                        {item.name}
                      </button>
                      <span className="table-subtext">
                        {item.manager ? `${item.manager} global installation` : item.source}
                      </span>
                    </td>
                    <td className="mono">{item.version}</td>
                    <td className="mono">{installationCandidate(item, previous)}</td>
                    <td>
                      {item.source}
                      <span className="table-subtext">{item.channel}</span>
                    </td>
                    <td>
                      <div className="package-checks">
                        {item.updateStatus !== "unknown" && (
                          <>
                            <Badge tone={item.updateStatus === "available" ? "info" : "neutral"}>
                              {previous
                                ? "Previous result"
                                : item.updateStatus === "available"
                                  ? "Update available"
                                  : "Current at source"}
                            </Badge>
                            {item.updateStatus === "available" && !previous && (
                              <UpdateKindBadge
                                installed={item.version}
                                candidate={item.availableVersion}
                              />
                            )}
                          </>
                        )}
                        <PackageSignals
                          findings={installationFindings(findings, deviceId, item)}
                          cooldownDays={cooldownDays}
                        />
                      </div>
                    </td>
                    <td>
                      <GlobalToolUpdateButton item={item} updater={updater} />
                    </td>
                  </tr>
                )}
              />
              <p className="table-note">
                A tool installed through both npm and Bun appears separately. Installed versions
                come from each global location; private, linked, and unsupported packages remain
                unverified.
              </p>
            </>
          )}
          <details className="inventory-coverage">
            <summary>Source coverage & scan evidence</summary>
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
          <h3>{selected.name}</h3>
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
