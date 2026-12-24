import type { ApplicationSnapshot } from "@versionstead/contracts/application";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import { router } from "./router";

let container: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  container?.remove();
  vi.restoreAllMocks();
  localStorage.removeItem("versionstead.sidebar-width");
  localStorage.removeItem("versionstead.sidebar-collapsed");
});

const at = "2026-12-20T00:00:00Z";
const evidence = {
  status: "complete" as const,
  lastAttempt: at,
  lastSuccess: at,
  coverage: [],
  errors: [],
};
const monitoring: MonitoringSnapshot = {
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
    paused: true,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: { collector: "npm-bun-global-v1", evidence, installations: [] },
  projects: [
    {
      id: "shop",
      name: "shop",
      path: "/work/shop",
      mode: "maintained",
      packageManager: "pnpm",
      manifestPath: "/work/shop/package.json",
      lockfilePath: "/work/shop/pnpm-lock.yaml",
      evidence,
      dependencies: [],
      createdAt: at,
    },
  ],
  findings: [],
  history: [],
  notifications: [],
  scanProgress: { active: null, queued: [] },
};
const missing = { available: false, version: null };
const application: ApplicationSnapshot = {
  preferences: {
    gitEnabled: true,
    automaticRepositoryScans: true,
    automaticAppUpdateChecks: false,
  },
  providers: [],
  tools: { git: missing, github: missing, gitlab: missing, tailscale: missing },
  networkAddresses: [],
  credentialStorageAvailable: true,
  sharing: {
    enabled: false,
    address: "",
    port: 4389,
    fingerprint: null,
    error: null,
    clients: [],
  },
  computers: [],
  update: {
    status: "idle",
    currentVersion: "0.0.0",
    latestVersion: null,
    releaseUrl: null,
    notes: null,
    checkedAt: null,
    error: null,
  },
};

// The app's own router at `path`, served the fixtures below.
function render(
  path: string,
  app = application,
  answer?: (url: string, init?: RequestInit) => Response | undefined,
) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const answered = answer?.(url, init);
    if (answered) return answered;
    return url.endsWith("/api/monitoring")
      ? Response.json(monitoring)
      : url.endsWith("/api/application")
        ? Response.json(app)
        : new Response("not found", { status: 404 });
  });
  router.update({ history: createMemoryHistory({ initialEntries: [path] }) });
  // The tests share one router, which otherwise stays on the page the last one left.
  void router.load();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  root.render(<RouterProvider router={router} />);
}

// The app's own router: the page renders from its route, which changes later than the address.
test("Project settings opens from another settings page", async () => {
  await page.viewport(1280, 900);
  render("/settings/scanning");
  await expect.element(page.getByText("Scheduled scans", { exact: true })).toBeVisible();

  await userEvent.click(page.getByRole("link", { name: "Projects", exact: true }));
  await expect
    .element(page.getByRole("button", { name: "shop" }))
    .toHaveAttribute("aria-current", "true");
  await expect.element(page.getByRole("textbox", { name: "Project name" })).toHaveValue("shop");
  await expect.element(page.getByText("Something went wrong")).not.toBeInTheDocument();
});

test("the notices for code Versionstead includes are readable in the app", async () => {
  await page.viewport(1280, 900);
  render("/settings/general");
  await userEvent.click(page.getByRole("link", { name: "General", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "View notices" }));
  const dialog = page.getByRole("dialog", { name: "Open source notices" });
  await expect.element(dialog.getByText(/Copyright \(c\) 2026 T3 Tools Inc\./)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

test("the sidebar's edge resizes it within bounds, remembers the width, and resets on double click", async () => {
  await page.viewport(1280, 900);
  render("/settings/appearance");
  const edge = page.getByRole("separator", { name: "Resize sidebar" });
  await expect.element(edge).toHaveAttribute("aria-valuenow", "205");
  const width = () => document.getElementById("workspace-sidebar")!.getBoundingClientRect().width;

  // Pointer drag: the width follows the pointer and is kept when it is released.
  const handle = edge.element();
  const box = handle.getBoundingClientRect();
  // A synthetic pointer is not one the browser can capture.
  handle.setPointerCapture = () => {};
  const point = (x: number) => ({
    bubbles: true,
    pointerId: 1,
    button: 0,
    clientX: x,
    clientY: 300,
  });
  handle.dispatchEvent(new PointerEvent("pointerdown", point(box.x + 4)));
  handle.dispatchEvent(new PointerEvent("pointermove", point(box.x + 104)));
  handle.dispatchEvent(new PointerEvent("pointerup", point(box.x + 104)));
  await expect.element(edge).toHaveAttribute("aria-valuenow", "305");
  expect(width()).toBe(305);
  expect(localStorage.getItem("versionstead.sidebar-width")).toBe("305");

  // Keyboard, clamped at the maximum.
  (handle as HTMLElement).focus();
  await userEvent.keyboard("{End}{ArrowRight}");
  await expect.element(edge).toHaveAttribute("aria-valuenow", "400");
  await userEvent.keyboard("{Home}{ArrowLeft}");
  await expect.element(edge).toHaveAttribute("aria-valuenow", "180");

  await userEvent.dblClick(edge);
  await expect.element(edge).toHaveAttribute("aria-valuenow", "205");
  expect(width()).toBe(205);
});

const sidebar = () => document.getElementById("workspace-sidebar")!;
const shown = () => expect.poll(() => sidebar().getClientRects().length > 0);
const sidebarButton = (name: "Show sidebar" | "Hide sidebar") => page.getByRole("button", { name });

test("in a narrow window the sidebar starts hidden and opens over the page", async () => {
  await page.viewport(800, 900);
  render("/settings/general");
  await expect.element(sidebarButton("Show sidebar")).toHaveAttribute("aria-expanded", "false");
  await shown().toBe(false);
  const workspace = document.querySelector<HTMLElement>(".workspace")!;
  const width = workspace.getBoundingClientRect().width;
  expect(width).toBe(800);

  await userEvent.click(sidebarButton("Show sidebar"));
  await shown().toBe(true);
  expect(workspace.getBoundingClientRect().width).toBe(width);
  // What the sidebar covers cannot take focus or clicks.
  expect(workspace.inert).toBe(true);

  // Escape closes it, and only it: the settings page stays, and focus is not lost with the sidebar.
  await userEvent.click(page.getByRole("combobox", { name: "Search settings" }));
  await userEvent.keyboard("{Escape}");
  await shown().toBe(false);
  await expect.element(sidebarButton("Show sidebar")).toHaveFocus();
  expect(router.state.location.pathname).toBe("/settings/general");
  expect(workspace.inert).toBe(false);

  // So does a click beside it.
  await userEvent.click(sidebarButton("Show sidebar"));
  await shown().toBe(true);
  document.elementFromPoint(790, 500)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await shown().toBe(false);

  // Following a link closes it and lands on the new page.
  await userEvent.click(sidebarButton("Show sidebar"));
  await userEvent.click(page.getByRole("link", { name: "Scanning", exact: true }));
  await expect.element(page.getByText("Scheduled scans", { exact: true })).toBeVisible();
  await shown().toBe(false);
  await expect.poll(() => document.activeElement?.id).toBe("content");

  // So does a link to the page that is already open.
  await userEvent.click(sidebarButton("Show sidebar"));
  await userEvent.click(page.getByRole("link", { name: "Scanning", exact: true }));
  await shown().toBe(false);
  await expect.element(sidebarButton("Show sidebar")).toHaveFocus();

  // The search shortcut opens it at the search field.
  await userEvent.keyboard("/");
  await expect.poll(() => document.activeElement?.id).toBe("settings-search");
  await shown().toBe(true);
});

test("a narrow window leaves the choice made in a wide one alone", async () => {
  await page.viewport(1280, 900);
  render("/settings/general");
  await userEvent.click(page.getByRole("link", { name: "General", exact: true }));
  await expect.element(sidebarButton("Hide sidebar")).toBeVisible();
  await page.viewport(800, 900);
  await shown().toBe(false);
  // Hidden by the window is not a changed setting.
  await expect
    .element(page.getByRole("button", { name: "Restore device defaults" }))
    .toBeDisabled();
  await page.viewport(1280, 900);
  await shown().toBe(true);

  await userEvent.click(sidebarButton("Hide sidebar"));
  await page.viewport(800, 900);
  await userEvent.click(sidebarButton("Show sidebar"));
  await shown().toBe(true);
  await page.viewport(1280, 900);
  await shown().toBe(false);
  expect(localStorage.getItem("versionstead.sidebar-collapsed")).toBe("true");
});

test("a gh sign-in shows as signed in, and the switch connects with it without a dialog", async () => {
  await page.viewport(1280, 900);
  const github = { kind: "github" as const, checkedAt: null, error: null };
  const signedIn: ApplicationSnapshot = {
    ...application,
    providers: [{ ...github, enabled: false, account: null }],
    tools: {
      ...application.tools,
      github: { available: true, version: "gh version 2.108.0", signedIn: true, account: "owner" },
    },
  };
  const connected: ApplicationSnapshot = {
    ...signedIn,
    providers: [{ ...github, enabled: true, account: "owner" }],
  };
  const posted: unknown[] = [];
  render("/settings/source-control", signedIn, (url, init) => {
    if (!url.endsWith("/api/application/providers/connect")) return undefined;
    posted.push(JSON.parse(String(init?.body)));
    return Response.json(connected);
  });
  // The router outlives each test, so it may still show the previous one's page.
  await userEvent.click(page.getByRole("link", { name: "Source control", exact: true }));
  const toggle = page.getByRole("switch", { name: "Enable GitHub repository scans" });
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  await expect.element(page.getByText(/Authenticated as.*with the gh CLI/)).toBeVisible();
  await expect.element(page.getByText("Not connected")).not.toBeInTheDocument();

  // Showing the sign-in must not use it: only the owner's click does.
  expect(posted).toEqual([]);
  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  expect(posted).toEqual([{ kind: "github", useCli: true }]);
  await expect
    .element(page.getByRole("dialog", { name: "Connect GitHub" }))
    .not.toBeInTheDocument();
});

test("Back and Forward move between pages of the app and stop at its first page", async () => {
  await page.viewport(1280, 900);
  render("/settings/general");
  // The router outlives each test, so load this one's page rather than keep the last one's.
  await router.load();
  const title = (name: string) => page.getByRole("heading", { name, level: 1, exact: true });
  await expect.element(title("General")).toBeVisible();
  // On the first page Back does nothing: in a browser it would leave the app.
  const leave = vi.spyOn(window.history, "back");
  await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
  await expect.element(title("General")).toBeVisible();
  expect(leave).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("link", { name: "Appearance", exact: true }));
  await expect.element(title("Appearance")).toBeVisible();
  await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
  await expect.element(title("General")).toBeVisible();
  await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
  await expect.element(title("Appearance")).toBeVisible();
});

test("a parent folder lists its projects to tick, and adds only those", async () => {
  await page.viewport(1280, 900);
  const added: string[] = [];
  const found = {
    path: "/work",
    projects: ["admin", "docs", "shop"].map((name) => ({
      path: `/work/${name}`,
      name,
      packageManager: "pnpm",
    })),
    unsupported: ["legacy"],
    unreadable: [],
    truncated: false,
  };
  let refuse = true;
  render("/projects", application, (url, init) => {
    if (url.endsWith("/api/projects/find")) return Response.json(found);
    if (url.endsWith("/api/projects") && init?.method === "POST") {
      const input = JSON.parse(String(init.body)) as { path: string; mode: string };
      if (input.path === "/work/docs" && refuse)
        return Response.json({ error: "The selected directory is missing." }, { status: 400 });
      added.push(`${input.path} ${input.mode}`);
      return Response.json(project(input.path), { status: 201 });
    }
    if (url.endsWith("/api/monitoring"))
      return Response.json({
        ...monitoring,
        projects: [...monitoring.projects, ...added.map((entry) => project(entry.split(" ")[0]!))],
      });
    return undefined;
  });
  const project = (path: string) => ({
    ...monitoring.projects[0]!,
    id: path.slice(1).replace("/", "-"),
    name: path.split("/").at(-1)!,
    path,
  });
  await userEvent.click(page.getByRole("button", { name: "Add project", exact: true }));
  await userEvent.click(page.getByRole("button", { name: /^Several projects/ }));
  await userEvent.fill(page.getByRole("textbox", { name: "Parent folder path" }), "/work");
  await userEvent.click(page.getByRole("button", { name: "Find projects" }));

  // Escape goes back one step with the path kept, instead of closing the dialog.
  await expect.element(page.getByText("3 projects directly inside /work.")).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("textbox", { name: "Parent folder path" }))
    .toHaveValue("/work");
  await userEvent.click(page.getByRole("button", { name: "Find projects" }));

  // Nothing is ticked for the owner, and one already monitored cannot be added twice.
  const box = (name: string) => page.getByRole("checkbox", { name: new RegExp(`^${name}`) });
  await expect.element(box("admin")).not.toBeChecked();
  await expect.element(box("shop")).toBeDisabled();
  await expect.element(page.getByText(/legacy/)).toBeVisible();
  const add = (name: string) => page.getByRole("button", { name, exact: true });
  await expect.element(add("Add 0 projects")).toBeDisabled();

  // One that fails stays ticked with its reason; the one before it is added and says so.
  await userEvent.click(page.getByRole("button", { name: "Select all" }));
  await userEvent.click(add("Add 2 projects"));
  await expect
    .element(page.getByRole("alert").getByText(/docs: The selected directory is missing/))
    .toBeVisible();
  await expect.element(box("admin")).toBeDisabled();
  await expect.element(box("docs")).toBeChecked();
  expect(added).toEqual(["/work/admin maintained"]);

  refuse = false;
  await userEvent.click(add("Add 1 project"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(added).toEqual(["/work/admin maintained", "/work/docs maintained"]);
});
