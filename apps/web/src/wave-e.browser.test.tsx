import type {
  Finding,
  MonitoringProgress,
  MonitoringSnapshot,
} from "@versionstead/contracts/monitoring";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import { SharedTooltip, SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { Toaster, toast } from "./components/ui/toast";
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
import { RuleMenuItems } from "./pages/shared";
import { Dialog, RowActions } from "./ui";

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
          <RuleMenuItems finding={finding} ignore={() => {}} />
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
