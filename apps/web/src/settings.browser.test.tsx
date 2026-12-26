import type { ApplicationSnapshot } from "@versionstead/contracts/application";
import type { DesktopBridge } from "@versionstead/contracts/desktop";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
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
  answer?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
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

test("Project settings also holds the maintenance intent and the scan schedule", async () => {
  await page.viewport(1280, 900);
  const sent: unknown[] = [];
  render("/settings/project", application, (url, init) => {
    if (!url.includes("/api/projects/") || init?.method !== "PATCH") return undefined;
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ...monitoring.projects[0], ...(sent.at(-1) as object) });
  });
  await expect.element(page.getByRole("textbox", { name: "Project name" })).toHaveValue("shop");
  await page.getByRole("combobox", { name: "Maintenance intent" }).click();
  await page.getByRole("option", { name: "Watch only" }).click();
  await expect.poll(() => sent).toEqual([{ mode: "watch" }]);
  await page.getByRole("combobox", { name: "Automatic scans" }).click();
  await page.getByRole("option", { name: "No automatic scans" }).click();
  await expect.poll(() => sent).toEqual([{ mode: "watch" }, { schedule: "paused" }]);
});

test("a settings page says monitoring cannot be reached instead of showing nothing", async () => {
  await page.viewport(1280, 900);
  // The application answers; monitoring does not.
  render("/settings/scanning", application, (url) =>
    url.endsWith("/api/monitoring") || url.endsWith("/api/monitoring/progress")
      ? Response.json({ error: "Monitoring is restarting." }, { status: 503 })
      : undefined,
  );
  await expect.element(page.getByRole("heading", { name: "Scanning", level: 1 })).toBeVisible();
  await expect
    .element(page.getByText(/monitoring could not be reached, so these settings cannot be read/))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Try again" })).toBeVisible();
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

test("Settings keeps a way back to the setup checklist after the first run", async () => {
  await page.viewport(1280, 900);
  render("/settings/general");
  await router.load();
  await userEvent.click(page.getByRole("link", { name: "Open checklist" }));
  await expect
    .element(page.getByRole("heading", { name: "Welcome to Versionstead", level: 1 }))
    .toBeVisible();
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
    projects: ["admin", "docs", "shop", "wiki"].map((name) => ({
      // Windows ignores case in a path, and the folder may have been renamed since it was added.
      path: `/work/${name === "shop" ? "SHOP" : name}`,
      name,
      packageManager: "pnpm",
    })),
    unsupported: ["legacy"],
    unreadable: [],
    truncated: false,
  };
  let refuse = true;
  render("/projects", application, (url, init) => {
    if (url.endsWith("/api/projects/find")) {
      expect([init?.method, init?.body]).toEqual(["POST", '{"path":"/work"}']);
      return Response.json(found);
    }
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
  // What is not built yet is said in words, not shown as a row that looks like a choice.
  await expect
    .element(page.getByText("Not supported yet: Azure DevOps, Bitbucket, Forgejo and Gitea."))
    .toBeVisible();
  await expect.element(page.getByText("Coming soon")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /Bitbucket/ })).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: /^Several projects/ }));
  await userEvent.fill(page.getByRole("textbox", { name: "Parent folder path" }), "/work");
  await userEvent.click(page.getByRole("button", { name: "Find projects" }));

  // Escape goes back one step with the path kept, instead of closing the dialog.
  await expect.element(page.getByText("4 projects inside /work.")).toHaveFocus();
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
  await userEvent.click(box("admin"));
  await userEvent.click(box("docs"));
  // Closing between two requests would hide why a later one failed, so it stays off for all of them.
  const closeButton = page.getByRole("button", { name: "Close dialog" }).element();
  const closable: boolean[] = [];
  const watcher = new MutationObserver(() => closable.push(!closeButton.hasAttribute("disabled")));
  watcher.observe(closeButton, { attributes: true, attributeFilter: ["disabled"] });
  await userEvent.click(add("Add 2 projects"));
  await expect
    .element(
      page
        .getByRole("alert")
        .getByText(/docs: The selected directory is missing.*1 project before it was added/),
    )
    .toBeVisible();
  await expect.element(box("admin")).toBeDisabled();
  await expect.element(box("docs")).toBeChecked();
  await expect.poll(() => closable).toEqual([false, true]);
  watcher.disconnect();
  expect(added).toEqual(["/work/admin maintained"]);

  refuse = false;
  await userEvent.click(add("Add 1 project"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(added).toEqual(["/work/admin maintained", "/work/docs maintained"]);
});

const openSeveral = async () => {
  await userEvent.click(page.getByRole("button", { name: "Add project", exact: true }));
  await userEvent.click(page.getByRole("button", { name: /^Several projects/ }));
  await userEvent.fill(page.getByRole("textbox", { name: "Parent folder path" }), "/work");
  await userEvent.click(page.getByRole("button", { name: "Find projects" }));
};

test("a failed search keeps the keyboard in the dialog, and closing it stops a running one", async () => {
  await page.viewport(1280, 900);
  const signals: AbortSignal[] = [];
  render("/projects", application, (url, init) => {
    if (!url.endsWith("/api/projects/find")) return undefined;
    signals.push(init!.signal!);
    if (signals.length === 1)
      return Response.json({ error: "Network shares are not supported yet." }, { status: 400 });
    return new Promise((_resolve, reject) =>
      init!.signal!.addEventListener("abort", () => reject(new Error("Stopped by closing"))),
    );
  });
  await openSeveral();
  await expect.element(page.getByRole("alert").getByText(/Network shares/)).toBeVisible();
  // Escape goes back one step instead of closing the dialog.
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: /^Several projects/ })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Close dialog" }));

  // Escape stops a running search and keeps the path, whether a click or Enter started it.
  await openSeveral();
  const field = page.getByRole("textbox", { name: "Parent folder path" });
  const searching = page.getByRole("button", { name: "Searching…" });
  await expect.element(searching).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "Find projects" })).toBeEnabled();
  expect(signals[1]!.aborted).toBe(true);
  await expect.element(field).toHaveValue("/work");
  await userEvent.click(field);
  await userEvent.keyboard("{Enter}");
  await expect.element(searching).toBeVisible();
  // A second Enter does not start a second search.
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "Find projects" })).toBeEnabled();
  expect(signals.length).toBe(3);
  expect(signals[2]!.aborted).toBe(true);

  await userEvent.click(page.getByRole("button", { name: "Find projects" }));
  await expect.poll(() => signals.length).toBe(4);
  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(signals[3]!.aborted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(page.getByText("Stopped by closing")).not.toBeInTheDocument();
});

test("the project limit counts every project, also two branches of one repository", async () => {
  await page.viewport(1280, 900);
  const projects = Array.from({ length: 49 }, (_, index) => ({
    ...monitoring.projects[0]!,
    id: `p${index}`,
    name: `p${index}`,
    path: index < 2 ? "https://github.com/owner/one" : `/other/p${index}`,
  }));
  render("/projects", application, (url, init) => {
    if (url.endsWith("/api/monitoring")) return Response.json({ ...monitoring, projects });
    if (url.endsWith("/api/projects/find"))
      return Response.json({
        path: "/work",
        projects: ["a", "b"].map((name) => ({
          path: `/work/${name}`,
          name,
          packageManager: "npm",
        })),
        unsupported: [],
        unreadable: [],
        truncated: false,
      });
    if (url.endsWith("/api/projects") && init?.method === "POST")
      return Response.json({ error: "The selected directory is missing." }, { status: 400 });
    return undefined;
  });
  await openSeveral();
  await userEvent.click(page.getByRole("button", { name: "Select all" }));
  await expect.element(page.getByRole("alert").getByText(/you can add 1 more/)).toBeVisible();
  const add = page.getByRole("button", { name: /^Add \d projects?$/ });
  await expect.element(add).toBeDisabled();
  await userEvent.click(page.getByRole("checkbox", { name: /^b/ }));
  await userEvent.click(add);
  // With none added before it, the reason does not claim any were.
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("a: The selected directory is missing. Untick it or try again.");
});

test("Diagnostics checks on request, copies a report without names, and says when a check fails", async () => {
  await page.viewport(1280, 900);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  let status = "ok";
  let checkedAt = at;
  let reads = 0;
  render("/settings/general", application, (url) => {
    if (!url.endsWith("/api/diagnostics")) return undefined;
    reads += 1;
    if (status === "refuse") return Response.json({ error: "Check refused." }, { status: 500 });
    if (status === "slow") throw new DOMException("signal timed out", "TimeoutError");
    return Response.json({
      checkedAt,
      database: { status, schemaVersion: 2, sizeBytes: 410_000, reclaimableBytes: 0 },
      logBytes: 12_000,
    });
  });
  const run = page.getByRole("button", { name: "Run checks" });
  await expect.element(run).toBeVisible();
  // Nothing is read until the owner asks, and there is nothing to copy before that.
  expect(reads).toBe(0);
  const copy = page.getByRole("button", { name: "Copy report" });
  await expect.element(copy).not.toBeInTheDocument();
  // Only the desktop app can open a folder.
  await expect.element(page.getByText("Logs folder")).not.toBeInTheDocument();

  await run.click();
  await expect.element(page.getByText(/passed its check \(410 KB\)/)).toBeVisible();
  // The time counts up by itself, so it stays outside what a screen reader is told.
  const spoken = page.getByRole("status").filter({ hasText: "passed its check" });
  expect(spoken.element().textContent).toBe(
    "The database passed its check (410 KB). The log holds 12 KB.",
  );
  // The same answer again is still an answer: its text is put in anew, so it is announced again.
  const first = spoken.element().firstElementChild;
  checkedAt = "2026-12-20T00:00:05Z";
  await run.click();
  await expect.poll(() => spoken.element().firstElementChild !== first).toBe(true);
  await copy.click();
  expect(write.mock.calls[0]![0]).toMatch(/^Versionstead diagnostics\nVersion: 0\.0\.0\n/);
  expect(write.mock.calls[0]![0]).not.toMatch(/shop|My PC|\bwork\b/);

  status = "damaged";
  await run.click();
  await expect.element(page.getByText(/database is damaged/)).toBeVisible();

  // A check that did not run leaves the earlier result, which carries its own time.
  status = "refuse";
  await run.click();
  await expect.element(page.getByText("Check refused.")).toBeVisible();
  await expect.element(page.getByText(/database is damaged/)).toBeVisible();
  status = "slow";
  await run.click();
  await expect.element(page.getByText("The coordinator took too long to respond.")).toBeVisible();
});

test("connections lost at start are said on every page until the owner dismisses it", async () => {
  await page.viewport(1280, 900);
  let lost: string | null = "2026-12-20T08:00:00.000Z";
  const sent: string[] = [];
  render("/settings/general", { ...application, connectionsLostAt: lost }, (url, init) => {
    if (url.endsWith("/api/application/connections-lost")) {
      sent.push(String(init?.body));
      lost = null;
    }
    return url.includes("/api/application")
      ? Response.json({ ...application, connectionsLostAt: lost })
      : undefined;
  });
  const banner = page.getByRole("region", { name: "Saved connections could not be read" });
  await expect.element(banner).toBeVisible();
  await expect.element(banner.getByText(/started without them/)).toBeVisible();
  await expect.element(banner.getByText(/What this PC has scanned is unchanged/)).toBeVisible();
  await banner.getByRole("button", { name: "Dismiss" }).click();
  await expect.element(banner).not.toBeInTheDocument();
  expect(sent).toEqual(["{}"]);
});

test("no banner about connections when none were lost", async () => {
  await page.viewport(1280, 900);
  render("/settings/general");
  await expect.element(page.getByRole("button", { name: "Run checks" })).toBeVisible();
  await expect
    .element(page.getByText("Saved connections could not be read"))
    .not.toBeInTheDocument();
});

test("Diagnostics lists what else is wrong: a listener that is not listening and a PC that could not be read", async () => {
  await page.viewport(1280, 900);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const troubled: ApplicationSnapshot = {
    ...application,
    sharing: { ...application.sharing, enabled: true, error: "Port 4319 is in use." },
    computers: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        label: "Den",
        origin: "https://192.168.1.77:4389",
        fingerprint: "f".repeat(64),
        deviceId: "22222222-2222-4222-8222-222222222222",
        checkedAt: null,
        error: "Not reachable",
        snapshotDigest: null,
      },
    ],
  };
  render("/settings/general", troubled, (url) =>
    url.endsWith("/api/diagnostics")
      ? Response.json({
          checkedAt: at,
          database: { status: "ok", schemaVersion: 2, sizeBytes: 410_000, reclaimableBytes: 0 },
          logBytes: 12_000,
        })
      : undefined,
  );
  // Nothing is judged before the owner asks.
  await expect.element(page.getByText(/On, but not listening/)).not.toBeInTheDocument();
  // The desktop app also says whether its window runs in Chromium's sandbox.
  window.versionstead = {
    windowSandbox: async () => false,
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  onTestFinished(() => void delete window.versionstead);
  await page.getByRole("button", { name: "Run checks" }).click();
  const list = page.getByRole("list", { name: "Other checks" });
  await expect.element(list).toBeVisible();
  await expect.element(list.getByText(/^Window sandbox: Problem\. Off\./)).toBeVisible();
  // A problem is said in words, not by colour alone, and what passed is listed too.
  await expect
    .element(list.getByText(/^Network access: Problem\. On, but not listening/))
    .toBeVisible();
  await expect
    .element(list.getByText(/^Connected PCs: Problem\. 1 of 1 connected PCs could not be read/))
    .toBeVisible();
  await expect.element(list.getByText(/^Saved sign-ins: The credential store/)).toBeVisible();
  await page.getByRole("button", { name: "Copy report" }).click();
  const report = write.mock.calls[0]![0] as string;
  expect(report).toMatch(/\nNetwork access: problem\. On, but not listening/);
  expect(report).not.toMatch(/Den|192\.168|4319|4389/);
});

test("the desktop app opens the logs folder from Settings, and says when it cannot", async () => {
  await page.viewport(1280, 900);
  const openLogsFolder = vi.fn().mockRejectedValue(new Error("/home/me/logs"));
  window.versionstead = {
    openLogsFolder,
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/settings/general");
    await page.getByRole("button", { name: "Open logs folder" }).click();
    await expect.element(page.getByText("The logs folder could not be opened.")).toBeVisible();
    expect(openLogsFolder).toHaveBeenCalledOnce();
  } finally {
    delete window.versionstead;
  }
});

test("Open at login says when a background host scans and nothing would announce what it finds", async () => {
  await page.viewport(1280, 900);
  let openAtLogin = false;
  window.versionstead = {
    loginItem: async () => ({ openAtLogin }),
    setLoginItem: async (value: boolean) => ({ openAtLogin: (openAtLogin = value) }),
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/settings/general", application, (url) =>
      url.endsWith("/api/monitoring")
        ? Response.json({
            ...monitoring,
            runtime: { ...monitoring.runtime, mode: "background", host: "boot-task" },
          })
        : undefined,
    );
    const note = page.getByText(/nothing announces what it finds until you open Versionstead/);
    await expect.element(note).toBeVisible();
    await page.getByRole("switch", { name: "Open Versionstead at login" }).click();
    await expect.element(note).not.toBeInTheDocument();
  } finally {
    delete window.versionstead;
  }
});

test("a notification click in the desktop app changes the page in place, and an open dialog is kept", async () => {
  await page.viewport(1280, 900);
  let go: (path: unknown) => void = () => {};
  window.versionstead = {
    onNavigate: (listener: (path: unknown) => void) => {
      go = listener;
      return () => {};
    },
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/settings/general");
    const notices = page.getByRole("button", { name: "View notices" });
    await expect.element(notices).toBeVisible();
    // Never a place outside the app.
    go("https://example.com/");
    go("//example.com/");
    go("/settings/notifications");
    await expect.element(page.getByText("Notify about new findings")).toBeVisible();
    await expect.element(notices).not.toBeInTheDocument();

    // A dialog holds what the owner was doing: it stays, and the way there is offered instead.
    go("/settings/general");
    await userEvent.click(notices);
    const dialog = page.getByRole("dialog", { name: "Open source notices" });
    await expect.element(dialog).toBeVisible();
    go("/settings/notifications");
    await expect.element(page.getByText("A dialog is open, so this page was kept.")).toBeVisible();
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(notices).toBeVisible();
    await page.getByRole("button", { name: "Go there" }).click();
    await expect.element(page.getByText("Notify about new findings")).toBeVisible();
  } finally {
    delete window.versionstead;
  }
});

test("the desktop app's Settings turn on a shortcut that shows the window from any app", async () => {
  await page.viewport(1280, 900);
  let state = { available: true, enabled: false, registered: false };
  const setShowShortcut = vi.fn(async (enabled: boolean) => {
    // Another application holds the keys: the choice is kept, and it does not work.
    state = { available: true, enabled, registered: false };
    return state;
  });
  window.versionstead = {
    showShortcut: async () => state,
    setShowShortcut,
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/settings/general");
    const toggle = page.getByRole("switch", { name: "Show Versionstead from any app" });
    await expect.element(toggle).not.toBeChecked();
    await expect
      .element(page.getByText(/Ctrl\+Alt\+Shift\+V shows this window from any application\./))
      .toBeVisible();
    await toggle.click();
    expect(setShowShortcut).toHaveBeenCalledWith(true);
    await expect.element(toggle).toBeChecked();
    await expect.element(page.getByText(/Another application holds/)).toBeVisible();
  } finally {
    delete window.versionstead;
  }
});

test("a Wayland session is told why the shortcut is not offered", async () => {
  await page.viewport(1280, 900);
  window.versionstead = {
    showShortcut: async () => ({ available: false, enabled: false, registered: false }),
    setShowShortcut: async () => ({ available: false, enabled: false, registered: false }),
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/settings/general");
    await expect.element(page.getByText(/Not offered in a Wayland session/)).toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: "Show Versionstead from any app" }))
      .toBeDisabled();
  } finally {
    delete window.versionstead;
  }
});

test("the desktop app's Settings choose the editor and terminal that projects open in", async () => {
  await page.viewport(1280, 900);
  window.versionstead = {
    openProject: async () => {},
    platform: "linux",
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/settings/general");
    await page.getByRole("combobox", { name: "Editor for projects" }).click();
    await page.getByRole("option", { name: "Zed" }).click();
    expect(localStorage.getItem("versionstead.open-editor")).toBe("zed");
    await page.getByRole("combobox", { name: "Terminal for projects" }).click();
    await page.getByRole("option", { name: "Ghostty" }).click();
    expect(localStorage.getItem("versionstead.open-terminal")).toBe("ghostty");
    await page.getByRole("combobox", { name: "Editor for projects" }).click();
    await page.getByRole("option", { name: "Automatic" }).click();
    expect(localStorage.getItem("versionstead.open-editor")).toBeNull();
  } finally {
    localStorage.removeItem("versionstead.open-editor");
    localStorage.removeItem("versionstead.open-terminal");
    delete window.versionstead;
  }
});

test("the desktop app sends a test notification from Settings, and says when the system did not show it", async () => {
  await page.viewport(1280, 900);
  const sendTestNotification = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("Error invoking remote method: C:\\Users\\me"));
  window.versionstead = {
    sendTestNotification,
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/settings/notifications");
    const send = page.getByRole("button", { name: "Send a test notification" });
    await send.click();
    await expect.element(page.getByText(/^A test notification was sent\./)).toBeVisible();
    await send.click();
    await expect
      .element(page.getByText(/^The system did not show the test notification\./))
      .toBeVisible();
    expect(sendTestNotification).toHaveBeenCalledTimes(2);
  } finally {
    delete window.versionstead;
  }
});

test("a browser has no test notification to send", async () => {
  await page.viewport(1280, 900);
  render("/settings/notifications");
  await expect
    .element(page.getByRole("switch", { name: "Notify when a runtime reaches end of life" }))
    .toBeVisible();
  expect(document.body.textContent).not.toContain("Send a test notification");
});

test("the end-of-life notice is a switch under Notifications, off until turned on", async () => {
  await page.viewport(1280, 900);
  const patched: unknown[] = [];
  render("/settings/notifications", application, (url, init) => {
    if (!url.endsWith("/api/settings") || init?.method !== "PATCH") return undefined;
    patched.push(JSON.parse(String(init.body)));
    return Response.json({ ...monitoring.settings, notifyEndOfLife: true });
  });
  const notice = page.getByRole("switch", { name: "Notify when a runtime reaches end of life" });
  await expect.element(notice).toBeVisible();
  await expect.element(notice).not.toBeChecked();
  await notice.click();
  await expect.poll(() => patched).toEqual([{ notifyEndOfLife: true }]);
});

test("the notification address is saved only once a test message arrives, and can be removed", async () => {
  await page.viewport(1280, 900);
  const outbound = { configured: false, lastSentAt: null, error: null };
  const none: ApplicationSnapshot = { ...application, outbound };
  const set: ApplicationSnapshot = { ...application, outbound: { ...outbound, configured: true } };
  const posted: unknown[] = [];
  let refuse = true;
  render("/settings/notifications", none, (url, init) => {
    if (!url.endsWith("/api/application/outbound")) return undefined;
    const body = JSON.parse(String(init?.body)) as { address: string | null };
    posted.push(body);
    if (refuse)
      return Response.json(
        { error: "The notification address did not accept the message. Check it and try again." },
        { status: 400 },
      );
    return Response.json(body.address === null ? none : set);
  });
  await userEvent.click(page.getByRole("link", { name: "Notifications", exact: true }));
  const field = page.getByLabelText("Notification address", { exact: true });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect.element(save).toBeDisabled();
  await userEvent.fill(field, "https://ntfy.example/topic");
  await userEvent.click(save);
  await expect.element(page.getByText(/did not accept the message/)).toBeVisible();

  refuse = false;
  await userEvent.click(save);
  const remove = page.getByRole("button", { name: "Remove", exact: true });
  await expect.element(remove).toBeVisible();
  await expect.element(field).not.toBeInTheDocument();
  await userEvent.click(remove);
  await expect.element(field).toBeVisible();
  expect(posted).toEqual([
    { address: "https://ntfy.example/topic" },
    { address: "https://ntfy.example/topic" },
    { address: null },
  ]);
});

// No screen reader runs here, so this reads what Chromium would hand one: the accessibility tree.
// `whole` is a page; a dialog or menu over it leaves the page inert, so only its controls are judged.
async function unspoken(whole = true) {
  const session = cdp();
  const { frameTree } = await session.send("Page.getFrameTree");
  const frame = frameTree.childFrames?.find((child) => child.frame.name === "vitest-iframe");
  const { nodes } = await session.send("Accessibility.getFullAXTree", {
    ...(frame ? { frameId: frame.frame.id } : {}),
  });
  const exposed = nodes.filter((node) => !node.ignored);
  const named = new Set([
    ...["button", "link", "textbox", "searchbox", "combobox", "listbox", "checkbox", "switch"],
    ...["radio", "slider", "spinbutton", "tab", "menuitem", "image", "table", "grid", "dialog"],
    ...["progressbar", "meter", "navigation", "menu", "option"],
  ]);
  const problems: string[] = [];
  for (const node of exposed) {
    const role = String(node.role?.value);
    if (!named.has(role) || String(node.name?.value ?? "").trim()) continue;
    const html = node.backendDOMNodeId
      ? (await session.send("DOM.getOuterHTML", { backendNodeId: node.backendDOMNodeId })).outerHTML
      : "";
    problems.push(`${role} without a name: ${html.slice(0, 160)}`);
  }
  // Tab must never stop on something that says nothing: a plain element given a tab stop.
  for (const element of document.querySelectorAll<HTMLElement>("[tabindex]"))
    if (
      element.tabIndex >= 0 &&
      // Base UI's focus guards hand focus straight on; they are hidden from the tree on purpose.
      !element.matches(
        "a[href],button,input,select,textarea,summary,[role],[data-base-ui-focus-guard]",
      ) &&
      element.checkVisibility()
    )
      problems.push(`a tab stop with no role: ${element.outerHTML.slice(0, 160)}`);
  if (!whole) return problems;
  const levels = exposed
    .filter((node) => node.role?.value === "heading")
    .map((node) => Number(node.properties?.find((item) => item.name === "level")?.value.value));
  if (levels.filter((level) => level === 1).length !== 1)
    problems.push(`headings ${levels.join(" ")}: a page has exactly one level 1`);
  levels.forEach((level, index) => {
    if (index && level > levels[index - 1]! + 1)
      problems.push(`headings ${levels.join(" ")}: level ${level} follows ${levels[index - 1]}`);
  });
  const count = (role: string) => exposed.filter((node) => node.role?.value === role).length;
  if (count("main") !== 1) problems.push(`${count("main")} main regions`);
  return problems;
}

test("every page gives a screen reader a name for each control, one main heading, and one main region", async () => {
  await page.viewport(1280, 900);
  const dependency = {
    id: "shop-vite",
    name: "vite",
    packageName: "vite",
    requested: "^1.0.0",
    resolved: "1.0.0",
    origin: "registry" as const,
    role: "production" as const,
    importer: ".",
    availableVersion: "1.0.5",
    latestVersion: "2.0.0",
    versionStatus: "checked" as const,
    advisoryStatus: "checked" as const,
    advisoryIds: ["GHSA-aaaa-bbbb-cccc"],
  };
  const busy: MonitoringSnapshot = {
    ...monitoring,
    inventory: {
      ...monitoring.inventory,
      installations: [
        {
          id: "npm:typescript",
          name: "typescript",
          packageId: "typescript",
          version: "5.8.0",
          availableVersion: "5.9.0",
          updateStatus: "available",
          manager: "npm",
          origin: "registry",
          source: "npm global",
          scope: "user",
          channel: "latest",
        },
      ],
    },
    projects: [{ ...monitoring.projects[0]!, dependencies: [dependency] }],
    findings: [
      {
        id: "a",
        kind: "advisory",
        severity: "high",
        subjectId: "shop",
        subjectLabel: "shop",
        name: "vite",
        packageName: "vite",
        installedVersion: "1.0.0",
        availableVersion: "1.0.5",
        source: "OSV",
        description: "vite: a problem",
        detectedAt: at,
        lastSeenAt: at,
        advisoryUrl: "https://example.test/a",
      },
    ],
    history: [
      {
        id: "scan-1",
        kind: "project",
        targetId: "shop",
        targetLabel: "shop",
        startedAt: at,
        finishedAt: at,
        status: "partial",
        coverage: ["Lockfile"],
        errors: ["One lookup failed."],
      },
    ],
  };
  const connected: ApplicationSnapshot = {
    ...application,
    providers: [{ kind: "github", checkedAt: null, error: null, enabled: true, account: "owner" }],
    tools: {
      ...application.tools,
      github: { available: true, version: "gh version 2.108.0", signedIn: true, account: "owner" },
    },
  };
  render("/", connected, (url) =>
    url.endsWith("/api/monitoring") ? Response.json(busy) : undefined,
  );
  await router.load();
  const problems: string[] = [];
  const titles = new Set<string>();
  for (const path of [
    "/",
    "/pc",
    "/projects",
    "/service",
    "/welcome",
    "/find",
    "/settings/general",
    "/settings/scanning",
    "/settings/notifications",
    "/settings/appearance",
    "/settings/keybindings",
    "/settings/source-control",
    "/settings/connections",
    "/settings/project",
  ] as const) {
    await router.navigate({ to: path });
    await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
    // Past the loading state: the page's own content has replaced its skeleton.
    await expect.poll(() => document.querySelector("[aria-busy=true]")).toBeNull();
    problems.push(...(await unspoken()).map((problem) => `${path}: ${problem}`));
    // The title is what is read out when the page changes, so no two pages share one.
    if (titles.has(document.title)) problems.push(`${path}: its title is also another page's`);
    titles.add(document.title);
  }
  // What opens over a page: the command palette, a dialog it starts, and a row's menu.
  await router.navigate({ to: "/" });
  await userEvent.click(page.getByRole("button", { name: "More actions for vite" }));
  await expect.element(page.getByRole("menu")).toBeVisible();
  problems.push(...(await unspoken(false)).map((problem) => `row menu: ${problem}`));
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("{Control>}k{/Control}");
  const palette = page.getByRole("combobox", { name: /^Search or run a command/ });
  await expect.element(palette).toBeVisible();
  problems.push(...(await unspoken(false)).map((problem) => `palette: ${problem}`));
  await userEvent.fill(palette, "Add project");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("dialog", { name: "Add project" })).toBeVisible();
  problems.push(...(await unspoken(false)).map((problem) => `Add project: ${problem}`));
  expect(problems).toEqual([]);
});

test("Network access warns in the last 30 days of this PC's certificate, and not before", async () => {
  await page.viewport(1280, 900);
  const sharing = (days: number) => ({
    ...application,
    sharing: {
      ...application.sharing,
      enabled: true,
      address: "192.168.1.5",
      fingerprint: "a".repeat(64),
      certificateExpiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
    },
  });
  const warning = page.getByText(/HTTPS certificate of this PC expires/);
  render("/settings/connections", sharing(200));
  await expect.element(page.getByText(/192\.168\.1\.5:4389 · Paired devices only/)).toBeVisible();
  await expect.element(warning).not.toBeInTheDocument();
  root?.unmount();
  container?.remove();
  vi.restoreAllMocks();

  render("/settings/connections", sharing(10.5));
  await expect.element(warning).toBeVisible();
  await expect
    .element(warning)
    .toHaveTextContent(
      "The HTTPS certificate of this PC expires in 10 days. Paired PCs cannot read this PC after that until you turn Network access off and on, and they must then pair again.",
    );
});

test("this PC is renamed from its menu in Connections, and a refused name stays in the dialog", async () => {
  await page.viewport(1280, 900);
  let label = monitoring.device.label;
  const sent: unknown[] = [];
  render("/settings/connections", application, (url, init) => {
    if (url.endsWith("/api/monitoring"))
      return Response.json({ ...monitoring, device: { ...monitoring.device, label } });
    if (!url.endsWith("/api/device")) return undefined;
    const body = JSON.parse(String(init?.body)) as { label: string };
    sent.push([init?.method, body]);
    if (body.label.length > 100)
      return Response.json(
        { error: "Name this PC in 1 to 100 characters, on one line." },
        { status: 400 },
      );
    label = body.label;
    return Response.json({ ...monitoring.device, label });
  });
  await userEvent.click(page.getByRole("button", { name: "More actions for this machine" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Rename this PC…" }));
  const name = page.getByRole("textbox", { name: "Name of this PC" });
  await expect.element(name).toHaveValue("My PC");

  await userEvent.fill(name, "x".repeat(101));
  await userEvent.click(page.getByRole("button", { name: "Rename", exact: true }));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Name this PC in 1 to 100 characters, on one line.");

  await userEvent.fill(name, "Studio desk");
  await userEvent.click(page.getByRole("button", { name: "Rename", exact: true }));
  await expect.element(name).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: "Studio desk" })).toBeVisible();
  expect(sent).toEqual([
    ["PATCH", { label: "x".repeat(101) }],
    ["PATCH", { label: "Studio desk" }],
  ]);
});

test("a public repository outside the account's own list is found by its address and offered as watch only", async () => {
  await page.viewport(1280, 900);
  const connected = {
    ...application,
    providers: [{ kind: "github", checkedAt: null, error: null, enabled: true, account: "owner" }],
  } as ApplicationSnapshot;
  const asked: unknown[] = [];
  render("/projects", connected, (url, init) => {
    if (url.endsWith("/api/application/repositories/github"))
      return Response.json([
        {
          id: "1",
          name: "owner/mine",
          defaultBranch: "main",
          url: "https://github.com/owner/mine",
          private: true,
        },
      ]);
    if (!url.endsWith("/api/application/repositories/find")) return undefined;
    const body = JSON.parse(String(init?.body)) as { name: string };
    asked.push(body);
    return Response.json(
      body.name === "public/tool"
        ? {
            id: "77",
            name: "public/tool",
            defaultBranch: "trunk",
            url: "https://github.com/public/tool",
            private: false,
          }
        : null,
    );
  });
  const from = async (address: string) => {
    await userEvent.click(page.getByRole("button", { name: "Add project", exact: true }));
    await userEvent.click(page.getByRole("button", { name: /^Git URL/ }));
    await userEvent.fill(page.getByRole("textbox", { name: "Repository URL" }), address);
    await userEvent.click(page.getByRole("button", { name: "Continue" }));
  };
  await from("https://github.com/public/tool");
  await expect
    .element(page.getByRole("textbox", { name: "Branch or ref for public/tool" }))
    .toHaveValue("trunk");
  await expect.element(page.getByText("Public · GitHub")).toBeVisible();
  // Not a repository of this account, so nothing here can be changed in it.
  await expect
    .element(page.getByRole("combobox", { name: "Repository maintenance intent" }))
    .toHaveTextContent("Watch only");
  await expect
    .element(page.getByText(/^Your account is not a member of this repository\./))
    .toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Close dialog", exact: true }));

  await from("https://github.com/hidden/tool");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "GitHub shows no repository hidden/tool to this account. Check the address; a private repository needs an account that can read it.",
    );
  expect(asked).toEqual([
    { kind: "github", name: "public/tool" },
    { kind: "github", name: "hidden/tool" },
  ]);
});

test("a finding of a GitHub project offers a prefilled new issue, and one of a local folder does not", async () => {
  await page.viewport(1280, 900);
  const advisory = (id: string, subjectId: string, name: string) => ({
    id,
    kind: "advisory",
    subjectId,
    subjectLabel: subjectId,
    name,
    packageName: name,
    installedVersion: "1.0.0",
    availableVersion: "1.0.1",
    severity: "high",
    source: "OSV",
    description: `${name}: a flaw`,
    advisoryUrl: "https://osv.dev/vulnerability/GHSA-1",
    detectedAt: at,
    lastSeenAt: at,
  });
  render("/", application, (url) =>
    url.endsWith("/api/monitoring")
      ? Response.json({
          ...monitoring,
          projects: [
            ...monitoring.projects,
            {
              ...monitoring.projects[0]!,
              id: "api",
              name: "owner/api",
              path: "https://github.com/owner/api",
              repository: {
                provider: "github",
                repositoryId: "7",
                name: "owner/api",
                ref: "main",
                commit: null,
                url: "https://github.com/owner/api",
              },
            },
          ],
          findings: [advisory("f1", "api", "lodash"), advisory("f2", "shop", "minimist")],
        })
      : undefined,
  );
  const issue = page.getByRole("menuitem", { name: "Open an issue for this finding" });
  await userEvent.click(page.getByRole("button", { name: "More actions for lodash" }));
  await expect.element(issue).toBeVisible();
  const address = new URL(issue.element().getAttribute("href")!);
  expect(address.origin + address.pathname).toBe("https://github.com/owner/api/issues/new");
  expect(address.searchParams.get("title")).toBe("High severity advisory: lodash 1.0.0");
  expect(issue.element().getAttribute("target")).toBe("_blank");
  await userEvent.keyboard("{Escape}");

  // A local folder has no repository this app knows of, so there is nowhere to open one.
  await userEvent.click(page.getByRole("button", { name: /^minimist/ }));
  await userEvent.click(page.getByRole("button", { name: "More actions for minimist" }));
  await expect.element(page.getByRole("menuitem", { name: "Open on npm" })).toBeVisible();
  expect(issue.elements().length).toBe(0);
});

test("an address still opens its repository when the account's own list cannot be read", async () => {
  await page.viewport(1280, 900);
  const connected = {
    ...application,
    providers: [{ kind: "github", checkedAt: null, error: null, enabled: true, account: "owner" }],
  } as ApplicationSnapshot;
  const tooLong =
    "Listing this account's repositories took too long (5000 read before the limit). Add a repository by its address with Git URL instead, or narrow what the token can read.";
  render("/projects", connected, (url, init) => {
    if (url.endsWith("/api/application/repositories/github"))
      return Response.json({ error: tooLong }, { status: 400 });
    if (!url.endsWith("/api/application/repositories/find")) return undefined;
    const body = JSON.parse(String(init?.body)) as { name: string };
    return Response.json(
      body.name === "big/tool"
        ? {
            id: "5",
            name: "big/tool",
            defaultBranch: "main",
            url: "https://github.com/big/tool",
            private: true,
          }
        : null,
    );
  });
  await userEvent.click(page.getByRole("button", { name: "Add project", exact: true }));
  // Opened as a list, the failure is what the owner reads, with its way out.
  await userEvent.click(page.getByRole("button", { name: /^GitHub repository/ }));
  await expect.element(page.getByRole("alert")).toHaveTextContent(tooLong);
  await userEvent.click(page.getByRole("button", { name: "Sources" }));

  await userEvent.click(page.getByRole("button", { name: /^Git URL/ }));
  await userEvent.fill(
    page.getByRole("textbox", { name: "Repository URL" }),
    "https://github.com/big/tool",
  );
  await userEvent.click(page.getByRole("button", { name: "Continue" }));
  await expect
    .element(page.getByRole("textbox", { name: "Branch or ref for big/tool" }))
    .toHaveValue("main");
  // Whether the account is a member is not known without its list, so nothing is claimed about it.
  await expect.element(page.getByText(/^Your account is not a member/)).not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

test("a second GitHub account is connected with a token, has its own row, and lists its own repositories", async () => {
  await page.viewport(1280, 900);
  const first = {
    kind: "github" as const,
    checkedAt: null,
    error: null,
    enabled: true,
    account: "owner",
  };
  const one = { ...application, providers: [first] } as ApplicationSnapshot;
  const two = {
    ...one,
    providers: [first, { ...first, slot: 2, account: "work" }],
  } as ApplicationSnapshot;
  const posted: unknown[] = [];
  const listed: string[] = [];
  render("/settings/source-control", one, (url, init) => {
    if (url.endsWith("/api/application/providers/connect")) {
      posted.push(JSON.parse(String(init?.body)));
      return Response.json(two);
    }
    // Once the second account is connected, every later read shows it.
    if (url.endsWith("/api/application") && posted.length) return Response.json(two);
    if (url.includes("/api/application/repositories/github")) {
      listed.push(new URL(url, location.origin).pathname);
      return Response.json([
        {
          id: "9",
          name: "work/api",
          defaultBranch: "main",
          url: "https://github.com/work/api",
          private: true,
        },
      ]);
    }
    if (url.endsWith("/api/application/repositories")) {
      posted.push(JSON.parse(String(init?.body)));
      return Response.json(
        { ...monitoring.projects[0]!, id: "r9", name: "work/api" },
        { status: 201 },
      );
    }
    return undefined;
  });
  await userEvent.click(page.getByRole("link", { name: "Source control", exact: true }));
  const details = (name: string) =>
    page.getByRole("button", { name: `Toggle ${name} details`, exact: true });
  await userEvent.click(details("GitHub"));
  const another = page.getByRole("button", { name: "Add a second GitHub account" });
  await userEvent.click(another);
  const dialog = page.getByRole("dialog", { name: "Connect a second GitHub account" });
  await expect.element(dialog).toBeVisible();
  // The CLI holds one sign-in, which is the first account's.
  await expect
    .element(page.getByRole("button", { name: "Use signed-in gh CLI" }))
    .not.toBeInTheDocument();
  await userEvent.fill(page.getByLabelText("Read-only access token"), "second-token");
  await userEvent.click(page.getByRole("button", { name: "Connect", exact: true }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(posted).toEqual([{ kind: "github", slot: 2, token: "second-token" }]);
  await expect
    .element(page.getByRole("switch", { name: "Enable GitHub (second account) repository scans" }))
    .toHaveAttribute("aria-checked", "true");
  await expect.element(another).not.toBeInTheDocument();

  // Each account lists and adds its own repositories.
  await userEvent.click(details("GitHub"));
  await userEvent.click(details("GitHub (second account)"));
  await userEvent.click(page.getByRole("button", { name: "Select repositories" }));
  await userEvent.click(page.getByRole("button", { name: "Sources" }));
  await expect
    .element(page.getByRole("button", { name: /^GitHub repository Choose/ }))
    .toBeVisible();
  await userEvent.click(
    page.getByRole("button", { name: /^GitHub repository \(second account\)/ }),
  );
  await userEvent.click(page.getByRole("checkbox", { name: /work\/api/ }));
  await userEvent.click(page.getByRole("button", { name: "Continue" }));
  await userEvent.click(page.getByRole("button", { name: "Monitor 1 repository" }));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(listed).toEqual([
    "/api/application/repositories/github/2",
    "/api/application/repositories/github/2",
  ]);
  expect(posted[1]).toEqual({
    kind: "github",
    slot: 2,
    repositoryId: "9",
    ref: "main",
    directory: "",
    mode: "maintained",
  });
});

test("removing a connected PC says when the other PC could not be told", async () => {
  await page.viewport(1280, 900);
  const den = {
    id: "den",
    label: "Den",
    origin: "https://192.168.1.20:4389",
    fingerprint: "a".repeat(64),
    deviceId: "den-device",
    checkedAt: null,
    error: null,
    snapshotDigest: null,
  };
  let revokeError: string | null = "Den did not answer.";
  render("/settings/connections", { ...application, computers: [den] }, (url) =>
    url.endsWith("/api/application/computers/remove")
      ? Response.json({ ...application, revokeError })
      : undefined,
  );
  await userEvent.click(page.getByRole("button", { name: "More actions for Den" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Remove environment" }));
  await userEvent.click(
    page.getByRole("dialog").getByRole("button", { name: "Remove environment" }),
  );
  await expect.element(page.getByText("Removed here, but Den still lists this PC.")).toBeVisible();
  await expect
    .element(
      page.getByText(
        "Den did not answer. On Den, open Settings › Connections and revoke this PC under Authorized clients.",
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Den", exact: true }))
    .not.toBeInTheDocument();

  root?.unmount();
  container?.remove();
  vi.restoreAllMocks();
  revokeError = null;
  render("/settings/connections", { ...application, computers: [den] }, (url) =>
    url.endsWith("/api/application/computers/remove")
      ? Response.json({ ...application, revokeError })
      : undefined,
  );
  await userEvent.click(page.getByRole("button", { name: "More actions for Den" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Remove environment" }));
  await userEvent.click(
    page.getByRole("dialog").getByRole("button", { name: "Remove environment" }),
  );
  await expect
    .element(page.getByText("Environment removed, and Den no longer lists this PC."))
    .toBeVisible();
});

// A pairing link from a PC called Den, as that PC writes it.
const linkFrom = (mutual: boolean, code = "c".repeat(43)) =>
  `https://192.168.1.20:4389/#pair=${btoa(
    JSON.stringify({
      version: 1,
      origin: "https://192.168.1.20:4389",
      fingerprint: "b".repeat(64),
      deviceId: "11111111-2222-4333-8444-555555555555",
      label: "Den",
      code,
      ...(mutual ? { mutual: true } : {}),
    }),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")}`;
const sharingHere = {
  ...application,
  sharing: {
    ...application.sharing,
    enabled: true,
    address: "192.168.1.5",
    fingerprint: "a".repeat(64),
  },
};

test("a pairing link can be made for both ways, which asks for a new link", async () => {
  await page.viewport(1280, 900);
  const asked: unknown[] = [];
  render("/settings/connections", sharingHere, (url, init) => {
    if (!url.endsWith("/api/application/invitation")) return undefined;
    const body = JSON.parse(String(init?.body)) as { mutual?: boolean };
    asked.push(body);
    return Response.json({
      invitation: linkFrom(body.mutual === true, (body.mutual ? "m" : "o").repeat(43)),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
  });
  await userEvent.click(page.getByRole("button", { name: "Pair device" }));
  const link = page.getByRole("textbox", { name: "Pairing link", exact: true });
  await expect.element(link).toHaveValue(linkFrom(false, "o".repeat(43)));
  const both = page.getByRole("switch", { name: "Also read that PC from here" });
  await expect.element(both).not.toBeChecked();

  await userEvent.click(both);
  await expect.element(link).toHaveValue(linkFrom(true, "m".repeat(43)));
  await expect.element(both).toBeChecked();
  expect(asked).toEqual([{}, { mutual: true }]);
});

test("Add Environment offers the way back only for a link that asks for it, and says why it failed", async () => {
  await page.viewport(1280, 900);
  const sent: unknown[] = [];
  render("/settings/connections", sharingHere, (url, init) => {
    if (!url.endsWith("/api/application/computers") || init?.method !== "POST") return undefined;
    sent.push(JSON.parse(String(init.body)));
    return Response.json({
      ...sharingHere,
      computers: [
        {
          id: "den",
          label: "Den",
          origin: "https://192.168.1.20:4389",
          fingerprint: "b".repeat(64),
          deviceId: "11111111-2222-4333-8444-555555555555",
          checkedAt: null,
          error: null,
          snapshotDigest: null,
        },
      ],
      backError: "Unlock the login keyring on Den.",
    });
  });
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  const host = page.getByRole("textbox", { name: "Host" });
  const back = page.getByRole("checkbox", { name: "Let Den read this PC too" });
  await userEvent.fill(host, linkFrom(false));
  await expect.element(page.getByRole("textbox", { name: "Pairing code" })).not.toHaveValue("");
  await expect.element(back).not.toBeInTheDocument();

  await userEvent.fill(host, linkFrom(true));
  await expect.element(back).not.toBeChecked();
  await userEvent.click(back);
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add environment" }));
  await expect.element(page.getByText("Connected, but Den cannot read this PC.")).toBeVisible();
  await expect.element(page.getByText("Unlock the login keyring on Den.")).toBeVisible();
  expect(sent).toEqual([{ invitation: linkFrom(true), back: true }]);
});

test("the way back cannot be ticked while this PC's Network access is off", async () => {
  await page.viewport(1280, 900);
  render("/settings/connections");
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.fill(page.getByRole("textbox", { name: "Host" }), linkFrom(true));
  const back = page.getByRole("checkbox", { name: "Let Den read this PC too" });
  await expect.element(back).toBeDisabled();
  await expect
    .element(back)
    .toHaveAccessibleDescription("Turn on Network access on this PC first.");
});

test("a connected PC's address is changed from its menu, and a refusal stays in the dialog", async () => {
  await page.viewport(1280, 900);
  const den = {
    id: "den",
    label: "Den",
    origin: "https://192.168.1.20:4389",
    fingerprint: "a".repeat(64),
    deviceId: "den-device",
    checkedAt: null,
    error: "This PC is offline or asleep.",
    snapshotDigest: null,
  };
  const asked: unknown[] = [];
  render("/settings/connections", { ...application, computers: [den] }, (url, init) => {
    if (!url.endsWith("/api/application/computers/address")) return undefined;
    const body = JSON.parse(String(init?.body)) as { address: string };
    asked.push([init?.method, body]);
    return body.address.includes("77")
      ? Response.json({
          ...application,
          computers: [{ ...den, origin: "https://192.168.1.77:4389", error: null }],
        })
      : Response.json(
          { error: "Den did not answer at 192.168.1.50:4389, so its address was not changed." },
          { status: 400 },
        );
  });
  await userEvent.click(page.getByRole("button", { name: "More actions for Den" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Change address…" }));
  const address = page.getByRole("textbox", { name: "Address of Den" });
  await expect.element(address).toHaveValue("https://192.168.1.20:4389");
  await expect
    .element(page.getByRole("dialog", { name: "Change address" }))
    .toHaveAccessibleDescription(/The pairing and what this PC may do there are kept\./);

  await userEvent.fill(address, "192.168.1.50:4389");
  await userEvent.click(page.getByRole("button", { name: "Change address" }));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Den did not answer at 192.168.1.50:4389, so its address was not changed.");
  await expect.element(address).toBeVisible();

  await userEvent.fill(address, "192.168.1.77:4389");
  await userEvent.click(page.getByRole("button", { name: "Change address" }));
  await expect.element(page.getByText("https://192.168.1.77:4389", { exact: false })).toBeVisible();
  await expect.element(address).not.toBeInTheDocument();
  expect(asked).toEqual([
    ["PATCH", { id: "den", address: "192.168.1.50:4389" }],
    ["PATCH", { id: "den", address: "192.168.1.77:4389" }],
  ]);
});

test("a high-contrast mode still shows which switch is on and which page and tab are chosen", async () => {
  await page.viewport(1280, 900);
  // The mode drops every background colour, which is how these states are shown otherwise.
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: "active" }],
  });
  try {
    render("/settings/scanning");
    await router.load();
    const style = (locator: { element(): Element }) => getComputedStyle(locator.element());
    const on = page.getByRole("switch", { name: "Scan selected repositories automatically" });
    const off = page.getByRole("switch", { name: "Scheduled scans" });
    await expect.element(on).toBeChecked();
    await expect.element(off).not.toBeChecked();
    expect(style(on).backgroundColor).not.toBe(style(off).backgroundColor);
    const thumb = on.element().firstElementChild!;
    expect(getComputedStyle(thumb).backgroundColor).not.toBe(style(on).backgroundColor);
    const marked = (locator: { element(): Element }) => style(locator).outlineStyle;
    expect(marked(page.getByRole("link", { name: "Scanning", exact: true }))).toBe("solid");
    expect(marked(page.getByRole("link", { name: "General", exact: true }))).toBe("none");

    await router.navigate({ to: "/" });
    await expect.element(page.getByRole("button", { name: /^Open/ })).toBeVisible();
    expect(marked(page.getByRole("button", { name: /^Open/ }))).toBe("solid");
    expect(marked(page.getByRole("button", { name: /^Resolved/ }))).toBe("none");

    await router.navigate({ to: "/settings/appearance" });
    await expect.element(page.getByRole("button", { name: "System theme" })).toBeVisible();
    const modes = ["System", "Light", "Dark"].map((name) =>
      marked(page.getByRole("button", { name: `${name} theme`, exact: true })),
    );
    expect(modes.toSorted()).toEqual(["none", "none", "solid"]);
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});
