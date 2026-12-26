import { useEffect, useState } from "react";
import type { Finding } from "@versionstead/contracts/monitoring";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { decodeFindingRule } from "@versionstead/contracts/monitoring";
import { useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import {
  UpdateAllButton,
  UpdateAllProgress,
  UpdateOutputButton,
  useGlobalToolUpdates,
} from "../global-tool-updates";
import { restartAdvice } from "../monitoring-view";
import { EmptyState, PageHeading, ScanProgress } from "../ui";
import { SnoozeUntilDialog } from "./finding-views";
import { CancelScanButton, ExportButton, IgnoreFindingDialog, ScanButton } from "./shared";
import { ToolCoverage, ToolList, ToolSheet } from "./tool-list";

export function ThisPc() {
  const { snapshot, connection, pending, mutate } = useMonitoring();
  const updater = useGlobalToolUpdates();
  const [ignoring, setIgnoring] = useState<Finding | null>(null);
  const [snoozing, setSnoozing] = useState<Finding | null>(null);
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
  const unscanned =
    snapshot?.inventory.evidence.lastAttempt === null &&
    snapshot.inventory.installations.length === 0;
  return (
    <>
      <PageHeading
        title="This PC"
        description="Globally installed npm, Bun and pnpm tools and AI coding CLIs, their installed versions, and available updates."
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
              {run.status === "failed" && (
                <>
                  {" "}
                  <UpdateOutputButton
                    installationId={run.installationId}
                    name={run.name}
                    updater={updater}
                  />
                </>
              )}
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
            Detect npm and Bun, read their and pnpm&apos;s global packages, find AI coding CLIs, and
            check public versions. Scans do not install or upgrade anything.
          </p>
        </EmptyState>
      ) : snapshot ? (
        <>
          <ToolList
            snapshot={snapshot}
            updater={updater}
            scan={<ScanButton target="pc" />}
            rules={{
              snoozeUntil: ([finding]) => setSnoozing(finding ?? null),
              ignore: setIgnoring,
            }}
            select={setSelectedId}
          />
          <ToolCoverage snapshot={snapshot} />
        </>
      ) : (
        <EmptyState title="Global tool inventory unavailable">
          <p>Connect to the local coordinator to read collected global tools.</p>
        </EmptyState>
      )}
      {snapshot && (
        <ToolSheet
          snapshot={snapshot}
          updater={updater}
          id={selectedId}
          close={() => setSelectedId(null)}
        />
      )}
      {ignoring && <IgnoreFindingDialog finding={ignoring} close={() => setIgnoring(null)} />}
      {snoozing && (
        <SnoozeUntilDialog
          findings={[snoozing]}
          saving={pending.has(actionKeys.findingRule(snoozing.id))}
          close={() => setSnoozing(null)}
          onSubmit={(until, fail) =>
            void mutate(
              "/api/findings/rules",
              { findingId: snoozing.id, mode: "snooze", until },
              decodeFindingRule,
              "Finding snoozed. It is listed under Snoozed & ignored.",
              "POST",
              { key: actionKeys.findingRule(snoozing.id), onError: fail },
            ).then((result) => {
              if (result) setSnoozing(null);
            })
          }
        />
      )}
    </>
  );
}
