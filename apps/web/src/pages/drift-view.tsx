import { useMemo } from "react";
import { ArrowDown, Check } from "lucide-react";
import type { Project } from "@versionstead/contracts/monitoring";
import { ToolIcon } from "../components/tool-icons";
import { useLiveMonitoringSnapshot, useMonitoring } from "../monitoring";
import { pcUpdateHold, plural, uniqueRowLabels } from "../monitoring-view";
import { behindFirst, usageAction, type driftCoverage, type DriftRow } from "../version-drift";
import { parseSemver } from "../versions";
import { CommandBlock, Dialog, EmptyState, UpdateKindBadge } from "../ui";
import { byText, PagedTable, useTableSort } from "./shared";

/** One target's versions of a package: aligned, behind, or a newer prerelease the row leaves alone. */
function DriftCell({ row, subjectId }: { row: DriftRow; subjectId: string }) {
  const versions = new Map(
    row.usages
      .filter((usage) => usage.subjectId === subjectId)
      .map((usage) => [usage.version, usage.behind]),
  );
  if (!versions.size)
    return (
      <td className="muted">
        <span aria-hidden="true">—</span>
        <span className="sr-only">Not in use</span>
      </td>
    );
  return (
    <td>
      <span className="drift-versions">
        {[...versions].map(([version, behind]) => (
          <span key={version} className="drift-version" data-behind={behind || undefined}>
            {behind ? (
              <ArrowDown aria-hidden="true" />
            ) : version === row.target ? (
              <Check aria-hidden="true" />
            ) : null}
            {version}
            {behind && <span className="sr-only"> (behind)</span>}
          </span>
        ))}
      </span>
    </td>
  );
}

/** Packages in use at several versions, with a column for each project; a row opens its copies. */
export function VersionDriftTable({
  rows,
  coverage,
  projects,
  deviceId,
  computers,
  search,
  select,
}: {
  rows: readonly DriftRow[];
  coverage: ReturnType<typeof driftCoverage>;
  projects: readonly Project[];
  deviceId: string;
  /** The connected PCs, each a column when one of its global tools is in a row. */
  computers: readonly { id: string; label: string }[];
  search: string;
  select: (key: string) => void;
}) {
  const visible = useMemo(
    () =>
      rows.filter((row) =>
        `${row.packageName} ${row.usages.map((usage) => `${usage.subjectLabel} ${usage.name}`).join(" ")}`
          .toLowerCase()
          .includes(search),
      ),
    [rows, search],
  );
  const sort = useTableSort("drift", visible, driftSorts);
  if (!visible.length)
    return rows.length > 0 ? (
      <EmptyState level={3} title="No drifting packages match this search">
        <p>
          Search matches package names, aliases, and the projects that use them. Clear the search to
          see all {plural(rows.length, "drifting package")}.
        </p>
      </EmptyState>
    ) : (
      <EmptyState
        level={3}
        title={
          coverage.compared > 0
            ? "No version drift in compared packages"
            : "No versions to compare yet"
        }
      >
        <p>
          {coverage.compared > 0
            ? `${plural(coverage.compared, "package")} with more than one copy ${coverage.compared === 1 ? "resolves" : "each resolve"} to one version. `
            : "No package has more than one copy in collected evidence. "}
          Only direct registry dependencies, and npm, Bun and pnpm global tools, with SemVer
          versions are compared.
        </p>
        {coverage.unchecked.length > 0 && (
          <p>Not compared, no successful scan yet: {coverage.unchecked.join(", ")}.</p>
        )}
        {coverage.earlier.length > 0 && (
          <p>
            Compared from earlier evidence, the latest scan did not succeed:{" "}
            {coverage.earlier.join(", ")}.
          </p>
        )}
      </EmptyState>
    );
  const labels = uniqueRowLabels(
    projects,
    (project) => project.name,
    (project) => project.id,
  );
  const inUse = new Set(visible.flatMap((row) => row.usages.map((usage) => usage.subjectId)));
  const columns = [
    ...projects.map((project) => ({ id: project.id, label: labels.get(project.id) })),
    { id: deviceId, label: "This PC" },
    ...computers.map((computer) => ({ id: computer.id, label: computer.label })),
  ].filter((column) => inUse.has(column.id));
  return (
    <PagedTable
      key={search}
      label="Version drift"
      head={
        <tr>
          {sort.th("Package")}
          {columns.map((column) => (
            <th scope="col" key={column.id}>
              {column.label}
            </th>
          ))}
          <th scope="col">
            <span className="sr-only">Align to</span>
          </th>
        </tr>
      }
      rows={sort.rows}
      renderRow={(row) => (
        <tr key={row.key}>
          <td>
            <div className="dependency-name">
              <ToolIcon item={{ name: row.packageName, packageId: row.packageName }} />
              <div>
                <button className="item-label" onClick={() => select(row.key)}>
                  {row.packageName}
                </button>
                {row.scope === "global" && (
                  <span className="table-subtext">
                    Global tool ·{" "}
                    {[...new Set(row.usages.map((usage) => usage.where))].join(" and ")}
                  </span>
                )}
              </div>
            </div>
          </td>
          {columns.map((column) => (
            <DriftCell key={column.id} row={row} subjectId={column.id} />
          ))}
          <td>
            <button
              className="text-link"
              aria-label={`Align to ${row.target}: ${row.packageName}`}
              onClick={() => select(row.key)}
            >
              Align to {row.target}
            </button>
          </td>
        </tr>
      )}
    />
  );
}

/** Every copy of one package, its version, and the command that moves it to the version the row aligns to. */
export function VersionDriftDetails({ row, close }: { row: DriftRow; close: () => void }) {
  const { connection } = useMonitoring();
  const snapshot = useLiveMonitoringSnapshot();
  const hold = pcUpdateHold(connection === "connected", snapshot);
  const basis =
    parseSemver(row.target)?.pre.length === 0
      ? "the newest stable version in use"
      : "the newest prerelease in use, since no stable version is in use";
  return (
    <Dialog title="Version drift" onClose={close} drawer>
      <h3 className="detail-title">{row.packageName}</h3>
      <p>
        Copies align to <span className="mono">{row.target}</span>: {basis}.
      </p>
      <p>
        Each command moves one older copy to it; run a project command in that project's folder. A
        copy at or newer than it is left as it is. Versionstead never runs these commands.
      </p>
      <p className="muted small">
        Versions come from each target's latest collected evidence; a target that failed or was
        never scanned may be out of date.
        {row.scope === "global" && snapshot?.inventory.evidence.status === "partial" && (
          <>
            {" "}
            This PC's last scan was partial: a global location it could not read keeps the copies
            from an earlier scan, so a copy listed here may be out of date.
          </>
        )}
      </p>
      {/* A list, not a table: the sheet is too narrow for four columns beside a command. */}
      <ul aria-label={`${row.packageName} copies`} className="mt-4 grid gap-3">
        {behindFirst(row.usages).map((usage, index) => {
          const action = usageAction(row, usage, hold);
          return (
            // The project root and a workspace folder named "root" read alike, and copies identical
            // in everything shown can only be told apart by their position.
            <li
              key={`${usage.subjectId}:${usage.where}:${usage.name}:${usage.version}:${usage.command ?? ""}:${index}`}
              className="grid gap-1.5 border-b border-border pb-3 last:border-b-0 last:pb-0"
            >
              <div className="flex flex-wrap items-baseline gap-x-2">
                <strong>{usage.subjectLabel}</strong>
                <span className="mono small">{usage.where}</span>
              </div>
              {usage.name !== row.packageName && (
                <span className="muted small mono">Alias: {usage.name}</span>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <span className="mono">{usage.version}</span>
                {usage.behind && (
                  <UpdateKindBadge installed={usage.version} candidate={row.target} />
                )}
              </div>
              {action === "unchanged" ? (
                <span className="muted small">No change needed</span>
              ) : action === "elsewhere" ? (
                <span className="small">
                  No command here: update it on that PC, or from its page in Versionstead.
                </span>
              ) : action === "none" ? (
                <span className="small">
                  No safe command (an alias, a source that is not the registry, or a workspace path
                  that cannot be quoted)
                </span>
              ) : action === "held" ? (
                <span className="small">{hold} before copying a command.</span>
              ) : (
                <CommandBlock
                  command={usage.command!}
                  label={`Copy align command for ${usage.subjectLabel} ${usage.where}`}
                />
              )}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

const driftSorts = { Package: byText((row: DriftRow) => row.packageName) };
