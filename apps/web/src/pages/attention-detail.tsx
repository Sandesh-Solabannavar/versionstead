import { ExternalLink, Laptop, ShieldAlert, ShieldCheck } from "lucide-react";
import { projectScanInterval } from "@versionstead/contracts/attention";
import type { Finding, Project, ScanEvidence } from "@versionstead/contracts/monitoring";
import {
  installedCopies,
  onlyStale,
  packageRole,
  providerReported,
  type FindingSection,
  type PackageItem,
} from "../attention-queue";
import { ToolIcon } from "../components/tool-icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { useMonitoring } from "../monitoring";
import {
  advisoryName,
  advisoryTitle,
  plural,
  ruleLabel,
  type AttentionGroup,
} from "../monitoring-view";
import { ProjectBadge } from "../project-icons";
import { dependencyWhyCommand, indirectFix, indirectPath } from "../upgrade-commands";
import {
  Badge,
  Button,
  CommandBlock,
  Evidence,
  EvidenceBadge,
  RowActions,
  safeExternalUrl,
  StaleBadge,
  timestamp,
  UpdateKindBadge,
} from "../ui";
import { FindingsTable } from "./finding-views";
import { PackageMenuItems, RuleMenuItems, ScanButton } from "./shared";
import { Severity } from "./split-view";

export function TargetIcon({ group }: { group: Pick<AttentionGroup, "project"> }) {
  return group.project ? (
    <ProjectBadge project={group.project} />
  ) : (
    <span className="target-icon" aria-hidden="true">
      <Laptop />
    </span>
  );
}

/** Says when a target's evidence is too old to rely on. */
function TargetStale({
  project,
  lastSuccess,
}: {
  /** Null for This PC. */
  project: Pick<Project, "schedule"> | null;
  lastSuccess: string | null;
}) {
  const { snapshot } = useMonitoring();
  return (
    snapshot && (
      <StaleBadge
        lastSuccess={lastSuccess}
        intervalMinutes={
          project
            ? projectScanInterval(project, snapshot.settings)
            : snapshot.settings.pcIntervalMinutes
        }
      />
    )
  );
}

function TargetBadges({ group }: { group: AttentionGroup }) {
  return (
    <>
      <TargetStale project={group.project} lastSuccess={group.evidence.lastSuccess} />
      {group.queued && <Badge tone="info">Queued</Badge>}
    </>
  );
}

type PackageActions = {
  item: PackageItem;
  busy: boolean;
  snooze: (findings: readonly Finding[], days: 7 | 30 | 90) => void;
  snoozeUntil: (findings: readonly Finding[]) => void;
  ignore: (findings: readonly Finding[]) => void;
};

/** A package row's own menu: everything its detail offers, without opening it. */
export function PackageRowMenu({ item, busy, snooze, snoozeUntil, ignore }: PackageActions) {
  const { connection } = useMonitoring();
  const held = busy || connection !== "connected";
  return (
    <>
      <PackageMenuItems
        packageName={item.packageName}
        upgrades={item.fix?.commands ?? []}
        project={item.project}
        // shortcut: the issue describes the package's most severe advisory, list the others in it when asked for.
        issueFor={item.advisories[0]}
      />
      {([7, 30, 90] as const).map((days) => (
        <MenuItem key={days} disabled={held} onClick={() => snooze(item.ruleTargets, days)}>
          Snooze {days} days
        </MenuItem>
      ))}
      <MenuItem disabled={held} onClick={() => snoozeUntil(item.ruleTargets)}>
        Snooze until a date…
      </MenuItem>
      <MenuItem disabled={held} onClick={() => ignore(item.ruleTargets)}>
        Ignore…
      </MenuItem>
    </>
  );
}

export function PackageDetail({
  item,
  checkedAt,
  alsoIn,
  busy,
  openPackage,
  openFinding,
  snooze,
  snoozeUntil,
  ignore,
}: PackageActions & {
  checkedAt: string | null;
  alsoIn: readonly PackageItem[];
  openPackage: (key: string) => void;
  openFinding: (findingId: string) => void;
}) {
  const { connection } = useMonitoring();
  const { fix, advisories } = item;
  const held = busy || connection !== "connected";
  const complete = fix?.covered === advisories.length;
  const copies = installedCopies(advisories);
  // The repository's provider names no installed version, so nothing is built from its alert.
  const reported = providerReported(item);
  const why =
    item.project && !reported ? dependencyWhyCommand(item.project, item.packageName) : null;
  const indirect =
    item.project && !item.direct.length && !reported
      ? indirectFix(item.project, item.name, item.packageName, copies)
      : null;
  const own = item.direct.length > 0 || !item.project || reported;
  const path = indirectPath(advisories);
  return (
    <>
      <div className="split-detail-head">
        <ToolIcon item={{ name: item.name, packageId: item.packageName ?? item.name }} />
        <div>
          <h2>{item.name}</h2>
          <p className="muted">
            {item.subjectLabel} · {packageRole(item)}
          </p>
        </div>
        <div className="split-detail-actions">
          <Menu>
            <MenuTrigger
              disabled={held}
              render={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={held}
                  aria-label={`Snooze ${item.name}`}
                />
              }
            >
              Snooze
            </MenuTrigger>
            <MenuPopup>
              {([7, 30, 90] as const).map((days) => (
                <MenuItem key={days} onClick={() => snooze(item.ruleTargets, days)}>
                  {days} days
                </MenuItem>
              ))}
              <MenuItem onClick={() => snoozeUntil(item.ruleTargets)}>Until a date…</MenuItem>
            </MenuPopup>
          </Menu>
          <Button
            size="sm"
            variant="outline"
            disabled={held}
            onClick={() => ignore(item.ruleTargets)}
          >
            Ignore…
          </Button>
          <RowActions label={`More actions for ${item.name}`}>
            <PackageMenuItems
              packageName={item.packageName}
              upgrades={[]}
              project={item.project}
              issueFor={item.advisories[0]}
            />
          </RowActions>
        </div>
      </div>
      {item.retained && (
        <p className="notice warning">
          The last scan did not finish, so these advisories are from an earlier one.
        </p>
      )}
      {fix ? (
        <div className="fix-card">
          <div className="fix-steps">
            {fix.steps.map((step) => (
              <dl key={step.from}>
                <div>
                  <dt>Installed</dt>
                  <dd>{step.from}</dd>
                </div>
                <div>
                  <dt>Update to</dt>
                  <dd>
                    {step.to} <UpdateKindBadge installed={step.from} candidate={step.to} />
                  </dd>
                </div>
              </dl>
            ))}
            <p className="fix-result" data-tone={complete ? "success" : "warning"}>
              {complete ? <ShieldCheck aria-hidden="true" /> : <ShieldAlert aria-hidden="true" />}
              {complete
                ? advisories.length === 1
                  ? "Listed fix for this advisory"
                  : `Listed fix for all ${advisories.length} advisories`
                : `Listed fix for ${fix.covered} of ${plural(advisories.length, "advisory", "advisories")}`}
            </p>
          </div>
          <ul className="fix-commands">
            {fix.commands.map((option) => (
              <li key={option.command}>
                {fix.commands.length > 1 && <span className="muted small">{option.where}</span>}
                <CommandBlock
                  command={option.command}
                  label={`Copy update command for ${item.name} in ${option.where}`}
                />
              </li>
            ))}
          </ul>
          <p className="muted small">
            Versionstead does not run this.
            {fix.newer && ` ${fix.newer} is also available.`}
          </p>
        </div>
      ) : (
        <div className="fix-card">
          <h3>
            {own
              ? copies.some((copy) => copy.fix)
                ? "No command to copy"
                : "No fixed version listed"
              : "Another package brings this in"}
          </h3>
          <p className="muted">
            {own
              ? copies.some((copy) => copy.fix)
                ? reported
                  ? `${item.advisories[0]!.source.split(" ")[0]} reports the alert without the installed version, so no command is built. Update it in ${item.advisories[0]!.manifestPath} with the package manager that owns that file.`
                  : item.project
                    ? "It is an alias, comes from another source, or sits in a workspace path that cannot be quoted safely. Update it in the project's own files."
                    : "It is installed under another name, so no command is safe to copy. Update it with the package manager that installed it."
                : "The advisory lists no version that fixes it. Read the advisory for a workaround, or plan a replacement."
              : `${path.via ? `Brought in by ${path.via}. ` : ""}${
                  !indirect
                    ? "Update the package that depends on it, or add an override in this project."
                    : path.refresh === true
                      ? "Refresh it: every package that depends on it accepts a fixed version."
                      : path.refresh === false
                        ? "A refresh is not enough: a package that depends on it does not accept the fixed version. Update what brings it in, or add the override."
                        : `Refresh it first. That is enough when the packages that depend on it accept ${indirect.to}.`
                }`}
          </p>
          {indirect && (
            <>
              {path.refresh !== false && (
                <CommandBlock
                  command={indirect.update}
                  label={`Copy update command for ${item.name}`}
                />
              )}
              <p className="muted">
                {path.refresh === false
                  ? `Add this to ${indirect.file}`
                  : `If the installed version does not change, add this to ${indirect.file}`}
                , merged into any overrides already there, and install again.
                {indirect.major && " It moves every copy, one of them to another major version."}
                {item.project?.packageManager === "pnpm" &&
                  " pnpm 9 and older read it from pnpm.overrides in package.json."}
              </p>
              <CommandBlock
                command={indirect.override}
                label={`Copy override for ${item.name}`}
                copied="Override copied."
              />
              <p className="muted small">Versionstead does not run or add these.</p>
            </>
          )}
          <ul className="fix-copies">
            {copies.map((copy) => (
              <li key={copy.version}>
                <span className="mono">{copy.version ?? "Unknown version"}</span>
                <span className="muted">{plural(copy.advisories, "advisory", "advisories")}</span>
                <span>
                  {copy.fix ? (
                    <>
                      Fixed in <span className="mono">{copy.fix}</span>
                      {copy.unlisted > 0 && ` · ${copy.unlisted} with no listed fix`}
                    </>
                  ) : (
                    "No fixed version listed"
                  )}
                </span>
              </li>
            ))}
          </ul>
          {!item.direct.length && why && (
            <>
              <p className="muted small">To see what depends on it, run this in the project:</p>
              <CommandBlock command={why} label={`Copy command that explains ${item.name}`} />
            </>
          )}
        </div>
      )}
      <h3 className="split-detail-title">
        Advisories <span className="muted">{advisories.length}</span>
      </h3>
      <ul className="advisory-list">
        {advisories.map((finding) => {
          const url = safeExternalUrl(finding.advisoryUrl);
          return (
            <li key={finding.id}>
              <Severity severity={finding.severity} />
              <div>
                <button className="item-label" onClick={() => openFinding(finding.id)}>
                  {advisoryTitle(finding)}
                </button>
                {copies.length > 1 && (
                  <span className="table-subtext mono">{finding.installedVersion}</span>
                )}
              </div>
              {finding.knownExploitedSince && <Badge tone="error">Known exploited</Badge>}
              {url && (
                <a href={url} target="_blank" rel="noreferrer">
                  {advisoryName(url)}
                  <ExternalLink aria-hidden="true" />
                </a>
              )}
            </li>
          );
        })}
      </ul>
      <p className="split-detail-foot">
        <span>Source: {[...new Set(advisories.map((finding) => finding.source))].join(", ")}</span>
        <span>
          Checked {timestamp(checkedAt)}{" "}
          <TargetStale project={item.project} lastSuccess={checkedAt} />
        </span>
        {alsoIn.length > 0 && (
          <span>
            Also in{" "}
            {alsoIn.map((other, index) => (
              <span key={other.key}>
                {index > 0 && ", "}
                <button className="text-link" onClick={() => openPackage(other.key)}>
                  {other.subjectLabel}
                </button>
              </span>
            ))}
          </span>
        )}
      </p>
    </>
  );
}

type TableProps = Pick<
  Parameters<typeof FindingsTable>[0],
  | "cooldownDays"
  | "rules"
  | "selectable"
  | "compact"
  | "selectedIds"
  | "onToggleSelect"
  | "onToggleGroup"
  | "select"
  | "snoozeUntil"
  | "ignore"
>;

/** Findings of one kind, in a table for each target they belong to. */
export function FindingSections({
  sections,
  tableKey,
  retained,
  level = 3,
  ...table
}: TableProps & {
  sections: readonly FindingSection[];
  /** Changes with the filter and search, so each table starts at its first page. */
  tableKey: string;
  retained: (group: AttentionGroup) => boolean;
  level?: 2 | 3;
}) {
  const Heading = `h${level}` as const;
  return sections.map(({ group, findings }) => (
    <section className="finding-section" key={group.id}>
      <div className="finding-section-head">
        <TargetIcon group={group} />
        <Heading>{group.kind === "pc" ? "This PC" : group.label}</Heading>
        <EvidenceBadge status={group.evidence.status} />
        <TargetBadges group={group} />
        <ScanButton
          compact
          target={group.kind === "pc" ? "pc" : "projects"}
          {...(group.project ? { projectId: group.id } : {})}
          subject={group.kind === "pc" ? "this PC" : group.label}
        />
      </div>
      <FindingsTable
        key={tableKey}
        label={`${group.label} findings`}
        findings={findings}
        project={group.project}
        retained={retained(group)}
        {...table}
      />
    </section>
  ));
}

/** A target whose checks have gaps: what is missing, and a rescan. */
export function GapDetail({
  group,
  snoozeUntil,
  ignore,
  openFinding,
  onRuleApplied,
}: {
  group: AttentionGroup;
  snoozeUntil: (findings: readonly Finding[]) => void;
  ignore: (finding: Finding) => void;
  openFinding: (findingId: string) => void;
  onRuleApplied: () => void;
}) {
  const { snapshot } = useMonitoring();
  const label = group.kind === "pc" ? "This PC" : group.label;
  const gaps = group.findings.filter((finding) => finding.kind === "coverage");
  const updateEvidence = group.kind === "pc" ? snapshot?.inventory.updateEvidence : undefined;
  // A gap's description already holds the scan's errors, so the evidence below repeats none of them.
  const unsaid = (evidence: ScanEvidence) => ({
    ...evidence,
    errors: evidence.errors.filter(
      (error) => !gaps.some((finding) => finding.description.includes(error)),
    ),
  });
  return (
    <>
      <div className="split-detail-head">
        <TargetIcon group={group} />
        <div>
          <h2>{label}</h2>
          <p className="muted">
            {onlyStale(group)
              ? "The evidence is older than twice its scan interval, so newer problems may be missing."
              : "Checks that did not finish could hide a problem."}
          </p>
        </div>
        <div className="split-detail-actions">
          <TargetBadges group={group} />
          <ScanButton
            compact
            target={group.kind === "pc" ? "pc" : "projects"}
            {...(group.project ? { projectId: group.id } : {})}
            label="Scan again"
            subject={group.kind === "pc" ? "this PC" : group.label}
          />
        </div>
      </div>
      {gaps.map((finding) => {
        const rule = snapshot?.findingRules?.find((item) => item.id === finding.ruleId);
        return (
          <div className="notice warning gap-note" key={finding.id}>
            <div>
              <p>{finding.description}</p>
              {rule && <Badge>{ruleLabel(rule)}</Badge>}
            </div>
            <Button variant="ghost" size="compact" onClick={() => openFinding(finding.id)}>
              View scan details
            </Button>
            <RowActions label={`Snooze options for ${label} incomplete checks`}>
              <RuleMenuItems
                finding={finding}
                snoozeUntil={snoozeUntil}
                ignore={ignore}
                onRuleApplied={onRuleApplied}
              />
            </RowActions>
          </div>
        );
      })}
      <Evidence
        level={3}
        evidence={unsaid(
          group.kind === "pc" && snapshot ? snapshot.inventory.evidence : group.evidence,
        )}
        {...(group.project ? { inputFingerprint: group.project.inputFingerprint ?? null } : {})}
      />
      {updateEvidence && (
        <Evidence level={3} evidence={unsaid(updateEvidence)} title="Global tool upgrade checks" />
      )}
    </>
  );
}
