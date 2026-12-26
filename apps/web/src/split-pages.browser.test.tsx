import type { DesktopBridge } from "@versionstead/contracts/desktop";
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
import { Toaster, toast } from "./components/ui/toast";
import { MonitoringProvider } from "./monitoring";
import { attentionSearch } from "./monitoring-view";
import { Attention } from "./pages/attention-page";
import { Projects } from "./pages/projects-page";
import { reportError } from "./ui";
import { undoLast } from "./undo";
import { projectUpgradePlan } from "./upgrade-plan";
import { Service } from "./pages/service-page";

let container: HTMLDivElement;
let root: Root;
const posted: string[] = [];
const snoozed: Record<string, unknown>[] = [];
const patched: Record<string, unknown>[] = [];
const deleted: string[] = [];

beforeEach(async () => {
  await page.viewport(1280, 900);
  posted.length = 0;
  snoozed.length = 0;
  patched.length = 0;
  deleted.length = 0;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  // Unmounting leaves a notice open, and its Undo on offer to the next test.
  toast.close();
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
    finding("c", "shop", "ws", { broughtInBy: { names: ["express", "koa"], total: 2 } }),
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

function open(
  path: string,
  data: () => MonitoringSnapshot = snapshot,
  history = createMemoryHistory({ initialEntries: [path] }),
) {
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
    if (url.endsWith("/api/monitoring")) return json(data());
    if (url.endsWith("/api/settings") && init?.method === "PATCH") {
      patched.push(JSON.parse(String(init.body)));
      return json({ ...data().settings, ...patched.at(-1) });
    }
    if (url.endsWith("/api/findings/rules") && init?.method === "POST") {
      const { findingId, ...rule } = JSON.parse(String(init.body)) as { findingId: string };
      posted.push(findingId);
      snoozed.push(rule);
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
    if (url.endsWith("/api/findings/rules") && init?.method === "DELETE") {
      deleted.push(...(JSON.parse(String(init.body)) as { ids: string[] }).ids);
      return json({ accepted: true });
    }
    if (url.includes("/api/findings/rules/") && init?.method === "DELETE") {
      deleted.push(url.split("/").at(-1)!);
      return json({ accepted: true });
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
    history,
  });
  root.render(<RouterProvider router={router} />);
  return router;
}
/** The window loads again on the same history entry. */
function reload(history: ReturnType<typeof createMemoryHistory>, data = snapshot) {
  root.unmount();
  root = createRoot(container);
  return open("/", data, history);
}
const heading = (name: string) => page.getByRole("heading", { name, level: 2, exact: true });

test("Needs attention opens on the worst fixable package, and snoozing it covers every advisory", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  await expect.element(page.getByText("Listed fix for all 2 advisories")).toBeVisible();
  await expect.element(page.getByText("pnpm add vite@1.0.7")).toBeVisible();
  // Evidence older than twice its interval says so beside the conclusion it supports.
  await expect.element(page.getByText(/^Stale/)).toBeVisible();

  // An indirect package has no command to install: it gets a refresh, an override, and what brings it in.
  await userEvent.click(page.getByRole("button", { name: "ws", exact: true }));
  await expect.element(heading("ws")).toBeVisible();
  await expect.element(page.getByText("pnpm update -r ws")).toBeVisible();
  await expect.element(page.getByText('overrides: { "ws": "^1.0.5" }')).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Copy override for ws" })).toBeVisible();
  await expect.element(page.getByText("pnpm why -r ws")).toBeVisible();
  await expect.element(page.getByText(/Brought in by express and koa\./)).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "vite", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "Snooze vite" }));
  await userEvent.click(page.getByRole("menuitem", { name: "7 days" }));
  await expect.element(page.getByText(/2 findings snoozed/)).toBeVisible();
  expect(posted).toEqual(["a", "b"]);
});

const inDays = (days: number) => {
  const date = new Date();
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
};
/** What a date field holds for a local day: "2026-11-07". */
const dayValue = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const dateField = page.getByLabelText("Snooze until");

test("Snooze until a date covers every advisory of a package, up to the start of that day here", async () => {
  open("/");
  await page.getByRole("button", { name: "Snooze vite" }).click();
  await page.getByRole("menuitem", { name: "Until a date…" }).click();
  await expect.element(dateField).toHaveFocus();
  const save = page.getByRole("button", { name: "Snooze", exact: true });
  await expect.element(save).toBeDisabled();
  await expect.element(dateField).toHaveAttribute("min", dayValue(inDays(1)));

  // Today has already started, so it would hide nothing: the field refuses it.
  await dateField.fill(dayValue(inDays(0)));
  await save.click();
  await expect.element(dateField).toBeVisible();
  expect(posted).toEqual([]);

  await dateField.fill(dayValue(inDays(12)));
  await save.click();
  await expect.element(page.getByText(/2 findings snoozed/)).toBeVisible();
  await expect.element(dateField).not.toBeInTheDocument();
  expect(posted).toEqual(["a", "b"]);
  const rule = { mode: "snooze", until: inDays(12).toISOString() };
  expect(snoozed).toEqual([rule, rule]);
});

test("Snooze until a date is offered for one finding, an incomplete check and a selection, and a failure stays in its dialog", async () => {
  let refuse = true;
  open("/?filter=updates", () => ({
    ...snapshot(),
    projects: [failedProject("broken", ["The lockfile is malformed."]), ...snapshot().projects],
    findings: [
      ...snapshot().findings,
      finding("gap", "broken", "coverage", {
        kind: "coverage",
        severity: "unknown",
        packageName: null,
        installedVersion: null,
        availableVersion: null,
        advisoryUrl: null,
      }),
    ],
  }));
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
    refuse && init?.method === "POST"
      ? new Response(JSON.stringify({ error: "The finding no longer exists." }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        })
      : answer(input, init),
  );
  const pick = async () => {
    await dateField.fill(dayValue(inDays(3)));
    await page.getByRole("button", { name: "Snooze", exact: true }).click();
  };
  await page.getByRole("button", { name: /^Actions for zod/ }).click();
  await page.getByRole("menuitem", { name: "Snooze until a date…" }).click();
  await pick();
  await expect.element(page.getByRole("alert")).toHaveTextContent("The finding no longer exists.");
  refuse = false;
  await pick();
  await expect.element(dateField).not.toBeInTheDocument();
  expect(posted).toEqual(["u"]);

  await page.getByRole("checkbox", { name: /^Select zod/ }).click();
  await page.getByRole("button", { name: "Snooze until…" }).click();
  await pick();
  await expect.element(dateField).not.toBeInTheDocument();
  expect(posted).toEqual(["u", "u"]);

  await page.getByRole("button", { name: "broken", exact: true }).click();
  await page.getByRole("button", { name: /^Snooze options for broken/ }).click();
  await page.getByRole("menuitem", { name: "Snooze until a date…" }).click();
  await pick();
  await expect.poll(() => posted).toEqual(["u", "u", "gap"]);
  // Focus goes on to the next target that was not checked, not back to the top of the list.
  await expect
    .poll(
      () => document.activeElement?.closest<HTMLElement>("[data-finding-row]")?.dataset.findingRow,
    )
    .toMatch(/^gap:(?!broken)/);
});

test("a snooze that fails after its dialog closed is reported, and one that partly fails keeps its place", async () => {
  const findings = [...snapshot().findings, finding("d", "shop", "ws", {})];
  open("/", () => ({ ...snapshot(), findings }));
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let refused = ["c", "d"];
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (init?.method !== "POST") return answer(input, init);
    await held;
    const { findingId } = JSON.parse(String(init.body)) as { findingId: string };
    return refused.includes(findingId)
      ? new Response(JSON.stringify({ error: "The finding no longer exists." }), { status: 400 })
      : answer(input, init);
  });
  await page.getByRole("button", { name: "ws", exact: true }).click();
  const pick = async () => {
    await page.getByRole("button", { name: "Snooze ws" }).click();
    await page.getByRole("menuitem", { name: "Until a date…" }).click();
    await dateField.fill(dayValue(inDays(3)));
    await page.getByRole("button", { name: "Snooze", exact: true }).click();
  };
  await pick();
  await expect.element(page.getByRole("button", { name: "Snoozing…" })).toBeVisible();
  // A second Escape closes a dialog whatever the page says, as this does.
  document.querySelector<HTMLDialogElement>("dialog[open]")!.close();
  await expect.element(dateField).not.toBeInTheDocument();
  release();
  await expect.element(page.getByText("The finding no longer exists.")).toBeVisible();

  refused = ["d"];
  await pick();
  await expect.element(page.getByText(/1 finding snoozed; 1 finding failed/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Snooze ws" })).toHaveFocus();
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

test("an update whose target version has a known advisory is marked in the list", async () => {
  open("/?filter=updates", () => ({
    ...snapshot(),
    findings: snapshot().findings.map((item) =>
      item.kind === "update" ? { ...item, candidateAdvisories: ["GHSA-next"] } : item,
    ),
  }));
  await expect.element(heading("Routine updates")).toBeVisible();
  await expect.element(page.getByText("Target version has a known advisory").first()).toBeVisible();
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

test("a project's automatic scans can follow their own schedule, and the list says when there are none", async () => {
  open("/projects?project=api");
  const schedule = page.getByRole("combobox", { name: "Automatic scans for api" });
  await expect.element(schedule).toHaveTextContent("With the other projects (every hour)");
  const sent: unknown[] = [];
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (init?.method !== "PATCH") return answer(input, init);
    sent.push([String(input), JSON.parse(String(init.body))]);
    return new Response(JSON.stringify({ error: "Monitoring is busy." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  });
  await schedule.click();
  await page.getByRole("option", { name: "No automatic scans" }).click();
  await expect.poll(() => sent).toEqual([["/api/projects/api", { schedule: "paused" }]]);
  // A project already paused says so in the list.
  root.unmount();
  root = createRoot(container);
  open("/projects?project=api", () => ({
    ...snapshot(),
    projects: snapshot().projects.map((item) =>
      item.id === "api" ? { ...item, schedule: "paused" as const } : item,
    ),
  }));
  await expect
    .poll(() => document.querySelector('[data-project-id="api"]')?.textContent)
    .toContain("No automatic scans");
  await expect
    .element(page.getByRole("combobox", { name: "Automatic scans for api" }))
    .toHaveTextContent("No automatic scans");
});

test("the scan timeline says in words what each row shows, and plans nothing while paused", async () => {
  open("/service");
  const row = page.getByRole("group", { name: /^shop\. Recent scans: .*, partial\./ });
  await expect.element(row).toBeVisible();
  await expect.element(row).toHaveAccessibleName(/None planned in this period\.$/);
  await expect
    .element(page.getByText("Schedules are paused, so nothing is planned."))
    .toBeVisible();
  await expect.element(page.getByText("One lookup failed.")).toBeVisible();
});

test("a past mark on the timeline is a button that opens its attempt in the scan history", async () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const attempt = (
    id: string,
    targetId: string,
    minutes: number,
    status: "complete" | "failed",
  ) => ({
    ...snapshot().history[0]!,
    id,
    targetId,
    targetLabel: targetId,
    startedAt: ago(minutes),
    finishedAt: ago(minutes),
    status,
    errors: status === "failed" ? ["The lockfile could not be read."] : [],
  });
  open("/service", () => ({
    ...snapshot(),
    history: [
      attempt("api-failed", "api", 30, "failed"),
      attempt("shop-ok", "shop", 60, "complete"),
    ],
  }));
  const mark = page.getByRole("button", { name: /^api: Failed, .* Show in scan history$/ });
  await expect.element(mark).toBeVisible();
  // Reached with the keyboard, not only the pointer.
  mark.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => document.activeElement?.id).toBe("scan-api-failed");
  const rows = page
    .getByRole("region", { name: "Scan history" })
    .element()
    .querySelectorAll("tbody tr");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.textContent).toContain("The lockfile could not be read.");
  await expect
    .element(page.getByRole("combobox", { name: "Target shown in scan history" }))
    .toHaveTextContent("api");
});

test("Background service keeps what was announced, with a way back to a finding that is still open", async () => {
  const announced = (id: string, findingId: string, name: string) => ({
    id,
    findingId,
    title: `shop: ${name}`,
    body: `${name}: problem ${findingId}`,
    createdAt: scanned,
    deliveredAt: scanned,
  });
  open("/service", () => ({
    ...snapshot(),
    notifications: [
      announced("n1", "c", "ws"),
      announced("n2", "fixed-since", "tar"),
      { ...announced("n3", "a", "vite"), deliveredAt: null },
    ],
  }));
  const region = page.getByRole("region", { name: "Notification history" });
  await expect.element(region).toBeVisible();
  const rows = [...region.element().querySelectorAll("tbody tr")].map((row) => row.textContent);
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row?.includes("shop: tar"))).toContain("No longer open");
  await region.getByRole("link", { name: "shop: ws" }).click();
  await expect.element(page.getByRole("dialog", { name: "Finding evidence" })).toBeVisible();
});

test("Background service says when its host scans and nothing would announce what it finds", async () => {
  const background = () => ({
    ...snapshot(),
    runtime: { ...snapshot().runtime, mode: "background" as const, host: "boot-task" as const },
  });
  const note = () => page.getByText(/nothing announces what it finds until you open Versionstead/);
  window.versionstead = {
    loginItem: async () => ({ openAtLogin: false }),
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    open("/service", background);
    await expect.element(note()).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Open General settings" }))
      .toHaveAttribute("href", "/settings/general");
  } finally {
    delete window.versionstead;
  }
});

test("Background service says nothing of the kind when the tray app opens at login", async () => {
  window.versionstead = {
    loginItem: async () => ({ openAtLogin: true }),
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    open("/service", () => ({
      ...snapshot(),
      runtime: { ...snapshot().runtime, mode: "background", host: "boot-task" },
    }));
    await expect.element(heading("Scan timeline")).toBeVisible();
    await expect.poll(() => document.body.textContent).not.toContain("nothing announces");
  } finally {
    delete window.versionstead;
  }
});

test("Background service offers twelve hours for projects as it does for This PC", async () => {
  open("/service");
  for (const label of ["PC scan interval", "Project scan interval"]) {
    await page.getByRole("combobox", { name: label }).click();
    await expect.element(page.getByRole("option", { name: "Every 12 hours" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
  }
});

test("a hidden finding's evidence says which rule hides it, who made it and when", async () => {
  open("/?filter=suppressed&finding=c", () => ({
    ...snapshot(),
    findings: [finding("c", "shop", "ws", { ruleId: "rule-ws" })],
    findingRules: [
      {
        id: "rule-ws",
        scope: { subjectId: "shop", kind: "advisory" as const, packageName: "ws" },
        mode: "ignore" as const,
        reason: "From Desk: later",
        createdAt: scanned,
      },
    ],
  }));
  const sheet = page.getByRole("dialog", { name: "Finding evidence" });
  await expect.element(sheet).toBeVisible();
  await expect.element(sheet.getByText("Snoozed or ignored")).toBeVisible();
  await expect.element(sheet.getByText(/^Ignored: From Desk: later, made /)).toBeVisible();
});

test("an address that names a finding opens its evidence", async () => {
  open("/?filter=advisories&finding=c");
  const sheet = page.getByRole("dialog", { name: "Finding evidence" });
  await expect.element(sheet).toBeVisible();
  await expect.element(sheet.getByText("ws: problem c")).toBeVisible();
  await page.getByRole("button", { name: "Close dialog" }).click();
  await expect.element(sheet).not.toBeInTheDocument();
});

test("an address that names a finding no longer open shows the list alone", async () => {
  open("/?filter=advisories&finding=resolved-meanwhile");
  await expect.element(page.getByRole("button", { name: "ws", exact: true })).toBeVisible();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

const failedProject = (id: string, errors: string[]): Project => ({
  ...project(id, []),
  packageManager: "unknown",
  evidence: { status: "failed", lastAttempt: scanned, lastSuccess: null, coverage: [], errors },
});

test("a Failed badge says what Failed means, for a pointer and for a screen reader", async () => {
  open("/projects", () => ({
    ...snapshot(),
    projects: [failedProject("broken", ["The lockfile is malformed."])],
    findings: [],
  }));
  await expect.element(heading("broken")).toBeVisible();
  const badge = [...document.querySelectorAll('[data-slot="badge"]')].find((item) =>
    item.textContent?.startsWith("Failed"),
  );
  expect(badge?.textContent).toMatch(/^Failed\. The last scan did not finish/);
});

test("projects that never scanned are not reported as clean, matching, or covered by a later success", async () => {
  open("/projects", () => ({
    ...snapshot(),
    inventory: {
      evidence: { ...evidence, lastSuccess: null, status: "failed" },
      installations: [],
    },
    projects: [failedProject("broken", ["The lockfile is malformed."])],
    findings: [],
    history: [{ ...snapshot().history[0]!, status: "complete", errors: [] }],
  }));
  await expect.element(heading("broken")).toBeVisible();
  const row = page.getByTestId("project-row");
  await expect.element(row.getByText("No successful scan yet")).toBeVisible();
  await expect.element(page.getByText("No successful scan yet").nth(1)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/unknown · checked|No recorded findings/);
  await expect.element(page.getByText(/1 other target did not finish its checks/)).toBeVisible();
  await page.getByRole("button", { name: /Version drift/ }).click();
  await expect
    .element(page.getByRole("heading", { name: "No versions to compare yet" }))
    .toBeVisible();
  await expect
    .element(page.getByText(/Not compared, no successful scan yet: broken, This PC/))
    .toBeVisible();
});

test("New lists what the owner has not marked as seen, up to the newest finding on screen", async () => {
  let reviewedAt: string | undefined;
  const data = () => {
    const base = snapshot();
    return {
      ...base,
      settings: { ...base.settings, ...(reviewedAt ? { reviewedAt } : {}) },
      projects: base.projects.map((item) => ({
        ...item,
        evidence: { ...item.evidence, previousSuccess: "2026-12-19T00:00:00Z" },
      })),
    };
  };
  open("/?filter=new", data);
  const seen = page.getByRole("button", { name: "Mark all as seen" });
  await expect.element(seen).toBeVisible();
  // A search hides some of them, and marking those as seen too would be a surprise.
  await page.getByRole("searchbox").fill("vite");
  await expect.element(seen).not.toBeInTheDocument();
  await page.getByRole("searchbox").fill("");
  reviewedAt = scanned;
  await seen.click();
  await expect.poll(() => patched).toEqual([{ reviewedAt: scanned }]);
  await expect
    .element(
      page.getByRole("heading", { name: "Nothing new since you last marked findings as seen" }),
    )
    .toBeVisible();
});

test("a failed check states its error once, and an out-of-date target says when it was last checked", async () => {
  const message = "The lockfile is malformed.";
  open("/?filter=coverage", () => ({
    ...snapshot(),
    projects: [failedProject("broken", [message]), project("shop", [])],
    findings: [
      finding("gap", "broken", "coverage", {
        kind: "coverage",
        severity: "unknown",
        packageName: null,
        installedVersion: null,
        availableVersion: null,
        description: message,
        advisoryUrl: null,
      }),
    ],
  }));
  await expect.element(heading("broken")).toBeVisible();
  expect(document.body.textContent!.split(message).length - 1).toBe(1);
  await expect.element(page.getByText(/^Last checked/).first()).toBeVisible();
  await page.getByRole("button", { name: "shop", exact: true }).click();
  await expect.element(page.getByText(/older than twice its scan interval/)).toBeVisible();
});

test("an error message can be copied from its toast", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  open("/service");
  await expect.element(heading("Scan timeline")).toBeVisible();
  reportError("The scan could not start.");
  await page.getByRole("button", { name: "Copy error" }).click();
  expect(write).toHaveBeenCalledWith("Versionstead needs attention\nThe scan could not start.");
  await expect.element(page.getByRole("button", { name: "Error copied" })).toBeVisible();
});

test("a long project path keeps its folder name on one line", async () => {
  const path = `/home/owner/${"nested-folder/".repeat(12)}the-project`;
  open("/projects", () => ({ ...snapshot(), projects: [{ ...project("long", []), path }] }));
  const shown = page.getByText(path, { exact: true });
  await expect.element(shown).toBeVisible();
  const box = shown.element().parentElement!;
  expect(box.scrollWidth).toBeGreaterThan(box.clientWidth);
  // Clipped on the left: the end of the path lines up with the end of its box.
  expect(
    Math.abs(shown.element().getBoundingClientRect().right - box.getBoundingClientRect().right),
  ).toBeLessThan(2);
});

const row = (name: string) => page.getByRole("button", { name, exact: true });

test("arrow keys walk the list and the detail follows; a narrow window only moves", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  (row("vite").element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(row("ws")).toHaveFocus();
  await expect.element(heading("ws")).toBeVisible();
  await userEvent.keyboard("{End}");
  await expect.element(row("shop")).toHaveFocus();
  // The ends stop instead of wrapping, and a modified arrow belongs to someone else.
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(row("shop")).toHaveFocus();
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await expect.element(row("shop")).toHaveFocus();
  await userEvent.keyboard("{Home}");
  await expect.element(row("vite")).toHaveFocus();

  await page.viewport(700, 900);
  await userEvent.click(page.getByRole("button", { name: "All findings" }));
  (row("vite").element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(row("ws")).toHaveFocus();
  await expect.element(heading("ws")).not.toBeInTheDocument();
});

test("a right-click on a package row opens its menu, and snoozing there covers every advisory", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  await userEvent.click(row("ws"), { button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Copy package name" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  // It acts on the row under the pointer, and leaves the selected one alone.
  await expect.element(heading("vite")).toBeVisible();

  await userEvent.click(row("vite"), { button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Copy upgrade command" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Snooze 7 days" }).click();
  await expect.poll(() => posted).toEqual(["a", "b"]);
  await expect.element(page.getByText(/2 findings snoozed/)).toBeVisible();
});

test("Shift+F10 opens the focused row's menu, and closing it returns there", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  (row("ws").element() as HTMLElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await expect.element(page.getByRole("menuitem", { name: "Snooze 7 days" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(row("ws")).toHaveFocus();
});

test("a dialog opened from a row's menu returns focus to that row", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  await userEvent.click(row("vite"), { button: "right" });
  await page.getByRole("menuitem", { name: "Ignore…" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(row("vite")).toHaveFocus();
});

test("a project is pinned from its menu, and a pinned one is first in the list and says so", async () => {
  // api has nothing open, so without the pin it sits below shop.
  open("/projects", () => ({
    ...snapshot(),
    projects: snapshot().projects.map((item) =>
      item.id === "api" ? { ...item, pinned: true as const } : item,
    ),
  }));
  await expect.element(heading("api")).toBeVisible();
  const rows = [...document.querySelectorAll('[data-testid="project-row"]')];
  expect(rows.map((item) => item.getAttribute("data-project-id"))).toEqual(["api", "shop"]);
  expect(rows[0]!.textContent).toContain("Pinned");
  expect(rows[1]!.textContent).not.toContain("Pinned");

  await page.getByRole("button", { name: "More actions for api" }).click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await vi.waitFor(() => {
    const sent = vi
      .mocked(fetch)
      .mock.calls.find(([input]) => String(input).endsWith("/api/projects/api"));
    expect(sent?.[1]?.method).toBe("PATCH");
    expect(JSON.parse(String(sent?.[1]?.body))).toEqual({ pinned: false });
  });
});

test("the commands for a selection are copied together, one per line", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  open("/", () => ({
    ...snapshot(),
    findings: [
      ...snapshot().findings,
      finding("z", "api", "zod", { installedVersion: "3.1.0", availableVersion: "3.1.5" }),
    ],
  }));
  await page.getByRole("checkbox", { name: /^Select vite/ }).click();
  // An indirect package has no command of its own to add.
  await page.getByRole("checkbox", { name: /^Select ws/ }).click();
  await page.getByRole("checkbox", { name: /^Select zod/ }).click();
  await page.getByRole("button", { name: "Copy 2 commands" }).click();
  await expect.poll(() => write.mock.calls.length).toBe(1);
  // Each project's commands sit under a comment naming it: they run in different folders.
  expect(String(write.mock.calls[0]![0]).split("\n").toSorted()).toEqual([
    "# api",
    "# shop",
    "pnpm add vite@1.0.7",
    "pnpm add zod@3.1.5",
  ]);
  expect(String(write.mock.calls[0]![0])).toMatch(/# shop\npnpm add vite@1\.0\.7/);
});

test("Snoozed & ignored brings every listed finding back in one request, after asking", async () => {
  const rule = (id: string, packageName: string) => ({
    id,
    scope: { subjectId: "shop", kind: "advisory" as const, packageName },
    mode: "ignore" as const,
    reason: "later",
    createdAt: scanned,
  });
  open("/?filter=suppressed", () => ({
    ...snapshot(),
    findings: [
      // Two advisories of one package under one rule, and another package under its own.
      finding("a", "shop", "vite", { ruleId: "rule-vite" }),
      finding("b", "shop", "vite", { ruleId: "rule-vite" }),
      finding("c", "shop", "ws", { ruleId: "rule-ws" }),
    ],
    findingRules: [rule("rule-vite", "vite"), rule("rule-ws", "ws")],
  }));
  await page.getByRole("button", { name: "Bring all 3 back" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain("2 rules");
  expect(deleted).toEqual([]);
  await dialog.getByRole("button", { name: "Bring back" }).click();
  await expect.poll(() => deleted).toEqual(["rule-vite", "rule-ws"]);
  // The message itself is a toast from the app shell, which this page test does not mount.
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

test("a dependency says where its version check came from, and a project whether its inputs changed", async () => {
  const data = snapshot();
  const record = { ...data.history[0]!, status: "complete" as const, errors: [] };
  open("/projects", () => ({
    ...data,
    projects: data.projects.map((item) =>
      item.id === "shop"
        ? {
            ...item,
            inputFingerprint: "b".repeat(64),
            dependencies: item.dependencies.map((dep) =>
              dep.name === "vite" ? { ...dep, versionSource: "pnpm outdated 10.4.0" } : dep,
            ),
          }
        : item,
    ),
    history: [
      { ...record, id: "new", inputFingerprint: "b".repeat(64) },
      { ...record, id: "old", inputFingerprint: "a".repeat(64) },
    ],
  }));
  await expect.element(heading("shop")).toBeVisible();
  expect(document.body.textContent).toContain("The inputs changed since the scan before it.");
  await userEvent.click(page.getByRole("button", { name: "vite", exact: true }));
  await expect.element(page.getByText("Dependency evidence")).toBeVisible();
  await expect.element(page.getByText("pnpm outdated 10.4.0")).toBeVisible();
});

test("a dependency's advisory identifiers are links to their advisories", async () => {
  open("/projects");
  await userEvent.click(page.getByRole("button", { name: "vite", exact: true }));
  await expect.element(page.getByText("Dependency evidence")).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "a", exact: true }))
    .toHaveAttribute("href", "https://osv.dev/vulnerability/a");
  await expect.element(page.getByRole("link", { name: "b", exact: true })).toBeVisible();
});

test("a resolved advisory keeps a link to the advisory", async () => {
  open("/", () => ({
    ...snapshot(),
    resolvedFindings: [{ ...finding("r", "shop", "ws", {}), resolvedAt: scanned }],
  }));
  await page.getByRole("button", { name: /^Resolved/ }).click();
  await expect
    .element(page.getByRole("link", { name: "r", exact: true }))
    .toHaveAttribute("href", "https://example.test/r");
});

test("Resolved gives what opened and resolved lately, and the usual time to fix, as plain numbers", async () => {
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  open("/", () => ({
    ...snapshot(),
    findings: [finding("a", "shop", "vite", { detectedAt: ago(2) })],
    resolvedFindings: [
      { ...finding("r", "shop", "ws", { detectedAt: ago(13) }), resolvedAt: ago(10) },
    ],
  }));
  await page.getByRole("button", { name: /^Resolved/ }).click();
  const trends = page.getByRole("region", { name: "Trends" });
  await expect.element(trends).toBeVisible();
  expect(trends.element().textContent).toContain("Last 7 days: 1 opened, none resolved.");
  expect(trends.element().textContent).toContain(
    "Last 30 days: 2 opened, 1 resolved. Typical time to fix: 3 days.",
  );
});

test("ignoring an update can cover a pattern of packages, and a rule by pattern is listed with its way out", async () => {
  open("/?filter=updates", () => ({
    ...snapshot(),
    findingRules: [
      {
        id: "types",
        scope: { subjectId: "shop", kind: "update", packageName: "@types/*" },
        pattern: { packages: "@types/*", level: "patch" },
        mode: "ignore",
        reason: "noise",
        createdAt: scanned,
      },
    ],
  }));
  await page.getByRole("button", { name: /^Actions for zod/ }).click();
  await page.getByRole("menuitem", { name: "Ignore…" }).click();
  await page.getByLabelText("Reason (3 to 200 characters)").fill("not now");
  await page.getByLabelText("Packages").fill("z*");
  await page.getByRole("button", { name: "Ignore finding" }).click();
  await expect
    .poll(() => snoozed)
    .toEqual([{ mode: "ignore", reason: "not now", pattern: { packages: "z*" } }]);

  await page.getByRole("button", { name: /^Snoozed & ignored/ }).click();
  const rules = page.getByRole("region", { name: "Rules by pattern" });
  await expect.element(rules).toBeVisible();
  expect(rules.element().textContent).toContain(
    "Ignored: noise — rule for patch updates of @types/*, in shop",
  );
  await rules.getByRole("button", { name: "Remove rule" }).click();
  await expect.poll(() => deleted).toEqual(["types"]);
});

test("selected text keeps the system's own menu", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  const target = row("ws").element();
  const rightClick = () =>
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  window.getSelection()!.selectAllChildren(heading("vite").element());
  // Nothing prevented it, so the browser or the desktop app shows its menu with Copy.
  expect(rightClick()).toBe(true);
  window.getSelection()!.removeAllRanges();
  expect(rightClick()).toBe(false);
});

test("a table row and a project row open their menus on right-click", async () => {
  open("/projects?project=shop");
  await expect.element(heading("shop")).toBeVisible();
  await userEvent.click(row("vite"), { button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await userEvent.click(row("api"), { button: "right" });
  await expect
    .element(page.getByRole("menuitem", { name: "Remove from monitoring…" }))
    .toBeVisible();
});

test("the desktop app opens a local project's folder or a terminal in it, and a browser offers neither", async () => {
  open("/projects?project=shop");
  await expect.element(heading("shop")).toBeVisible();
  await userEvent.click(row("vite"), { button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Open folder" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

  const openProject = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValue(new Error("/work"));
  window.versionstead = {
    openProject,
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    await userEvent.click(row("vite"), { button: "right" });
    // No editor entry without a platform that has one (Windows, or an older desktop app).
    await expect
      .element(page.getByRole("menuitem", { name: "Open in editor" }))
      .not.toBeInTheDocument();
    await page.getByRole("menuitem", { name: "Open folder" }).click();
    expect(openProject.mock.lastCall).toEqual(["shop", "folder"]);
    await userEvent.click(row("vite"), { button: "right" });
    await page.getByRole("menuitem", { name: "Open terminal here" }).click();
    expect(openProject.mock.lastCall).toEqual(["shop", "terminal"]);
    await expect.element(page.getByText(/^A terminal could not be opened\./)).toBeVisible();

    // The commands are run in that folder, so their dialog opens it too, and says so itself.
    await page.getByRole("button", { name: "Details: upgrade commands for shop" }).click();
    const dialog = page.getByRole("dialog", { name: "Upgrade commands for shop" });
    await dialog.getByRole("switch", { name: "Include major updates" }).click();
    await dialog.getByRole("button", { name: "Open terminal here" }).click();
    expect(openProject).toHaveBeenCalledTimes(3);
    await expect
      .element(dialog.getByRole("status").getByText(/^A terminal could not be opened\./))
      .toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).first().click();

    // On Linux and macOS: the editor, and the owner's choices from Settings go with the request.
    window.versionstead = { ...window.versionstead, platform: "linux" } as DesktopBridge;
    localStorage.setItem("versionstead.open-editor", "zed");
    localStorage.setItem("versionstead.open-terminal", "ghostty");
    await userEvent.click(row("vite"), { button: "right" });
    await page.getByRole("menuitem", { name: "Open in editor" }).click();
    expect(openProject.mock.lastCall).toEqual(["shop", "editor", "zed"]);
    await expect.element(page.getByText(/^An editor could not be opened\./)).toBeVisible();
    await userEvent.click(row("vite"), { button: "right" });
    await page.getByRole("menuitem", { name: "Open terminal here" }).click();
    expect(openProject.mock.lastCall).toEqual(["shop", "terminal", "ghostty"]);
  } finally {
    localStorage.removeItem("versionstead.open-editor");
    localStorage.removeItem("versionstead.open-terminal");
    delete window.versionstead;
  }
});

test("the last snooze can be undone while its notice is on screen, once", async () => {
  open("/");
  await expect.element(heading("vite")).toBeVisible();
  expect(undoLast()).toBe(false);
  await page.getByRole("button", { name: "Snooze vite" }).click();
  await page.getByRole("menuitem", { name: "7 days" }).click();
  await expect.element(page.getByRole("button", { name: "Undo" })).toBeVisible();
  expect(undoLast()).toBe(true);
  await expect.poll(() => deleted).toEqual(["rule-a", "rule-b"]);
  expect(undoLast()).toBe(false);
});

test("search and the selected row are kept through a reload and Back, and a link starts clean", async () => {
  const history = createMemoryHistory({ initialEntries: ["/"] });
  let router = open("/", snapshot, history);
  const search = page.getByPlaceholder("Search packages or projects…");
  const typed = () => (search.element() as HTMLInputElement).value;
  await expect.element(heading("vite")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "ws", exact: true }));
  await userEvent.fill(search, "shop");
  await expect.element(heading("ws")).toBeVisible();

  router = reload(history);
  await expect.element(heading("ws")).toBeVisible();
  expect(typed()).toBe("shop");

  await router.navigate({ to: "/projects" });
  await expect.element(heading("shop")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "api", exact: true }));
  await expect.element(heading("api")).toBeVisible();
  await router.navigate({ to: "/service" });
  await expect.element(page.getByRole("heading", { name: "Scan history" })).toBeVisible();

  // Back shows each page as it was left.
  router.history.back();
  await expect.element(heading("api")).toBeVisible();
  router.history.back();
  await expect.element(heading("ws")).toBeVisible();
  expect(typed()).toBe("shop");

  // A link is a new visit: the worst package again, and no search.
  await router.navigate({ to: "/service" });
  await router.navigate({ to: "/" });
  await expect.element(heading("vite")).toBeVisible();
  expect(typed()).toBe("");
});

test("a column heading sorts its table: ascending, descending, then the order it came in", async () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const scans = () => ({
    ...snapshot(),
    history: [
      ...snapshot().history,
      {
        id: "scan-2",
        kind: "project" as const,
        targetId: "api",
        targetLabel: "api",
        startedAt: minutesAgo(90),
        finishedAt: minutesAgo(80),
        status: "complete" as const,
        coverage: [],
        errors: [],
      },
    ],
  });
  const history = createMemoryHistory({ initialEntries: ["/service"] });
  open("/service", scans, history);
  const table = page.getByRole("region", { name: "Scan history" }).getByRole("table");
  const targets = () =>
    [...table.element().querySelectorAll("tbody tr td:first-child")].map(
      (cell) => cell.firstChild?.textContent,
    );
  const column = (name: string) => table.getByRole("columnheader", { name });
  await expect.element(column("Target")).toBeVisible();
  expect(targets()).toEqual(["shop", "api"]);

  await userEvent.click(column("Target").getByRole("button"));
  expect(targets()).toEqual(["api", "shop"]);
  await expect.element(column("Target")).toHaveAttribute("aria-sort", "ascending");
  await userEvent.click(column("Target").getByRole("button"));
  expect(targets()).toEqual(["shop", "api"]);
  await expect.element(column("Target")).toHaveAttribute("aria-sort", "descending");
  await userEvent.click(column("Target").getByRole("button"));
  expect(targets()).toEqual(["shop", "api"]);
  expect(column("Target").element().hasAttribute("aria-sort")).toBe(false);

  // The longest scan last, then first; only one column is sorted at a time.
  await userEvent.click(column("Duration").getByRole("button"));
  expect(targets()).toEqual(["shop", "api"]);
  await userEvent.click(column("Duration").getByRole("button"));
  expect(targets()).toEqual(["api", "shop"]);
  expect(column("Target").element().hasAttribute("aria-sort")).toBe(false);

  // The order is part of the place a reload keeps.
  root.unmount();
  root = createRoot(container);
  open("/service", scans, history);
  await expect.element(column("Duration")).toHaveAttribute("aria-sort", "descending");
  expect(targets()).toEqual(["api", "shop"]);
});

test("scan history does not call a scan that could check no package collected, or its notes checks", async () => {
  open("/service", () => ({
    ...snapshot(),
    history: [
      {
        id: "scan-private",
        kind: "project" as const,
        targetId: "api",
        targetLabel: "api",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        finishedAt: new Date(Date.now() - 50_000).toISOString(),
        status: "complete" as const,
        coverage: ["Versions: not covered", "Advisories: not covered"],
        errors: [],
        findings: { open: 0, opened: 0, resolved: 0, nothingChecked: true },
      },
    ],
  }));
  const region = page.getByRole("region", { name: "Scan history" });
  const line = () => region.element().querySelector("tbody tr")?.textContent ?? "";
  await expect.poll(line).toContain("Nothing checked");
  expect(line()).toContain("Not checked");
  expect(line()).toContain("2 coverage notes");
  expect(line()).not.toContain("Collected");
  // The newest attempt is summarized above the table in the same words.
  const last = [...document.querySelectorAll("dt")].find(
    (term) => term.textContent === "Last scan",
  );
  expect(last?.parentElement?.textContent).toContain("Not checked");
});

test("scan history narrows to one target or outcome, and says how an attempt started and what it found", async () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  open("/service", () => ({
    ...snapshot(),
    history: [
      ...snapshot().history,
      {
        id: "scan-2",
        kind: "project" as const,
        targetId: "api",
        targetLabel: "api",
        startedAt: minutesAgo(90),
        finishedAt: minutesAgo(80),
        status: "failed" as const,
        coverage: [],
        errors: ["The lockfile could not be read."],
        // A paired PC asked for it: the owner's history must not read "By you".
        trigger: "manual" as const,
        requestedBy: "Laptop",
        findings: { open: 2, opened: 1, resolved: 0 },
      },
    ],
  }));
  const region = page.getByRole("region", { name: "Scan history" });
  const rows = () =>
    [...region.element().querySelectorAll("tbody tr")].map((line) => line.textContent ?? "");
  await expect.poll(() => rows().length).toBe(2);
  const api = rows().find((line) => line.startsWith("api"))!;
  for (const part of ["Asked by Laptop", "2 open", "1 new"]) expect(api).toContain(part);
  // An attempt from before these were recorded says so, not "none".
  expect(rows().find((line) => line.startsWith("shop"))).toContain("Not recorded");

  const choose = async (label: string, option: string) => {
    await page.getByRole("combobox", { name: label }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  await choose("Target shown in scan history", "api");
  await expect.poll(rows).toHaveLength(1);
  expect(rows()[0]).toContain("The lockfile could not be read.");
  await choose("Outcome shown in scan history", "Partial");
  await expect.element(page.getByText("No attempt matches.")).toBeVisible();
  await choose("Target shown in scan history", "All targets");
  await expect.element(region).toBeVisible();
  await expect.poll(rows).toHaveLength(1);
  expect(rows()[0]).toContain("shop");
});

test("an indirect package whose dependents refuse the fix offers the override, not a refresh", async () => {
  const data = snapshot();
  open("/", () => ({
    ...data,
    findings: data.findings.map((item) =>
      item.name === "ws" ? { ...item, refreshReachesFix: false } : item,
    ),
  }));
  await userEvent.click(page.getByRole("button", { name: "ws", exact: true }));
  await expect.element(page.getByText(/A refresh is not enough/)).toBeVisible();
  await expect.element(page.getByText('overrides: { "ws": "^1.0.5" }')).toBeVisible();
  await expect.element(page.getByText("pnpm update -r ws")).not.toBeInTheDocument();
});

test("an advisory's evidence shows its CVE number, CVSS and dates when the record gave them", async () => {
  const data = snapshot();
  open("/", () => ({
    ...data,
    findings: data.findings.map((item) =>
      item.name === "ws"
        ? {
            ...item,
            aliases: ["CVE-2026-12345"],
            cvss: { vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", score: 9.8 },
            advisoryPublishedAt: "2026-03-01T10:00:00.000Z",
          }
        : item,
    ),
  }));
  await userEvent.click(page.getByRole("button", { name: "ws", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "problem c" }));
  await expect.element(page.getByText("Also known as")).toBeVisible();
  await expect.element(page.getByText("CVE-2026-12345")).toBeVisible();
  await expect.element(page.getByText(/^9\.8 · /)).toBeVisible();
  await expect.element(page.getByText("Advisory published")).toBeVisible();
  await expect.element(page.getByText("Advisory last changed")).not.toBeInTheDocument();
  await expect.element(page.getByText("Known exploited")).not.toBeInTheDocument();
});

test("a global tool's advisory is under Fix now with the command that installs the fixed version", async () => {
  const data = snapshot();
  open("/", () => ({
    ...data,
    inventory: {
      ...data.inventory,
      installations: [
        {
          id: "cli-npm",
          name: "some-cli",
          packageId: "some-cli",
          manager: "npm",
          origin: "registry",
          version: "1.0.0",
          source: "npm global",
          scope: "user",
          channel: "Stable",
          availableVersion: "2.0.0",
          updateStatus: "available",
        },
      ],
    },
    findings: [
      ...data.findings,
      finding("cli", "pc", "some-cli", { subjectLabel: "My PC", availableVersion: "1.4.0" }),
    ],
  }));
  await userEvent.click(page.getByRole("button", { name: "some-cli", exact: true }));
  await expect.element(page.getByText("My PC · Global tool")).toBeVisible();
  await expect.element(page.getByText("npm install --global some-cli@1.4.0")).toBeVisible();
});

test("a package with an advisory on CISA's exploited list says so on its row and in the advisory", async () => {
  const data = snapshot();
  open("/", () => ({
    ...data,
    findings: data.findings.map((item) =>
      item.name === "ws" ? { ...item, knownExploitedSince: "2021-12-10" } : item,
    ),
  }));
  await expect.element(page.getByText("Known exploited")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "ws", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "problem c" }));
  // The day CISA listed it, in the advisory's evidence.
  await expect.element(page.getByText("Dec 10, 2021")).toBeVisible();
  // The advisory's evidence also leads to every other project and PC it affects.
  await expect
    .element(page.getByRole("link", { name: "Find everywhere it applies" }))
    .toHaveAttribute("href", expect.stringMatching(/^\/find\?q=./));
});

test("an alert the repository's provider reported names its manifest, offers no command, and says the version is not known", async () => {
  const data = snapshot();
  open("/", () => ({
    ...data,
    findings: [
      ...data.findings,
      finding("pip", "shop", "requests (pip)", {
        packageName: null,
        installedVersion: null,
        availableVersion: "2.32.0",
        source: "GitHub Dependabot alerts",
        description: "Session does not verify requests. Affected versions: < 2.32.0.",
        manifestPath: "services/api/requirements.txt",
      }),
    ],
  }));
  await userEvent.click(page.getByRole("button", { name: "requests (pip)", exact: true }));
  await expect.element(page.getByText("shop · In services/api/requirements.txt")).toBeVisible();
  await expect.element(page.getByText("No command to copy")).toBeVisible();
  await expect
    .element(page.getByText(/GitHub reports the alert without the installed version/))
    .toBeVisible();
  // Nothing npm-specific is offered for another package manager's package.
  expect(page.getByText(/npm why|pnpm why|Another package brings this in/).elements()).toEqual([]);
  await userEvent.click(page.getByRole("button", { name: /Session does not verify requests/ }));
  await expect.element(page.getByText("Reported for")).toBeVisible();
  await expect.element(page.getByText("Not reported by the provider")).toBeVisible();
});

test("a project lists the alerts its repository's provider reported, which have no package row", async () => {
  const data = snapshot();
  open("/projects", () => ({
    ...data,
    findings: [
      ...data.findings,
      finding("pip", "shop", "requests (pip)", {
        packageName: null,
        installedVersion: null,
        availableVersion: "2.32.0",
        source: "GitHub Dependabot alerts",
        description: "Session does not verify requests.",
        manifestPath: "services/api/requirements.txt",
      }),
    ],
  }));
  await userEvent.click(page.getByRole("button", { name: /^shop/ }).first());
  await expect
    .element(page.getByRole("heading", { name: "GitHub Dependabot alerts" }))
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "requests (pip): Session does not verify requests. In services/api/requirements.txt.",
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Review in Needs attention: shop alerts" }))
    .toBeVisible();
});

test("the upgrade commands dialog lists compatible updates, adds major ones when asked, and copies a command", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const shop = project("shop", [
    dependency("shop-vite", "vite", { availableVersion: "1.2.0", latestVersion: "2.0.0" }),
    dependency("shop-zod", "zod", { resolved: "3.0.0", latestVersion: "4.0.0" }),
  ]);
  open("/projects?project=shop", () => ({ ...snapshot(), projects: [shop], findings: [] }));
  await expect.element(heading("shop")).toBeVisible();
  await page.getByRole("button", { name: "Details: upgrade commands for shop" }).click();
  const dialog = page.getByRole("dialog", { name: "Upgrade commands for shop" });
  await expect
    .element(dialog.getByText("Copy only. Versionstead never runs installs in project folders."))
    .toBeVisible();
  // What the dialog shows is the plan, command for command.
  const compatible = projectUpgradePlan(shop, [], false, 0, Date.now()).commands;
  const everything = projectUpgradePlan(shop, [], true, 0, Date.now()).commands;
  expect(compatible).toHaveLength(1);
  expect(compatible[0]!.command).toContain("vite");
  expect(compatible[0]!.command).not.toContain("zod");
  expect(everything.map((item) => item.command).join("\n")).toContain("zod");
  await expect.element(dialog.getByText(compatible[0]!.command, { exact: true })).toBeVisible();
  expect(dialog.getByRole("listitem").elements()).toHaveLength(1);
  await expect.element(dialog.getByText("/work/shop", { exact: true })).toBeVisible();

  await dialog.getByRole("switch", { name: "Include major updates" }).click();
  await expect
    .element(
      dialog.getByText("Each package moves to its latest release, including major versions."),
    )
    .toBeVisible();
  expect(dialog.getByRole("listitem").elements()).toHaveLength(everything.length);
  for (const item of everything)
    await expect.element(dialog.getByText(item.command, { exact: true })).toBeVisible();

  await dialog
    .getByRole("button", { name: `Copy upgrade command for ${everything[0]!.where}` })
    .first()
    .click();
  await expect.poll(() => write.mock.calls.at(-1)?.[0]).toBe(everything[0]!.command);
  // The copy is confirmed in the dialog's own status line, which a screen reader hears.
  await expect.element(dialog.getByRole("status").getByText("Command copied.")).toBeVisible();
});

test("Export copies the chosen format for the chosen scope, and Save file hands over a named file", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  open("/projects");
  await userEvent.click(page.getByRole("button", { name: "Export" }));
  const dialog = page.getByRole("dialog", { name: "Export findings" });
  await userEvent.click(dialog.getByRole("button", { name: "Copy export" }));
  await expect.poll(() => write.mock.calls.length).toBe(1);
  const everything = String(write.mock.calls[0]![0]);
  expect(everything).toMatch(/^# Versionstead findings/);
  expect(everything).toContain("vite");
  // Folder paths and this PC's name stay out of an export.
  expect(everything).not.toContain("/work/");
  expect(everything).not.toContain("My PC");
  await expect.element(dialog.getByRole("status").getByText("Export copied.")).toBeVisible();

  // One project, as JSON: the other project's findings are not in it.
  await userEvent.click(page.getByRole("combobox", { name: "Include" }));
  await page.getByRole("option", { name: "api", exact: true }).click();
  await expect.element(dialog.getByText("Export copied.")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("combobox", { name: "Format" }));
  await page.getByRole("option", { name: "JSON", exact: true }).click();
  await userEvent.click(dialog.getByRole("button", { name: "Copy export" }));
  await expect.poll(() => write.mock.calls.length).toBe(2);
  const json = String(write.mock.calls[1]![0]);
  expect(() => JSON.parse(json)).not.toThrow();
  expect(json).toContain("api");
  expect(json).not.toContain("vite");

  // Save file gives the browser a named file of that format and closes the dialog.
  const saved: { name: string; address: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, address: this.href });
  });
  await userEvent.click(dialog.getByRole("button", { name: /^Save file/ }));
  expect(saved).toHaveLength(1);
  expect(saved[0]!.name).toMatch(/^versionstead-.*\.json$/);
  expect(saved[0]!.address).toMatch(/^blob:/);
  await expect.element(dialog).not.toBeInTheDocument();
});

test("the dependency view chosen for a project is kept through a reload", async () => {
  const history = createMemoryHistory({ initialEntries: ["/projects"] });
  open("/projects", snapshot, history);
  await expect.element(heading("shop")).toBeVisible();
  const all = page
    .getByRole("group", { name: "shop dependency visibility" })
    .getByRole("button", { name: /^All/ });
  await expect.element(all).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(all);
  await expect.element(all).toHaveAttribute("aria-pressed", "true");

  reload(history);
  await expect.element(heading("shop")).toBeVisible();
  await expect.element(all).toHaveAttribute("aria-pressed", "true");
});

test("the Ignore dialog and its result count every finding the rules hide, not one per advisory", async () => {
  // One of vite's two advisories is in two installed versions: two rules, three findings.
  const copies = (): MonitoringSnapshot => ({
    ...snapshot(),
    findings: [
      ...snapshot().findings,
      finding("a2", "shop", "vite", {
        severity: "critical",
        installedVersion: "2.0.0",
        advisoryUrl: "https://example.test/a",
      }),
    ],
  });
  open("/", copies);
  await expect.element(heading("vite")).toBeVisible();
  await userEvent.click(row("vite"), { button: "right" });
  await page.getByRole("menuitem", { name: "Ignore…" }).click();
  await expect.element(page.getByRole("heading", { name: "Ignore 3 findings?" })).toBeVisible();
  await userEvent.fill(page.getByLabelText(/^Reason/), "Not reachable here");
  await userEvent.click(page.getByRole("button", { name: "Ignore 3 findings" }));
  await expect.element(page.getByText(/3 findings ignored/)).toBeVisible();
  expect(posted.length).toBe(2);
});
