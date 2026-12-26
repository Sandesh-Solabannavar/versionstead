import { useState } from "react";
import { CheckCircle2, Circle, FolderPlus, GitBranch, Play, ShieldCheck } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { AddProjectDialog } from "../add-project";
import { useApplication } from "../application";
import { useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { plural } from "../monitoring-view";
import { Button, PageHeading } from "../ui";
import { ScanButton } from "./shared";

/**
 * Non-blocking, reopenable quick-start checklist for new workspaces.
 * Guides the owner through verifying the local coordinator, adding local folders or
 * connecting GitHub/GitLab, and running the first read-only scan.
 */
export function Welcome() {
  const { connection, snapshot, pending } = useMonitoring();
  const { snapshot: application } = useApplication();
  const [adding, setAdding] = useState(false);

  const coordinatorReady = connection === "connected" && snapshot !== null;
  const projectCount = snapshot?.projects.length ?? 0;
  const connectedProviders =
    application?.providers.filter((provider) => provider.enabled && provider.account).length ?? 0;
  const hasSources = projectCount > 0 || connectedProviders > 0;
  const hasScanned =
    Boolean(snapshot?.inventory.evidence.lastSuccess) ||
    Boolean(snapshot?.projects.some((project) => project.evidence.lastSuccess !== null));

  const completedSteps = [coordinatorReady, hasSources, hasScanned].filter(Boolean).length;

  return (
    <>
      <PageHeading
        title="Welcome to Versionstead"
        description="Get read-only visibility into installed tools and project dependencies on this PC, connected repositories, and paired computers."
        actions={
          <Button variant="outline" render={<Link to="/" />}>
            Go to Needs attention
          </Button>
        }
      />

      <section className="setting-section" aria-label="Quick start checklist">
        <h2>Setup checklist · {completedSteps} of 3 complete</h2>
        <div className="setting-group">
          <div className="preference-row">
            <div className="flex items-start gap-3">
              {coordinatorReady ? (
                <CheckCircle2
                  size={18}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-[var(--success)]"
                />
              ) : (
                <Circle
                  size={18}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-[var(--muted)]"
                />
              )}
              <div>
                <h3>
                  1. Verify local coordinator{" "}
                  <span className="sr-only">
                    ({coordinatorReady ? "complete" : "not yet complete"})
                  </span>
                </h3>
                <p className="muted small">
                  {coordinatorReady
                    ? `Connected to ${snapshot.device.label} (${snapshot.runtime.host === "boot-task" ? "background service" : "session host"}).`
                    : "Waiting for your local loopback coordinator. Background scans stay read-only and never run project scripts."}
                </p>
              </div>
            </div>
            <Button variant="outline" render={<Link to="/service" />}>
              <ShieldCheck size={14} aria-hidden="true" />
              Service status
            </Button>
          </div>

          <div className="preference-row">
            <div className="flex items-start gap-3">
              {hasSources ? (
                <CheckCircle2
                  size={18}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-[var(--success)]"
                />
              ) : (
                <Circle
                  size={18}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-[var(--muted)]"
                />
              )}
              <div>
                <h3>
                  2. Add local projects or connect source control{" "}
                  <span className="sr-only">({hasSources ? "complete" : "not yet complete"})</span>
                </h3>
                <p className="muted small">
                  {hasSources
                    ? `${plural(projectCount, "selected project")} and ${plural(connectedProviders, "connected provider")}.`
                    : "Select local npm, pnpm, Yarn, or Bun folders, or connect read-only GitHub or GitLab repositories."}
                </p>
              </div>
            </div>
            <div className="row-actions">
              <Button
                variant="outline"
                disabled={connection !== "connected" || pending.has(actionKeys.addProject)}
                onClick={() => setAdding(true)}
              >
                <FolderPlus size={14} aria-hidden="true" />
                Add local project
              </Button>
              <Button variant="ghost" render={<Link to="/settings/source-control" />}>
                <GitBranch size={14} aria-hidden="true" />
                Source control
              </Button>
            </div>
          </div>

          <div className="preference-row">
            <div className="flex items-start gap-3">
              {hasScanned ? (
                <CheckCircle2
                  size={18}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-[var(--success)]"
                />
              ) : (
                <Circle
                  size={18}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-[var(--muted)]"
                />
              )}
              <div>
                <h3>
                  3. Run your first read-only scan{" "}
                  <span className="sr-only">({hasScanned ? "complete" : "not yet complete"})</span>
                </h3>
                <p className="muted small">
                  {hasScanned
                    ? "Initial evidence collected. Review findings under Needs attention or adjust schedules in Settings."
                    : "Inspect installed global tools and selected lockfiles without installing or modifying packages."}
                </p>
              </div>
            </div>
            <div className="row-actions">
              <ScanButton target="all" label={hasScanned ? "Scan again" : "Run first scan"} />
              {hasScanned && (
                <Button variant="primary" render={<Link to="/" />}>
                  <Play size={14} aria-hidden="true" />
                  Review findings
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      {adding && <AddProjectDialog close={() => setAdding(false)} added={() => {}} />}
    </>
  );
}
