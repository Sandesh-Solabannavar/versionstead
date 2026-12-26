import { useDeferredValue, useMemo, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useApplication } from "../application";
import { ToolIcon } from "../components/tool-icons";
import { computerStatus } from "../computer-evidence";
import {
  findEverywhere,
  type FindMatch,
  type FindPlace,
  type FindSource,
} from "../find-everywhere";
import { useMonitoring } from "../monitoring";
import { plural } from "../monitoring-view";
import { Badge, EmptyState, EvidenceBadge, Input, PageHeading, Table, timestamp } from "../ui";
import { WorkspaceSkeleton } from "./shared";

const roles = { direct: "Direct", indirect: "Indirect", global: "Global tool" };

/** One place: its PC, the project or global tools (a link to it), and that target's own last scan. */
function PlaceRow({
  match,
  place,
  connection,
}: {
  match: FindMatch;
  place: FindPlace;
  /** How a paired PC's connection stands, when it is not connected. */
  connection: string | undefined;
}) {
  return (
    <tr>
      <td>
        {place.computer}
        <span className="table-subtext">
          {place.computerId === null ? "This PC" : (connection ?? "Connected PC")}
        </span>
      </td>
      <td>
        {place.computerId !== null ? (
          <Link
            className="text-link"
            to="/computers/$computerId"
            params={{ computerId: place.computerId }}
          >
            {place.target}
          </Link>
        ) : place.projectId !== null ? (
          <Link
            className="text-link"
            to="/projects"
            search={{
              project: place.projectId,
              ...(place.openId ? { dependency: place.openId } : {}),
            }}
          >
            {place.target}
          </Link>
        ) : (
          <Link className="text-link" to="/pc" search={place.openId ? { item: place.openId } : {}}>
            {place.target}
          </Link>
        )}
        {place.where.length > 0 && <span className="table-subtext">{place.where.join(", ")}</span>}
      </td>
      <td>{roles[place.role]}</td>
      <td className="mono">
        {match.kind === "advisory" && `${place.packageName} `}
        {place.versions.join(", ") || "Unresolved"}
      </td>
      <td>
        {match.kind === "advisory" ? (
          place.fixedIn ? (
            `Fixed in ${place.fixedIn}`
          ) : (
            "No fix listed"
          )
        ) : place.advisories.length > 0 ? (
          <Badge tone="error">
            {plural(place.advisories.length, "known advisory", "known advisories")}
          </Badge>
        ) : null}
      </td>
      <td>
        {timestamp(place.checkedAt)}{" "}
        {place.status !== "complete" && <EvidenceBadge status={place.status} />}
      </td>
    </tr>
  );
}

/**
 * One question across everything: every project and PC that uses a package (indirect copies
 * included), or that an advisory affects, from this PC's evidence and each paired PC's last
 * evidence. Every place keeps its own scan time, and what could not be searched is named.
 */
export function FindPage() {
  const { q = "" } = useSearch({ from: "/find" });
  const navigate = useNavigate({ from: "/find" });
  const { snapshot } = useMonitoring();
  const { snapshot: application, computerEvidence } = useApplication();
  // The box keeps its own text while typing; a link that brings a new question replaces it.
  const [linked, setLinked] = useState(q);
  const [value, setValue] = useState(q);
  if (q !== linked) {
    setLinked(q);
    setValue(q);
  }
  const text = useDeferredValue(value).trim();
  const sources = useMemo<FindSource[]>(
    () => [
      ...(snapshot ? [{ computerId: null, label: snapshot.device.label, snapshot }] : []),
      ...(application?.computers ?? []).map((computer) => ({
        computerId: computer.id,
        label: computer.label,
        snapshot: computerEvidence.get(computer.id)?.snapshot ?? null,
      })),
    ],
    [snapshot, application, computerEvidence],
  );
  const result = useMemo(() => findEverywhere(text, sources), [text, sources]);
  const connections = new Map(
    (application?.computers ?? []).flatMap((computer) => {
      const { label, tone } = computerStatus(computer);
      return tone === "connected" ? [] : [[computer.id, label] as const];
    }),
  );
  const asked = text.length > 1;
  return (
    <>
      <PageHeading
        title="Find everywhere"
        description="Every project and PC that uses a package, or that an advisory affects, each with its own last scan."
      />
      <label className="monitoring-search block">
        <Search size={14} aria-hidden="true" />
        <span className="sr-only">Package name or advisory ID</span>
        <Input
          type="search"
          placeholder="Package name, or an advisory's GHSA or CVE number…"
          maxLength={200}
          value={value}
          onChange={(event) => {
            const next = event.target.value;
            setValue(next);
            setLinked(next);
            void navigate({ search: next ? { q: next } : {}, replace: true, resetScroll: false });
          }}
        />
      </label>
      {!snapshot ? (
        <WorkspaceSkeleton rows={2} />
      ) : (
        <>
          <div className="muted small mt-3 grid gap-1" role="status">
            <p>
              {asked
                ? `${plural(result.matches.length + result.more, "match", "matches")} in ${plural(result.targets, "target")} on ${plural(sources.length - result.unread.length, "PC")}: each PC's projects, indirect packages included, and its global tools.`
                : "Type at least two letters of a package name, or three of an advisory's ID."}
              {result.more > 0 &&
                ` The first ${result.matches.length} are shown; type more of the name for the rest.`}
            </p>
            {result.unread.length > 0 && (
              <p>Not searched: {result.unread.join(", ")} (no evidence received yet).</p>
            )}
            {result.unchecked.length > 0 && (
              <p>Not searched, never scanned successfully: {result.unchecked.join(", ")}.</p>
            )}
            {result.earlier.length > 0 && (
              <p>
                Searched from an earlier scan, the latest did not succeed:{" "}
                {result.earlier.join(", ")}.
              </p>
            )}
          </div>
          {asked && result.matches.length === 0 && (
            <EmptyState title={`Nothing found for “${text}”`}>
              <p>
                No package name or advisory ID in the evidence held here contains it. That is not
                proof it is unused: only what the scans above collected is searched.
              </p>
            </EmptyState>
          )}
          {result.matches.map((match) => (
            <section key={match.key} className="mt-6 grid gap-2">
              <div className="dependency-name">
                {match.kind === "package" && (
                  <ToolIcon item={{ name: match.name, packageId: match.name }} />
                )}
                <div>
                  <h2 className="text-base font-semibold">{match.name}</h2>
                  <p className="muted small">
                    {match.kind === "package"
                      ? plural(match.places.length, "place")
                      : `Advisory · ${match.detail}`}
                  </p>
                </div>
              </div>
              <Table
                label={`Places ${match.kind === "package" ? "that use" : "affected by"} ${match.name}`}
              >
                <thead>
                  <tr>
                    <th scope="col">PC</th>
                    <th scope="col">Where</th>
                    <th scope="col">Use</th>
                    <th scope="col">{match.kind === "package" ? "Versions" : "Affected"}</th>
                    <th scope="col">{match.kind === "package" ? "Advisories" : "Fix"}</th>
                    <th scope="col">Last successful scan</th>
                  </tr>
                </thead>
                <tbody>
                  {match.places.map((place) => (
                    <PlaceRow
                      key={place.key}
                      match={match}
                      place={place}
                      connection={
                        place.computerId === null ? undefined : connections.get(place.computerId)
                      }
                    />
                  ))}
                </tbody>
              </Table>
            </section>
          ))}
        </>
      )}
    </>
  );
}
