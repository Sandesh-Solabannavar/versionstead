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
    .element(page.getByText(/2 npm, Bun and pnpm tools were checked.*1 has a known advisory/))
    .toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "zeta" }));
  await expect.element(page.getByText("zeta leaks a secret")).toBeVisible();
  await expect.element(page.getByRole("link", { name: /GHSA-zeta-0001/ })).toBeVisible();
});

const system = {
  updater: "pacman" as const,
  installed: 914,
  foreign: 2,
  held: 1,
  updates: [{ name: "linux", installed: "6.12.1-1", available: "6.12.2-1" }],
  listsCheckedAt: at,
  refreshed: true,
};

test("system packages: what pacman holds an update for, the command that applies it, and what is not checked", async () => {
  show({ ...snapshot, inventory: { ...snapshot.inventory, system } });
  const section = page.getByRole("region", { name: "System packages" });
  await expect.element(section.getByText("914 installed with pacman")).toBeVisible();
  await expect.element(section.getByText(/1 update in the package lists, checked/)).toBeVisible();
  await expect.element(section.getByRole("cell", { name: "linux", exact: true })).toBeVisible();
  await expect.element(section.getByText("6.12.2-1")).toBeVisible();
  await expect.element(section.getByText("sudo pacman -Syu")).toBeVisible();
  await expect
    .element(section.getByText(/2 installed from outside the repositories.*1 update held back/))
    .toBeVisible();
  await expect
    .element(section.getByText(/Security advisories for system packages are not checked/))
    .toBeVisible();
});

test("package lists a scan could not refresh are named as this PC's own, with their age", async () => {
  show({
    ...snapshot,
    inventory: {
      ...snapshot.inventory,
      system: { ...system, foreign: 0, held: 0, updates: [], refreshed: false },
    },
  });
  const section = page.getByRole("region", { name: "System packages" });
  await expect
    .element(section.getByText(/No updates in this PC's own package lists, last refreshed/))
    .toBeVisible();
  await expect.element(section.getByText(/newer updates may exist/)).toBeVisible();
  expect(section.getByText("sudo pacman -Syu").elements().length).toBe(0);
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
  // A PC with no system package manager read has no section for one.
  expect(page.getByRole("region", { name: "System packages" }).elements().length).toBe(0);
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

test("the coverage notes name this PC's Node.js version and the scopes left unchecked", async () => {
  show({
    ...snapshot,
    inventory: {
      ...snapshot.inventory,
      managers: snapshot.inventory.managers!.map((item) =>
        item.manager === "npm"
          ? { ...item, nodeVersion: "24.1.0", blockedScopes: ["@acme", "@corp"] }
          : item,
      ),
    },
  });
  await expect.element(page.getByRole("button", { name: "Claude Code" })).toBeVisible();
  const coverage = document.querySelector(".inventory-coverage")!.textContent;
  expect(coverage).toContain("Node.js on the search path: 24.1.0");
  expect(coverage).toContain("npm scopes not checked: @acme, @corp");
});

test("a tool row has a menu: its package's links, and snoozing its update without leaving This PC", async () => {
  show({
    ...snapshot,
    findings: [
      {
        id: "zeta-update",
        kind: "update",
        severity: "low",
        subjectId: "pc",
        subjectLabel: "My PC",
        name: "zeta",
        packageName: "zeta",
        installedVersion: "1.0.0",
        availableVersion: "2.0.0",
        source: "npm global",
        description: "zeta 2.0.0 is available",
        advisoryUrl: null,
        detectedAt: at,
        lastSeenAt: at,
      },
    ],
  });
  await expect.element(page.getByRole("button", { name: "Actions for zeta" })).toBeVisible();
  // A tool that is no registry package and has no update has nothing to offer, so no empty menu.
  expect(page.getByRole("button", { name: "Actions for Claude Code" }).elements().length).toBe(0);

  // A package with no update finding still gets its links, and nothing to snooze.
  await userEvent.click(page.getByRole("button", { name: "Actions for alpha" }));
  await expect.element(page.getByRole("menuitem", { name: "Open on npm" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: "Snooze 7 days" }).elements().length).toBe(0);
  await userEvent.keyboard("{Escape}");

  await userEvent.click(page.getByRole("button", { name: "Actions for zeta" }));
  await expect.element(page.getByRole("menuitem", { name: "Open on npm" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Ignore…" })).toBeVisible();
  await userEvent.click(page.getByRole("menuitem", { name: "Snooze 7 days" }));
  await vi.waitFor(() => {
    const sent = vi
      .mocked(fetch)
      .mock.calls.find(([input]) => String(input).endsWith("/api/findings/rules"));
    expect(JSON.parse(String(sent?.[1]?.body))).toEqual({
      findingId: "zeta-update",
      mode: "snooze",
      days: 7,
    });
  });
  // The menu did not open the row's details.
  expect(page.getByText("Installation evidence").elements().length).toBe(0);
});

test("a long release-wait note stays inside its own cell, beside the button and under the version", async () => {
  const seen = new Date().toISOString();
  show({
    ...snapshot,
    findings: [
      {
        id: "zeta-update",
        kind: "update",
        severity: "low",
        subjectId: "pc",
        subjectLabel: "My PC",
        name: "zeta",
        packageName: "zeta",
        installedVersion: "1.0.0",
        availableVersion: "2.0.0",
        source: "npm global",
        description: "zeta 2.0.0 is available",
        advisoryUrl: null,
        detectedAt: seen,
        lastSeenAt: seen,
      },
    ],
  });
  const note = page.getByText(/^Release date unknown, first seen/);
  const overlap = (a: DOMRect, b: DOMRect) =>
    a.left < b.right - 0.5 &&
    b.left < a.right - 0.5 &&
    a.top < b.bottom - 0.5 &&
    b.top < a.bottom - 0.5;
  // 1100 is the page beside the sidebar in a 1440 px window.
  for (const width of [1100, 390]) {
    await page.viewport(width, 900);
    await expect.element(note).toBeVisible();
    const chip = note.element();
    const row = chip.closest("tr")!;
    const box = chip.getBoundingClientRect();
    const cell = chip.closest("td")!.getBoundingClientRect();
    expect(box.left, `${width}px: left edge`).toBeGreaterThanOrEqual(cell.left - 0.5);
    expect(box.right, `${width}px: right edge`).toBeLessThanOrEqual(cell.right + 0.5);
    for (const other of row.querySelectorAll(".tool-row-version strong, .tool-row-action button"))
      expect(overlap(box, other.getBoundingClientRect()), `${width}px: ${other.textContent}`).toBe(
        false,
      );
    // The new version is shown whole.
    const version = row.querySelector(".tool-row-version")!;
    expect(version.scrollWidth, `${width}px: version`).toBeLessThanOrEqual(version.clientWidth);
  }
});
