import type {
  Dependency,
  Finding,
  MonitoringSnapshot,
  Project,
} from "@versionstead/contracts/monitoring";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import { AppearanceProvider } from "./theme";
import { ApplicationProvider } from "./application";
import { SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { Toaster } from "./components/ui/toast";
import { MonitoringProvider } from "./monitoring";
import { attentionSearch } from "./monitoring-view";
import { Attention } from "./pages/attention-page";
import { Projects } from "./pages/projects-page";
import { Service } from "./pages/service-page";

let container: HTMLDivElement;
let root: Root;
const posted: string[] = [];

beforeEach(async () => {
  await page.viewport(1280, 900);
  posted.length = 0;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.restoreAllMocks();
});

const scanned = "2026-12-20T00:00:00Z";
const evidence = {
  status: "complete" as const,
  lastAttempt: scanned,
  lastSuccess: scanned,
  coverage: ["Lockfile"],
  errors: [],
};
const dependency = (id: string, name: string, changes: Partial<Dependency> = {}): Dependency => ({
  id,
  name,
  packageName: name,
  requested: "^1.0.0",
  resolved: "1.0.0",
  origin: "registry",
  role: "production",
  importer: ".",
  availableVersion: null,
  latestVersion: null,
  versionStatus: "checked",
  advisoryStatus: "checked",
  advisoryIds: [],
  ...changes,
});
const project = (id: string, dependencies: Dependency[]): Project => ({
  id,
  name: id,
  path: `/work/${id}`,
  mode: "maintained",
  packageManager: "pnpm",
  manifestPath: `/work/${id}/package.json`,
  lockfilePath: `/work/${id}/pnpm-lock.yaml`,
  evidence,
  dependencies,
  createdAt: scanned,
});
const finding = (id: string, subjectId: string, name: string, changes: Partial<Finding>) => ({
  id,
  kind: "advisory" as const,
  severity: "high" as const,
  subjectId,
  subjectLabel: subjectId,
  name,
  packageName: name,
  installedVersion: "1.0.0",
  availableVersion: "1.0.5",
  source: "OSV",
  description: `${name}: problem ${id}`,
  detectedAt: scanned,
  lastSeenAt: scanned,
  advisoryUrl: `https://example.test/${id}`,
  ...changes,
});
const snapshot = (): MonitoringSnapshot => ({
  protocolVersion: 1,
  runtime: {
    startedAt: scanned,
    mode: "interactive",
    host: "session",
    platform: "win32",
    nextScanAt: null,
  },
  device: { id: "pc", label: "My PC", platform: "win32" },
  settings: {
    paused: true,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: { collector: "npm-bun-global-v1", evidence, installations: [] },
  projects: [
    project("api", [dependency("api-zod", "zod", { resolved: "3.1.0" })]),
    project("shop", [
      dependency("shop-vite", "vite", { advisoryIds: ["a", "b"] }),
      dependency("shop-ws", "ws", { role: "transitive", advisoryIds: ["c"] }),
      dependency("shop-zod", "zod", { resolved: "3.0.0", latestVersion: "4.0.0" }),
    ]),
  ],
  findings: [
    finding("a", "shop", "vite", { severity: "critical" }),
    finding("b", "shop", "vite", { availableVersion: "1.0.7" }),
    finding("c", "shop", "ws", {}),
    finding("u", "shop", "zod", {
      kind: "update",
      severity: "info",
      installedVersion: "3.0.0",
      availableVersion: "4.0.0",
      advisoryUrl: null,
    }),
  ],
  history: [
    {
      id: "scan-1",
      kind: "project",
      targetId: "shop",
      targetLabel: "shop",
      startedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      finishedAt: new Date(Date.now() - 29 * 60_000).toISOString(),
      status: "partial",
      coverage: ["Lockfile"],
      errors: ["One lookup failed."],
    },
  ],
  notifications: [],
  scanProgress: { active: null, queued: [] },
});

function open(path: string) {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ETag: '"rev"' },
    });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/monitoring/progress"))
      return json({
        revision: "rev",
        scanProgress: { active: null, queued: [] },
        notificationSummary: null,
        notificationNextAt: null,
      });
    if (url.endsWith("/api/monitoring")) return json(snapshot());
    if (url.endsWith("/api/findings/rules") && init?.method === "POST") {
      const { findingId } = JSON.parse(String(init.body)) as { findingId: string };
      posted.push(findingId);
      return json(
        {
          id: `rule-${findingId}`,
          scope: { subjectId: "shop", kind: "advisory", packageName: findingId },
          mode: "snooze",
          until: "2026-12-27T00:00:00Z",
          createdAt: scanned,
        },
        201,
      );
    }
    return new Response("not found", { status: 404 });
  });
  const rootRoute = createRootRoute({
    component: () => (
      <AppearanceProvider>
        <MonitoringProvider>
          <ApplicationProvider>
            <SharedTooltipProvider>
              <Outlet />
              <Toaster />
            </SharedTooltipProvider>
          </ApplicationProvider>
        </MonitoringProvider>
      </AppearanceProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        validateSearch: attentionSearch,
        component: Attention,
      }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/projects",
        validateSearch: (search: Record<string, unknown>) => ({
          ...(typeof search.project === "string" ? { project: search.project } : {}),
        }),
        component: Projects,
      }),
      createRoute({ getParentRoute: () => rootRoute, path: "/service", component: Service }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  root.render(<RouterProvider router={router} />);
}
const heading = (name: string) => page.getByRole("heading", { name, level: 2, exact: true });

test("Needs attention opens on the worst fixable package, and snoozing it covers every advisory", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  await expect.element(page.getByText("Listed fix for all 2 advisories")).toBeVisible();
  await expect.element(page.getByText("pnpm add vite@1.0.7")).toBeVisible();
  // Evidence older than twice its interval says so beside the conclusion it supports.
  await expect.element(page.getByText(/^Stale/)).toBeVisible();

  // An indirect package has no command to install; it says how to find what brings it in.
  await userEvent.click(page.getByRole("button", { name: "ws", exact: true }));
  await expect.element(heading("ws")).toBeVisible();
  await expect.element(page.getByText("pnpm why -r ws")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "vite", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "Snooze vite" }));
  await userEvent.click(page.getByRole("menuitem", { name: "7 days" }));
  await expect.element(page.getByText(/2 findings snoozed/)).toBeVisible();
  expect(posted).toEqual(["a", "b"]);
});

test("a link to one kind opens it, and says so when there is nothing of that kind", async () => {
  open("/?filter=updates");
  await expect.element(heading("Routine updates")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Open", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  root.unmount();
  root = createRoot(container);
  vi.restoreAllMocks();
  open("/?filter=lifecycle");
  await expect.element(heading("No lifecycle notices in recorded evidence")).toBeVisible();
});

test("a narrow window shows the queue or the detail, and keeps keyboard focus between them", async () => {
  await page.viewport(420, 800);
  open("/");
  const row = page.getByRole("button", { name: "ws", exact: true });
  await expect.element(row).toBeVisible();
  await expect.element(heading("vite")).not.toBeInTheDocument();
  await userEvent.click(row);
  await expect.element(heading("ws")).toBeVisible();
  expect(document.activeElement?.classList.contains("split-detail")).toBe(true);
  await userEvent.click(page.getByRole("button", { name: "All findings" }));
  await expect.element(row).toHaveFocus();
});

test("Projects lists the worst project first and compares versions with a column for each project", async () => {
  open("/projects");
  await expect.element(heading("shop")).toBeVisible();
  expect(
    [...document.querySelectorAll('[data-testid="project-row"] button')].map(
      (button) => button.textContent,
    ),
  ).toEqual(["shop", "api"]);
  await expect.element(page.getByText("1 security fix", { exact: true })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Review major updates for shop" }));
  await expect
    .element(page.getByRole("button", { name: /^Major/ }))
    .toHaveAttribute("aria-pressed", "true");

  await userEvent.click(page.getByRole("button", { name: "Version drift" }));
  const table = page.getByRole("region", { name: "Version drift" }).getByRole("table");
  await expect.element(table.getByRole("columnheader", { name: "api" })).toBeVisible();
  expect(
    [...table.element().querySelectorAll("tbody td")].map((cell) =>
      (cell.querySelector(".item-label") ?? cell).textContent?.trim(),
    ),
  ).toEqual(["zod", "3.1.0", "3.0.0 (behind)", "Align to 3.1.0"]);
  await userEvent.click(page.getByRole("button", { name: "Align to 3.1.0: zod" }));
  await expect.element(page.getByRole("dialog").getByText("pnpm add zod@3.1.0")).toBeVisible();
});

test("a link to a project selects it and moves focus to it", async () => {
  open("/projects?project=api");
  await expect.element(heading("api")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "api", exact: true })).toHaveFocus();
});

test("the scan timeline says in words what each row shows, and plans nothing while paused", async () => {
  open("/service");
  const row = page.getByRole("img", { name: /^shop\. Recent scans: .*, partial\./ });
  await expect.element(row).toBeVisible();
  await expect.element(row).toHaveAccessibleName(/None planned in this period\.$/);
  await expect
    .element(page.getByText("Schedules are paused, so nothing is planned."))
    .toBeVisible();
  await expect.element(page.getByText("One lookup failed.")).toBeVisible();
});
