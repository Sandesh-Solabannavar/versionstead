import type {
  Finding,
  MonitoringProgress,
  MonitoringSnapshot,
} from "@versionstead/contracts/monitoring";
import { useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { AddProjectDialog, useDroppedFolder } from "./add-project";
import { ApplicationProvider } from "./application";
import { SharedTooltip, SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { Toaster, toast } from "./components/ui/toast";
import { coordinatorEvents } from "./lib/coordinator-events";
import {
  createWorkspaceFocusController,
  focusNeighborRow,
  workspaceAreaProps,
} from "./lib/workspace-focus";
import {
  MonitoringProvider,
  useLiveMonitoringSnapshot,
  useMonitoring,
  useScanTargetsSnapshot,
} from "./monitoring";
import { pcUpdateHold } from "./monitoring-view";
import { Attention } from "./pages/attention-page";
import { RuleMenuItems } from "./pages/shared";
import { CommandBlock, Dialog, RowActions } from "./ui";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.restoreAllMocks();
});

test("RuleMenuItems snooze toast uses a dedicated id, never leaks Undo onto action-feedback, and Undo deletes the rule", async () => {
  const finding: Finding = {
    id: "finding-1",
    kind: "update",
    severity: "info",
    subjectId: "pc",
    subjectLabel: "This PC",
    name: "typescript",
    packageName: "typescript",
    installedVersion: "5.8.0",
    availableVersion: "5.9.0",
    source: "npm global",
    description: "Update available",
    detectedAt: "2026-10-08T00:00:00Z",
    lastSeenAt: "2026-10-08T00:00:00Z",
    advisoryUrl: null,
  };
  const baseSnapshot: MonitoringSnapshot = {
    protocolVersion: 1,
    runtime: {
      startedAt: "2026-10-08T00:00:00Z",
      mode: "interactive",
      host: "session",
      platform: "linux",
      nextScanAt: null,
    },
    device: { id: "pc", label: "My PC", platform: "linux" },
    settings: {
      paused: false,
      pcIntervalMinutes: 360,
      projectIntervalMinutes: 60,
      notifyNewFindings: true,
    },
    inventory: {
      collector: "npm-bun-global-v1",
      evidence: {
        status: "complete",
        lastAttempt: "2026-10-08T00:00:00Z",
        lastSuccess: "2026-10-08T00:00:00Z",
        coverage: [],
        errors: [],
      },
      installations: [],
    },
    projects: [],
    findings: [finding],
    history: [],
    notifications: [],
    scanProgress: { active: null, queued: [] },
  };
  const deletedUrls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/api/monitoring/progress")) {
      return new Response(
        JSON.stringify({
          revision: "rev-1",
          scanProgress: { active: null, queued: [] },
          notificationSummary: null,
          notificationNextAt: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/monitoring")) {
      return new Response(JSON.stringify(baseSnapshot), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"rev-1"' },
      });
    }
    if (url.endsWith("/api/findings/rules") && method === "POST") {
      return new Response(
        JSON.stringify({
          id: "rule-42",
          scope: { subjectId: "pc", kind: "update", packageName: "typescript" },
          mode: "snooze",
          until: "2026-10-15T00:00:00Z",
          createdAt: "2026-10-08T00:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/findings/rules/rule-42") && method === "DELETE") {
      deletedUrls.push(url);
      return new Response(JSON.stringify({ accepted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  root.render(
    <MonitoringProvider>
      <Toaster>
        <RowActions label="Actions for typescript">
          <RuleMenuItems finding={finding} snoozeUntil={() => {}} ignore={() => {}} />
        </RowActions>
      </Toaster>
    </MonitoringProvider>,
  );

  const actionsTrigger = page.getByRole("button", { name: "Actions for typescript" });
  await expect.element(actionsTrigger).toBeVisible();
  await userEvent.click(actionsTrigger);
  const snoozeItem = page.getByRole("menuitem", { name: /Snooze 7 days/i });
  await expect.element(snoozeItem).toBeVisible();
  await userEvent.click(snoozeItem);

  const undoBtn = page.getByRole("button", { name: "Undo" });
  await expect.element(undoBtn).toBeVisible();

  toast.add({
    id: "action-feedback",
    title: "Upgrade command copied.",
    type: "success",
  });
  await expect.element(page.getByText("Upgrade command copied.")).toBeVisible();

  const feedbackToast = Array.from(document.querySelectorAll('[data-slot="toast"]')).find((el) =>
    el.textContent?.includes("Upgrade command copied."),
  );
  expect(feedbackToast).toBeTruthy();
  expect(feedbackToast?.querySelector('[data-slot="toast-action"]')).toBeNull();

  // Dismiss the newer frontmost toast so the underlying snooze toast's Undo button is clickable.
  toast.close("action-feedback");
  await expect
    .poll(() =>
      Array.from(document.querySelectorAll('[data-slot="toast"]')).some((el) =>
        el.textContent?.includes("Upgrade command copied."),
      ),
    )
    .toBe(false);

  await userEvent.click(undoBtn);
  await expect.poll(() => deletedUrls.length).toBe(1);
  expect(deletedUrls[0]).toMatch(/\/api\/findings\/rules\/rule-42$/);
});

test("SharedTooltip portals inside an open native modal dialog so it stays in the top layer", async () => {
  root.render(
    <SharedTooltipProvider>
      <Dialog title="Modal with tooltip" onClose={() => {}}>
        <SharedTooltip content="Exact local scan timestamp">
          <button type="button">Inspect time</button>
        </SharedTooltip>
      </Dialog>
    </SharedTooltipProvider>,
  );

  const trigger = page.getByRole("button", { name: "Inspect time" });
  await expect.element(trigger).toBeVisible();
  const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
  expect(dialog).toBeTruthy();
  await userEvent.hover(trigger);

  await expect.poll(() => document.querySelector('[data-slot="tooltip-popup"]')).toBeTruthy();
  const popup = document.querySelector('[data-slot="tooltip-popup"]')!;
  expect(dialog!.contains(popup)).toBe(true);
  expect(popup.textContent).toContain("Exact local scan timestamp");
});

test("workspace focus controller cycles visible landmarks and focusNeighborRow never steals unrelated focus", async () => {
  root.render(
    <div>
      <header {...workspaceAreaProps("titlebar", 0)}>
        <button type="button">Titlebar button</button>
      </header>
      <aside {...workspaceAreaProps("sidebar", 1)}>
        <a href="#nav" aria-current="page">
          Active nav
        </a>
      </aside>
      <main id="content" {...workspaceAreaProps("content", 2)}>
        <input type="search" aria-label="Filter findings" />
        <ul>
          <li data-finding-row="f-1" tabIndex={-1}>
            <button type="button">First finding</button>
          </li>
          <li data-finding-row="f-2" tabIndex={-1}>
            <button type="button">Second finding</button>
          </li>
        </ul>
      </main>
    </div>,
  );

  await expect.element(page.getByRole("button", { name: "Titlebar button" })).toBeVisible();
  const controller = createWorkspaceFocusController(document);
  try {
    expect(controller.cycle(1)).toBe(true);
    expect(document.activeElement?.textContent).toBe("Titlebar button");
    expect(controller.cycle(1)).toBe(true);
    expect(document.activeElement?.textContent).toBe("Active nav");
    expect(controller.cycle(1)).toBe(true);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Filter findings");
    expect(controller.cycle(-1)).toBe(true);
    expect(document.activeElement?.textContent).toBe("Active nav");

    // When focus is inside the removed row, focusNeighborRow moves to the neighbor row's control.
    const firstBtn = page.getByRole("button", { name: "First finding" }).element() as HTMLElement;
    firstBtn.focus();
    focusNeighborRow(document, ["f-2"], 0, "f-1");
    expect(document.activeElement?.textContent).toBe("Second finding");

    // When the user already moved focus into the search box, focusNeighborRow must NOT steal it.
    const search = page
      .getByRole("searchbox", { name: "Filter findings" })
      .element() as HTMLElement;
    search.focus();
    focusNeighborRow(document, ["f-2"], 0, "f-1");
    expect(document.activeElement).toBe(search);
  } finally {
    controller.dispose();
  }
});

test("queueing a PC scan with an unchanged snapshot revision updates live and scan-target consumers", async () => {
  const baseSnapshot: MonitoringSnapshot = {
    protocolVersion: 1,
    runtime: {
      startedAt: "2026-10-08T00:00:00Z",
      mode: "interactive",
      host: "session",
      platform: "linux",
      nextScanAt: null,
    },
    device: { id: "pc", label: "My PC", platform: "linux" },
    settings: {
      paused: false,
      pcIntervalMinutes: 360,
      projectIntervalMinutes: 60,
      notifyNewFindings: true,
    },
    inventory: {
      collector: "npm-bun-global-v1",
      evidence: {
        status: "complete",
        lastAttempt: "2026-10-08T00:00:00Z",
        lastSuccess: "2026-10-08T00:00:00Z",
        coverage: [],
        errors: [],
      },
      installations: [],
    },
    projects: [],
    findings: [],
    history: [],
    notifications: [],
    scanProgress: { active: null, queued: [] },
  };
  let progressPayload: MonitoringProgress = {
    revision: "rev-1",
    scanProgress: { active: null, queued: [] },
    notificationSummary: null,
    notificationNextAt: null,
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/api/monitoring/progress")) {
      return new Response(JSON.stringify(progressPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/monitoring")) {
      return new Response(JSON.stringify(baseSnapshot), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"rev-1"' },
      });
    }
    return new Response("not found", { status: 404 });
  });

  function Probe() {
    const { connection, refresh } = useMonitoring();
    const targets = useScanTargetsSnapshot();
    const live = useLiveMonitoringSnapshot();
    return (
      <div>
        <span data-testid="queued-count">{targets?.scanProgress?.queued.length ?? 0}</span>
        <span data-testid="pc-hold">
          {pcUpdateHold(connection === "connected", live) ?? "clear"}
        </span>
        <button type="button" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
    );
  }

  root.render(
    <MonitoringProvider>
      <Probe />
    </MonitoringProvider>,
  );

  await expect.element(page.getByTestId("pc-hold")).toHaveTextContent("clear");
  expect(page.getByTestId("queued-count").element().textContent).toBe("0");

  // Queue a PC scan behind a running project scan WITHOUT changing the snapshot revision.
  progressPayload = {
    revision: "rev-1",
    scanProgress: {
      active: {
        targetId: "proj-1",
        targetLabel: "Proj",
        kind: "project",
        scanId: "scan-1",
        stage: "versions",
        completed: 1,
        total: 4,
        startedAt: "2026-10-08T00:00:01Z",
        updatedAt: "2026-10-08T00:00:02Z",
      },
      queued: [{ targetId: "pc", targetLabel: "This PC", kind: "pc" }],
    },
    notificationSummary: null,
    notificationNextAt: null,
  };

  await userEvent.click(page.getByRole("button", { name: "Refresh" }));
  await expect.element(page.getByTestId("queued-count")).toHaveTextContent("1");
  await expect.element(page.getByTestId("pc-hold")).not.toHaveTextContent("clear");
});

test("Attention bulk multi-select triage snoozes multiple findings and Undo deletes every created rule", async () => {
  const findings: Finding[] = [
    {
      id: "finding-a",
      kind: "update",
      severity: "info",
      subjectId: "pc",
      subjectLabel: "My PC",
      name: "typescript",
      packageName: "typescript",
      installedVersion: "5.8.0",
      availableVersion: "5.9.0",
      source: "npm global",
      description: "Update available",
      detectedAt: "2026-10-08T00:00:00Z",
      lastSeenAt: "2026-10-08T00:00:00Z",
      advisoryUrl: null,
    },
    {
      id: "finding-b",
      kind: "update",
      severity: "info",
      subjectId: "pc",
      subjectLabel: "My PC",
      name: "eslint",
      packageName: "eslint",
      installedVersion: "9.0.0",
      availableVersion: "9.1.0",
      source: "npm global",
      description: "Update available",
      detectedAt: "2026-10-08T00:00:00Z",
      lastSeenAt: "2026-10-08T00:00:00Z",
      advisoryUrl: null,
    },
  ];
  const baseSnapshot: MonitoringSnapshot = {
    protocolVersion: 1,
    runtime: {
      startedAt: "2026-10-08T00:00:00Z",
      mode: "interactive",
      host: "session",
      platform: "linux",
      nextScanAt: null,
    },
    device: { id: "pc", label: "My PC", platform: "linux" },
    settings: {
      paused: false,
      pcIntervalMinutes: 360,
      projectIntervalMinutes: 60,
      notifyNewFindings: true,
    },
    inventory: {
      collector: "npm-bun-global-v1",
      evidence: {
        status: "complete",
        lastAttempt: "2026-10-08T00:00:00Z",
        lastSuccess: "2026-10-08T00:00:00Z",
        coverage: [],
        errors: [],
      },
      installations: [],
    },
    projects: [],
    findings,
    history: [],
    notifications: [],
    scanProgress: { active: null, queued: [] },
  };
  const postedFindingIds: string[] = [];
  const deletedUrls: string[] = [];
  let ruleSeq = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/api/monitoring/progress")) {
      return new Response(
        JSON.stringify({
          revision: `rev-${ruleSeq}`,
          scanProgress: { active: null, queued: [] },
          notificationSummary: null,
          notificationNextAt: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/monitoring")) {
      return new Response(JSON.stringify(baseSnapshot), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: `"rev-${ruleSeq}"` },
      });
    }
    if (url.endsWith("/api/application")) {
      return new Response(
        JSON.stringify({
          preferences: {
            gitEnabled: true,
            automaticRepositoryScans: true,
            automaticAppUpdateChecks: false,
          },
          tools: {
            git: { available: false, version: null },
            github: { available: false, version: null },
            gitlab: { available: false, version: null },
            tailscale: { available: false, version: null },
            ssh: { available: false, version: null },
          },
          credentialStorageAvailable: true,
          credentialStorageIssue: null,
          providers: [],
          computers: [],
          sharing: {
            enabled: false,
            address: "",
            port: 4389,
            fingerprint: null,
            error: null,
            clients: [],
          },
          networkAddresses: [],
          update: {
            currentVersion: "0.4.4",
            status: "idle",
            checkedAt: null,
            latestVersion: null,
            releaseUrl: null,
            notes: null,
            error: null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/findings/rules") && method === "POST") {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { findingId: string };
      postedFindingIds.push(parsed.findingId);
      const id = `bulk-rule-${++ruleSeq}`;
      return new Response(
        JSON.stringify({
          id,
          scope: { subjectId: "pc", kind: "update", packageName: parsed.findingId },
          mode: "snooze",
          until: "2026-10-15T00:00:00Z",
          createdAt: "2026-10-08T00:00:00Z",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/findings/rules/") && method === "DELETE") {
      deletedUrls.push(url);
      return new Response(JSON.stringify({ accepted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const testRoot = createRootRoute({
    component: () => (
      <MonitoringProvider>
        <ApplicationProvider>
          <SharedTooltipProvider>
            <Attention />
            <Toaster />
          </SharedTooltipProvider>
        </ApplicationProvider>
      </MonitoringProvider>
    ),
  });
  const testIndex = createRoute({
    getParentRoute: () => testRoot,
    path: "/",
    validateSearch: () => ({}),
  });
  const testRouter = createRouter({
    routeTree: testRoot.addChildren([testIndex]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  // Wide enough for the queue and its detail side by side.
  await page.viewport(1280, 900);
  root.render(<RouterProvider router={testRouter} />);

  // Updates are the only thing in the queue, so they are open; select them all in their table.
  const selectAll = page.getByRole("checkbox", { name: /Select all findings/ });
  await userEvent.click(selectAll);

  // Bulk triage bar appears with both findings selected.
  await expect.element(page.getByText("2 findings selected")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Snooze 7 days" }));

  // Verify both rules were created (alphabetical group order: eslint, then typescript) and the single batched Undo toast appears.
  await expect.element(page.getByText(/2 findings snoozed/)).toBeVisible();
  expect(postedFindingIds).toEqual(["finding-b", "finding-a"]);

  // Clicking Undo deletes both rules created in the batch.
  await userEvent.click(page.getByRole("button", { name: "Undo" }));
  await expect.element(page.getByText(/Snooze undone for 2 findings/)).toBeVisible();
  expect(deletedUrls).toEqual([
    "/api/findings/rules/bulk-rule-1",
    "/api/findings/rules/bulk-rule-2",
  ]);
});

test("Attention bulk triage deduplicates shared-scope rules for Undo, keeps failed selections with error, and recovers focus", async () => {
  const findings: Finding[] = [
    {
      id: "finding-ws-1",
      kind: "update",
      severity: "info",
      subjectId: "proj-1",
      subjectLabel: "Monorepo",
      name: "lodash",
      packageName: "lodash",
      installedVersion: "4.17.20",
      availableVersion: "4.17.21",
      source: "npm registry",
      description: "Update available in packages/a",
      detectedAt: "2026-10-08T00:00:00Z",
      lastSeenAt: "2026-10-08T00:00:00Z",
      advisoryUrl: null,
    },
    {
      id: "finding-ws-2",
      kind: "update",
      severity: "info",
      subjectId: "proj-1",
      subjectLabel: "Monorepo",
      name: "lodash",
      packageName: "lodash",
      installedVersion: "4.17.20",
      availableVersion: "4.17.21",
      source: "npm registry",
      description: "Update available in packages/b",
      detectedAt: "2026-10-08T00:00:00Z",
      lastSeenAt: "2026-10-08T00:00:00Z",
      advisoryUrl: null,
    },
    {
      id: "finding-keep",
      kind: "update",
      severity: "info",
      subjectId: "proj-1",
      subjectLabel: "Monorepo",
      name: "zod",
      packageName: "zod",
      installedVersion: "3.22.0",
      availableVersion: "3.23.0",
      source: "npm registry",
      description: "Update available",
      detectedAt: "2026-10-08T00:00:00Z",
      lastSeenAt: "2026-10-08T00:00:00Z",
      advisoryUrl: null,
    },
  ];
  let hiddenIds = new Set<string>();
  let failZod = false;
  const deletedUrls: string[] = [];
  let ruleSeq = 0;

  const makeSnapshot = (): MonitoringSnapshot => ({
    protocolVersion: 1,
    runtime: {
      startedAt: "2026-10-08T00:00:00Z",
      mode: "interactive",
      host: "session",
      platform: "linux",
      nextScanAt: null,
    },
    device: { id: "pc", label: "My PC", platform: "linux" },
    settings: {
      paused: false,
      pcIntervalMinutes: 360,
      projectIntervalMinutes: 60,
      notifyNewFindings: true,
    },
    inventory: {
      collector: "npm-bun-global-v1",
      evidence: {
        status: "complete",
        lastAttempt: "2026-10-08T00:00:00Z",
        lastSuccess: "2026-10-08T00:00:00Z",
        coverage: [],
        errors: [],
      },
      installations: [],
    },
    projects: [
      {
        id: "proj-1",
        name: "Monorepo",
        path: "/repo/monorepo",
        mode: "maintained",
        packageManager: "pnpm",
        manifestPath: "/repo/monorepo/package.json",
        lockfilePath: "/repo/monorepo/pnpm-lock.yaml",
        evidence: {
          status: "complete",
          lastAttempt: "2026-10-08T00:00:00Z",
          lastSuccess: "2026-10-08T00:00:00Z",
          coverage: [],
          errors: [],
        },
        dependencies: [],
        createdAt: "2026-10-08T00:00:00Z",
      },
    ],
    findings: findings.map((f) => (hiddenIds.has(f.id) ? { ...f, ruleId: "r-hidden" } : f)),
    history: [],
    notifications: [],
    scanProgress: { active: null, queued: [] },
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/api/monitoring/progress")) {
      return new Response(
        JSON.stringify({
          revision: `rev-${ruleSeq}`,
          scanProgress: { active: null, queued: [] },
          notificationSummary: null,
          notificationNextAt: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/monitoring")) {
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: `"rev-${ruleSeq}"` },
      });
    }
    if (url.endsWith("/api/application")) {
      return new Response(
        JSON.stringify({
          preferences: {
            gitEnabled: true,
            automaticRepositoryScans: true,
            automaticAppUpdateChecks: false,
          },
          tools: {
            git: { available: false, version: null },
            github: { available: false, version: null },
            gitlab: { available: false, version: null },
            tailscale: { available: false, version: null },
            ssh: { available: false, version: null },
          },
          credentialStorageAvailable: true,
          credentialStorageIssue: null,
          providers: [],
          computers: [],
          sharing: {
            enabled: false,
            address: "",
            port: 4389,
            fingerprint: null,
            error: null,
            clients: [],
          },
          networkAddresses: [],
          update: {
            currentVersion: "0.4.4",
            status: "idle",
            checkedAt: null,
            latestVersion: null,
            releaseUrl: null,
            notes: null,
            error: null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/findings/rules") && method === "POST") {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { findingId: string };
      if (parsed.findingId === "finding-keep" && failZod) {
        return new Response(JSON.stringify({ error: "At most 500 rules are kept." }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      hiddenIds.add(parsed.findingId);
      const id = `shared-rule-${++ruleSeq}`;
      // Both lodash rows share one rule scope on the server; the second POST supersedes the first.
      const pkg = parsed.findingId === "finding-keep" ? "zod" : "lodash";
      return new Response(
        JSON.stringify({
          id,
          scope: { subjectId: "proj-1", kind: "update", packageName: pkg },
          mode: "snooze",
          until: "2026-10-15T00:00:00Z",
          createdAt: "2026-10-08T00:00:00Z",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/findings/rules/") && method === "DELETE") {
      deletedUrls.push(url);
      hiddenIds = new Set();
      ruleSeq++;
      return new Response(JSON.stringify({ accepted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const testRoot = createRootRoute({
    component: () => (
      <MonitoringProvider>
        <ApplicationProvider>
          <SharedTooltipProvider>
            <Attention />
            <Toaster />
          </SharedTooltipProvider>
        </ApplicationProvider>
      </MonitoringProvider>
    ),
  });
  const testIndex = createRoute({
    getParentRoute: () => testRoot,
    path: "/",
    validateSearch: () => ({}),
  });
  const testRouter = createRouter({
    routeTree: testRoot.addChildren([testIndex]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  // Wide enough for the queue and its detail side by side.
  await page.viewport(1280, 900);
  root.render(<RouterProvider router={testRouter} />);

  // Select the two lodash findings that share a rule scope.
  await expect.element(page.getByRole("checkbox", { name: /Select zod/ })).toBeVisible();
  const lodashBoxes = page.getByRole("checkbox", { name: /Select lodash/ }).all();
  expect(lodashBoxes.length).toBe(2);
  await userEvent.click(lodashBoxes[0]!);
  await userEvent.click(lodashBoxes[1]!);
  await userEvent.click(page.getByRole("button", { name: "Snooze 7 days" }));

  // Focus recovers onto the remaining zod row instead of dropping to document.body.
  await expect.element(page.getByText(/2 findings snoozed/)).toBeVisible();
  await expect
    .poll(() =>
      document.activeElement?.closest("[data-finding-row]")?.getAttribute("data-finding-row"),
    )
    .toBe("finding-keep");

  // Undo deletes ONLY the single surviving rule ID (shared-rule-2), never the superseded shared-rule-1.
  await userEvent.click(page.getByRole("button", { name: "Undo" }));
  await expect.element(page.getByText(/Snooze undone for 2 findings/)).toBeVisible();
  expect(deletedUrls).toEqual(["/api/findings/rules/shared-rule-2"]);

  // Partial/total failure keeps the failed finding selected and surfaces the server's error message.
  failZod = true;
  await userEvent.click(page.getByRole("checkbox", { name: /Select zod/ }));
  await userEvent.click(page.getByRole("button", { name: "Snooze 7 days" }));
  await expect.element(page.getByText(/At most 500 rules are kept/)).toBeVisible();
  await expect.element(page.getByText("1 finding selected")).toBeVisible();
});

test("MonitoringProvider queues an immediate follow-up read when an SSE event arrives mid-read", async () => {
  let revision = "rev-1";
  let paused = true;
  let holdSecondSnapshot = () => {};
  let secondSnapshotStarted = () => {};
  const secondSnapshotInFlight = new Promise<void>((resolve) => {
    secondSnapshotStarted = resolve;
  });
  let snapshotReads = 0;

  // Intercept coordinatorEvents.subscribe to capture MonitoringProvider's SSE callback directly.
  const capturedListeners: ((kind: "ready" | "monitoring" | "progress" | "application") => void)[] =
    [];
  vi.spyOn(coordinatorEvents, "start").mockImplementation(() => {});
  vi.spyOn(coordinatorEvents, "stop").mockImplementation(() => {});
  vi.spyOn(coordinatorEvents, "subscribe").mockImplementation((listener) => {
    capturedListeners.push(listener);
    return () => {
      const idx = capturedListeners.indexOf(listener);
      if (idx !== -1) capturedListeners.splice(idx, 1);
    };
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/api/monitoring/progress")) {
      return new Response(
        JSON.stringify({
          revision,
          scanProgress: { active: null, queued: [] },
          notificationSummary: null,
          notificationNextAt: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/monitoring")) {
      snapshotReads++;
      // Capture the response body BEFORE holding so the in-flight response carries stale paused=true.
      const capturedRevision = revision;
      const capturedBody = JSON.stringify({
        protocolVersion: 1,
        runtime: {
          startedAt: "2026-10-08T00:00:00Z",
          mode: "interactive",
          host: "session",
          platform: "linux",
          nextScanAt: null,
        },
        device: { id: "pc", label: "My PC", platform: "linux" },
        settings: {
          paused,
          pcIntervalMinutes: 360,
          projectIntervalMinutes: 60,
          notifyNewFindings: true,
        },
        inventory: {
          collector: "npm-bun-global-v1",
          evidence: {
            status: "complete",
            lastAttempt: "2026-10-08T00:00:00Z",
            lastSuccess: "2026-10-08T00:00:00Z",
            coverage: [],
            errors: [],
          },
          installations: [],
        },
        projects: [],
        findings: [],
        history: [],
        notifications: [],
        scanProgress: { active: null, queued: [] },
      } satisfies MonitoringSnapshot);
      if (snapshotReads === 2) {
        secondSnapshotStarted();
        await new Promise<void>((resolve) => {
          holdSecondSnapshot = resolve;
        });
      }
      return new Response(capturedBody, {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: `"${capturedRevision}"` },
      });
    }
    return new Response("not found", { status: 404 });
  });

  function Probe() {
    const { snapshot } = useMonitoring();
    return <span data-testid="paused-state">{String(snapshot?.settings.paused ?? "none")}</span>;
  }

  root.render(
    <MonitoringProvider>
      <Probe />
    </MonitoringProvider>,
  );

  // Wait for initial load (rev-1, paused=true).
  await expect.element(page.getByTestId("paused-state")).toHaveTextContent("true");

  // First SSE event starts a slow snapshot read (rev-2, still paused=true).
  revision = "rev-2";
  for (const fn of capturedListeners) fn("monitoring");
  await secondSnapshotInFlight;

  // Second SSE event arrives WHILE the snapshot read is still in flight (rev-3, paused=false).
  revision = "rev-3";
  paused = false;
  for (const fn of capturedListeners) fn("monitoring");

  // Release the stale rev-2 response: without readDirty, the UI stays paused=true for 5-30 s.
  holdSecondSnapshot();
  await expect
    .element(page.getByTestId("paused-state"), { timeout: 2_000 })
    .toHaveTextContent("false");
  expect(snapshotReads).toBe(3);
});

test("MonitoringProvider resets sseConnected to false and keeps 5 s polling after disconnect", async () => {
  let failReads = false;
  let statusListeners: ((connected: boolean) => void)[] = [];
  let connectedFlag = false;
  const intervals: number[] = [];

  const origSetInterval = window.setInterval.bind(window);
  vi.spyOn(window, "setInterval").mockImplementation(((fn: TimerHandler, ms?: number) => {
    if (typeof ms === "number") intervals.push(ms);
    return origSetInterval(fn, ms);
  }) as typeof window.setInterval);

  vi.spyOn(coordinatorEvents, "isConnected").mockImplementation(() => connectedFlag);
  vi.spyOn(coordinatorEvents, "subscribeStatus").mockImplementation((listener) => {
    statusListeners.push(listener);
    return () => {
      statusListeners = statusListeners.filter((item) => item !== listener);
    };
  });
  vi.spyOn(coordinatorEvents, "subscribe").mockImplementation(() => () => {});
  vi.spyOn(coordinatorEvents, "start").mockImplementation(() => {
    connectedFlag = true;
    for (const listener of [...statusListeners]) listener(true);
  });
  vi.spyOn(coordinatorEvents, "stop").mockImplementation(() => {
    if (!connectedFlag) return; // the real bus notifies only on state transitions
    connectedFlag = false;
    for (const listener of [...statusListeners]) listener(false);
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (failReads) throw new Error("network down");
    const url = String(input);
    if (url.endsWith("/api/monitoring/progress")) {
      return new Response(
        JSON.stringify({
          revision: "rev-1",
          scanProgress: { active: null, queued: [] },
          notificationSummary: null,
          notificationNextAt: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/monitoring")) {
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          runtime: {
            startedAt: "2026-10-08T00:00:00Z",
            mode: "interactive",
            host: "session",
            platform: "linux",
            nextScanAt: null,
          },
          device: { id: "pc", label: "My PC", platform: "linux" },
          settings: {
            paused: false,
            pcIntervalMinutes: 360,
            projectIntervalMinutes: 60,
            notifyNewFindings: true,
          },
          inventory: {
            collector: "npm-bun-global-v1",
            evidence: {
              status: "complete",
              lastAttempt: "2026-10-08T00:00:00Z",
              lastSuccess: "2026-10-08T00:00:00Z",
              coverage: [],
              errors: [],
            },
            installations: [],
          },
          projects: [],
          findings: [],
          history: [],
          notifications: [],
          scanProgress: { active: null, queued: [] },
        } satisfies MonitoringSnapshot),
        { status: 200, headers: { "Content-Type": "application/json", ETag: '"rev-1"' } },
      );
    }
    return new Response("not found", { status: 404 });
  });

  function Probe() {
    const { connection, refresh } = useMonitoring();
    return (
      <div>
        <span data-testid="conn-state">{connection}</span>
        <button type="button" onClick={() => void refresh()}>
          Poll
        </button>
      </div>
    );
  }

  root.render(
    <MonitoringProvider>
      <Probe />
    </MonitoringProvider>,
  );

  // Connected with SSE active -> 30 s fallback poll scheduled.
  await expect.element(page.getByTestId("conn-state")).toHaveTextContent("connected");
  expect(intervals.at(-1)).toBe(30_000);

  // A read failure transitions to disconnected -> SSE stops and poll interval drops back to 5 s (not stuck at 30 s).
  failReads = true;
  await userEvent.click(page.getByRole("button", { name: "Poll" }));
  await expect.element(page.getByTestId("conn-state")).toHaveTextContent("disconnected");
  expect(intervals.at(-1)).toBe(5_000);
});

test("when an action removes its own row, focus moves to the row after it, the one before the last, and the page for the only one", async () => {
  const show = (names: string[]) =>
    root.render(
      <main id="content" tabIndex={-1}>
        <ul>
          {names.map((name) => (
            <li key={name}>
              {name}
              <RowActions label={`Actions for ${name}`}>{null}</RowActions>
            </li>
          ))}
        </ul>
      </main>,
    );
  const menu = (name: string) => page.getByRole("button", { name: `Actions for ${name}` });
  show(["alpha", "beta", "gamma"]);
  await expect.element(menu("alpha")).toBeVisible();
  menu("alpha").element().focus();
  show(["beta", "gamma"]);
  await expect.element(menu("beta")).toHaveFocus();
  menu("gamma").element().focus();
  show(["beta"]);
  await expect.element(menu("beta")).toHaveFocus();
  show([]);
  await expect.poll(() => document.activeElement?.id).toBe("content");
});

test("the check mark after a copy goes back to the copy icon", async () => {
  vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  root.render(
    <Toaster>
      <CommandBlock command="pnpm add zod@4.0.0" label="Copy the command" />
    </Toaster>,
  );
  const button = page.getByRole("button", { name: "Copy the command" });
  const icon = () => button.element().querySelector("svg")?.getAttribute("class") ?? "";
  await expect.element(button).toBeVisible();
  expect(icon()).toContain("lucide-copy");
  await button.click();
  await expect.poll(icon).toContain("lucide-check");
  // It says the copy happened, then offers the copy again.
  await expect.poll(icon, { timeout: 4000 }).toContain("lucide-copy");
});

test("a folder dropped on the desktop window opens Add project with its path filled in, and a browser's drop is left alone", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response("down", { status: 503 }),
  );
  function Shell() {
    const [path, setPath] = useState("");
    useDroppedFolder(setPath);
    return path ? (
      <AddProjectDialog close={() => setPath("")} added={() => {}} initialPath={path} />
    ) : (
      <p>Nothing dropped</p>
    );
  }
  const testRoot = createRootRoute({
    component: () => (
      <MonitoringProvider>
        <ApplicationProvider>
          <Shell />
        </ApplicationProvider>
      </MonitoringProvider>
    ),
  });
  const testRouter = createRouter({
    routeTree: testRoot.addChildren([createRoute({ getParentRoute: () => testRoot, path: "/" })]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  root.render(<RouterProvider router={testRouter} />);
  await expect.element(page.getByText("Nothing dropped")).toBeVisible();
  const send = (type: "dragover" | "drop") => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([""], "app"));
    const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    return event;
  };

  // A browser cannot learn a dropped folder's path, so it keeps its own handling of the drop.
  expect(send("dragover").defaultPrevented).toBe(false);
  expect(send("drop").defaultPrevented).toBe(false);
  await expect.element(page.getByText("Nothing dropped")).toBeVisible();

  const seen: unknown[] = [];
  window.versionstead = {
    pathForFile: (file: unknown) => {
      seen.push(file);
      return "/home/me/app";
    },
  } as unknown as NonNullable<typeof window.versionstead>;
  try {
    // Without this the window never gets the drop.
    expect(send("dragover").defaultPrevented).toBe(true);
    expect(send("drop").defaultPrevented).toBe(true);
    await expect
      .element(page.getByRole("textbox", { name: "Local folder path" }))
      .toHaveValue("/home/me/app");
    expect(seen[0]).toBeInstanceOf(File);
    // The owner still confirms: nothing was added by the drop alone.
    await expect.element(page.getByRole("button", { name: "Add project" })).toBeVisible();
    // A second drop while the dialog is open changes nothing.
    send("drop");
    expect(seen).toHaveLength(1);
  } finally {
    delete window.versionstead;
  }
});
