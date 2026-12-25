import type { Installation, MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import { ApplicationProvider } from "./application";
import { SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { Toaster } from "./components/ui/toast";
import { MonitoringProvider } from "./monitoring";
import { ThisPc } from "./pages/this-pc-page";

const at = "2026-10-08T00:00:00Z";
const evidence = {
  status: "complete" as const,
  lastAttempt: at,
  lastSuccess: at,
  coverage: [],
  errors: [],
};
const tool = (over: Partial<Installation>): Installation => ({
  id: "claude",
  name: "Claude Code",
  version: "2.1.353",
  vendor: "claude",
  source: "Claude installer",
  scope: "user",
  channel: "Stable",
  availableVersion: null,
  updateStatus: "current",
  ...over,
});
const npm = {
  vendor: undefined,
  manager: "npm",
  origin: "registry",
  source: "npm global",
} as const;
const snapshot: MonitoringSnapshot = {
  protocolVersion: 1,
  runtime: {
    startedAt: at,
    mode: "interactive",
    host: "session",
    platform: "win32",
    nextScanAt: null,
  },
  device: { id: "pc", label: "My PC", platform: "win32" },
  settings: {
    paused: false,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: {
    collector: "npm-bun-global-v1",
    evidence,
    updateEvidence: evidence,
    managers: [
      {
        manager: "npm",
        status: "detected",
        version: "11.21.3",
        root: "C:\\npm\\node_modules",
        registry: "public",
        blockedScopes: [],
        checkedAt: at,
        error: null,
      },
      {
        manager: "bun",
        status: "unavailable",
        version: null,
        root: null,
        registry: "unknown",
        blockedScopes: [],
        checkedAt: at,
        error: "Bun's global location could not be read.",
      },
    ],
    installations: [
      tool({}),
      tool({ ...npm, id: "a", name: "alpha", packageId: "alpha", updateStatus: "unknown" }),
      tool({
        ...npm,
        id: "z",
        name: "zeta",
        packageId: "zeta",
        version: "1.0.0",
        availableVersion: "2.0.0",
        updateStatus: "available",
      }),
    ],
  },
  projects: [],
  findings: [],
  history: [],
  notifications: [],
  scanProgress: { active: null, queued: [] },
};
// A fresh root for each test: one that was emptied does not render the page again.
let host: HTMLElement;
let root: Root;
afterEach(() => {
  root.unmount();
  host.remove();
  vi.restoreAllMocks();
});

function show(data: MonitoringSnapshot = snapshot) {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"rev-1"' },
      });
    if (url.endsWith("/api/monitoring/progress"))
      return json({
        revision: "rev-1",
        scanProgress: data.scanProgress,
        notificationSummary: null,
        notificationNextAt: null,
      });
    if (url.endsWith("/api/monitoring")) return json(data);
    return new Response("not found", { status: 404 });
  });
  const rootRoute = createRootRoute();
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/pc", component: ThisPc }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/pc"] }),
  });
  root.render(
    <Toaster>
      <SharedTooltipProvider>
        <MonitoringProvider>
          <ApplicationProvider>
            <RouterProvider router={router as never} />
          </ApplicationProvider>
        </MonitoringProvider>
      </SharedTooltipProvider>
    </Toaster>,
  );
}

test("a tool with a known advisory says so on its row, in its details, and in the line about what was checked", async () => {
  const checked = {
    ...evidence,
    coverage: ["OSV npm version queries: 2/2 global tools"],
  };
  show({
    ...snapshot,
    inventory: { ...snapshot.inventory, evidence: checked, updateEvidence: checked },
    findings: [
      {
        id: "flaw",
        kind: "advisory",
        severity: "high",
        subjectId: "pc",
        subjectLabel: "My PC",
        name: "zeta",
        packageName: "zeta",
        installedVersion: "1.0.0",
        availableVersion: "1.5.0",
        source: "OSV",
        description: "zeta leaks a secret",
        advisoryUrl: "https://osv.dev/vulnerability/GHSA-zeta-0001",
        detectedAt: at,
        lastSeenAt: at,
      },
    ],
  });
  await expect.element(page.getByText("1 known advisory", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText(/2 npm and Bun tools were checked.*1 has a known advisory/))
    .toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "zeta" }));
  await expect.element(page.getByText("zeta leaks a secret")).toBeVisible();
  await expect.element(page.getByRole("link", { name: /GHSA-zeta-0001/ })).toBeVisible();
});

test("This PC opens on every tool, grouped with updates first, and a click anywhere on a row opens it", async () => {
  show();
  await expect.element(page.getByRole("button", { name: "Claude Code" })).toBeVisible();
  const names = () =>
    [...document.querySelectorAll(".tool-row .item-label")].map((item) => item.textContent);
  expect(names()).toEqual(["Claude Code", "zeta", "alpha"]);
  // Claude's mark, then initials for tools that have none.
  expect(document.querySelectorAll(".tool-row .tool-icon svg").length).toBe(1);
  expect(
    [...document.querySelectorAll(".tool-icon-monogram")].map((item) => item.textContent),
  ).toEqual(["ZA", "AA"]);
  await expect.element(page.getByText("1 update available")).toBeVisible();
  // The result line is about updates only, and the page says what it does not cover.
  await expect
    .element(page.getByText(/Installed versions are not checked for known vulnerabilities/))
    .toBeVisible();

  // An unreadable manager stays in view under a filter that leaves it no rows.
  await userEvent.click(page.getByRole("button", { name: /^Updates available/ }));
  expect(names()).toEqual(["zeta"]);
  await expect.element(page.getByText("Bun's global location could not be read.")).toBeVisible();

  const cell = document.querySelector(".tool-row-version")!.getBoundingClientRect();
  const target = document.elementFromPoint(cell.right - 4, cell.top + cell.height / 2);
  expect(target?.textContent).toBe("zeta");
  (target as HTMLElement).click();
  await expect.element(page.getByText("Installation evidence")).toBeVisible();
});
