import type { DesktopBridge } from "@versionstead/contracts/desktop";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import { router } from "./router";
const at = new Date(Date.now() - 120000).toISOString();
const ev = {
  status: "complete",
  lastAttempt: at,
  lastSuccess: at,
  coverage: ["Manifest and lockfile read"],
  errors: [],
};
const t = (
  id: string,
  name: string,
  version: string,
  availableVersion: string | null,
  extra: object,
  updateStatus?: string,
) => ({
  id,
  name,
  version,
  scope: "user",
  channel: "Stable",
  availableVersion,
  updateStatus: updateStatus ?? (availableVersion ? "available" : "current"),
  ...extra,
});
const npm = { manager: "npm", origin: "registry", source: "npm global", rootId: "r" };
const dep = (
  name: string,
  resolved: string,
  av: string | null,
  lat: string | null,
  adv: string[] = [],
) => ({
  id: name,
  name,
  packageName: name,
  requested: "^" + resolved,
  resolved,
  origin: "registry",
  role: "production",
  importer: ".",
  availableVersion: av,
  latestVersion: lat,
  versionStatus: "checked",
  advisoryStatus: "checked",
  advisoryIds: adv,
});
const proj = (id: string, dependencies: object[], status = "complete") => ({
  id,
  name: id,
  path: "/work/" + id,
  mode: "maintained",
  packageManager: "pnpm",
  manifestPath: "/work/" + id + "/package.json",
  lockfilePath: "/work/" + id + "/pnpm-lock.yaml",
  evidence: {
    ...ev,
    status,
    errors: status === "partial" ? ["2 packages have no registry coverage"] : [],
  },
  dependencies,
  createdAt: at,
});
const f = (
  kind: string,
  subjectId: string,
  name: string,
  i: string,
  a: string | null,
  severity = "info",
) => ({
  id: kind + subjectId + name,
  kind,
  subjectId,
  subjectLabel: subjectId,
  name,
  packageName: name,
  installedVersion: i,
  availableVersion: a,
  severity,
  source: "npm registry",
  description:
    kind === "advisory"
      ? name + " is affected by a known advisory"
      : name + " " + a + " is available",
  advisoryUrl: kind === "advisory" ? "https://osv.dev/vulnerability/GHSA-1" : null,
  detectedAt: at,
  lastSeenAt: at,
});
const snap = (id: string, label: string) => ({
  protocolVersion: 1,
  features: "settings-repositories-connections-v10",
  runtime: {
    startedAt: at,
    mode: "interactive",
    host: "session",
    platform: "linux",
    nextScanAt: null,
  },
  device: { id, label, platform: "linux" },
  settings: {
    paused: false,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: {
    collector: "npm-bun-global-v1",
    evidence: ev,
    updateEvidence: ev,
    managers: ["npm", "bun"].map((manager) => ({
      manager,
      status: "detected",
      version: "11.2.0",
      root: "/usr/lib",
      registry: "public",
      blockedScopes: [],
      checkedAt: at,
      error: null,
    })),
    installations: [
      t("claude", "Claude Code", "2.1.0", "2.1.4", {
        vendor: "claude",
        source: "Claude installer",
        rootId: "c",
      }),
      t("codex", "Codex", "0.98.0", null, {
        vendor: "codex",
        source: "Codex installer",
        rootId: "x",
      }),
      t("ts", "typescript", "5.9.2", null, { ...npm, packageId: "typescript" }),
      t("ver", "vercel", "48.1.0", "49.0.0", { ...npm, packageId: "vercel" }),
      t("priv", "@acme/cli", "1.4.0", null, { ...npm, packageId: "@acme/cli" }, "unknown"),
    ],
  },
  projects: [
    proj("api-server", [
      {
        ...dep("hono", "4.6.1", "4.6.9", "4.6.9", ["GHSA-1"]),
        deprecated: "Use hono 5.",
        installScript: true as const,
        license: "MIT",
      },
      dep("zod", "3.23.0", "3.25.0", "4.1.0"),
    ]),
    proj("storefront", [dep("react", "19.0.0", null, null)], "partial"),
  ],
  findings: [
    f("update", id, "Claude Code", "2.1.0", "2.1.4"),
    f("update", id, "vercel", "48.1.0", "49.0.0"),
    f("advisory", "api-server", "hono", "4.6.1", "4.6.9", "high"),
    f("update", "api-server", "zod", "3.23.0", "3.25.0"),
    {
      ...f("lifecycle", id, "Node.js 20", "20.1.0", null, "high"),
      packageName: null,
      description: "Support ended in April 2026.",
    },
  ],
  history: [],
  notifications: [],
  scanProgress: { active: null, queued: [] },
});
const no = { available: false, version: null };
const pc = (id: string, label: string, over: object) => ({
  id,
  label,
  origin: "https://100.100.10.20:4389",
  fingerprint: "f",
  deviceId: id,
  checkedAt: at,
  error: null,
  snapshotDigest: "d",
  ...over,
});
const app = {
  preferences: {
    gitEnabled: true,
    automaticRepositoryScans: true,
    automaticAppUpdateChecks: false,
  },
  providers: [],
  tools: { git: no, github: no, gitlab: no, tailscale: no },
  networkAddresses: ["192.168.1.5"],
  credentialStorageAvailable: true,
  sharing: { enabled: false, address: "", port: 4389, fingerprint: null, error: null, clients: [] },
  computers: [
    pc("work", "Work-laptop", {}),
    pc("studio", "Studio-PC", {
      error: "Studio-PC did not answer.",
      failure: {
        steps: ["Check that Studio-PC is on and awake.", "Check its firewall."],
        retryAt: new Date(Date.now() + 150_000).toISOString(),
      },
    }),
    pc("den", "Den-PC", {
      error: "Den-PC revoked this PC's access.",
      failure: { steps: ["Create a new pairing link there."], retryAt: null },
    }),
    pc("new", "New-PC", { snapshotDigest: null, checkedAt: null }),
  ],
  update: {
    status: "idle",
    currentVersion: "0.4.12",
    latestVersion: null,
    releaseUrl: null,
    notes: null,
    checkedAt: null,
    error: null,
  },
};
const refreshed: string[] = [];
/** Each request this PC sent to another PC's rules, or to its own permission route. */
const sent: { url: string; body: unknown }[] = [];
let refusal: string | null = null;
/** The version of typescript the connected PCs report; this PC's stays 5.9.2. */
let remoteTypescript = "5.9.2";
const client = { id: "c1", label: "Laptop", deviceId: "d1", createdAt: at };
const mock = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/snapshot")) {
      const evidence = snap("work", "Work-laptop");
      const installations = evidence.inventory.installations.map((item) =>
        item.name === "typescript" ? { ...item, version: remoteTypescript } : item,
      );
      return Response.json({
        snapshotDigest: "d",
        checkedAt: at,
        error: null,
        snapshot: { ...evidence, inventory: { ...evidence.inventory, installations } },
      });
    }
    if (url.endsWith("/api/monitoring")) {
      const own = snap("pc", "My PC");
      // The same IDs on both PCs: a folder is offered only where the one shown is this PC's.
      const projects = own.projects.map((item) => ({ ...item, path: `/pc${item.path}` }));
      return Response.json({ ...own, projects });
    }
    if (url.endsWith("/api/application"))
      return Response.json({ ...app, sharing: { ...app.sharing, clients: [client] } });
    if (url.endsWith("/rules") || url.endsWith("/clients/triage")) {
      sent.push({
        url: new URL(url, location.href).pathname,
        body: JSON.parse(String(init?.body)),
      });
      return refusal ? Response.json({ error: refusal }, { status: 400 }) : Response.json(app);
    }
    if (url.endsWith("/computers/scan")) {
      sent.push({
        url: new URL(url, location.href).pathname,
        body: JSON.parse(String(init?.body)),
      });
      return refusal ? Response.json({ error: refusal }, { status: 400 }) : Response.json(app);
    }
    if (url.endsWith("/computers/refresh")) {
      refreshed.push(JSON.parse(String(init?.body)).id);
      return Response.json(app);
    }
    if (url.endsWith("/updates"))
      return Response.json({ allowed: false, appRunning: true, batch: null });
    return new Response("not found", { status: 404 });
  });

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  document.body.replaceChildren();
  sent.length = 0;
  refusal = null;
  remoteTypescript = "5.9.2";
  vi.restoreAllMocks();
});
function render(path: string) {
  mock();
  const history = createMemoryHistory({ initialEntries: [path] });
  router.update({ history });
  // The router is shared: without this a test starts where the one before it navigated to.
  void router.load();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(<RouterProvider router={router} />);
  return history;
}
const row = (name: string) =>
  [...document.querySelectorAll(".tool-row")].find((item) => item.textContent?.includes(name))
    ?.textContent ?? "";

test("a connected PC lists its tools as This PC does, and its projects without this PC's actions", async () => {
  await page.viewport(1280, 1000);
  render("/computers/work");
  await expect.element(page.getByText("2 updates available", { exact: true })).toBeVisible();
  expect(row("typescript")).toContain("Up to date");
  expect(row("@acme/cli")).toContain("Unverified");
  // A runtime has no row in the tool list, so it is listed above it.
  await expect.element(page.getByText(/Node\.js 20: End of life/)).toBeVisible();

  const projects = page.getByRole("region", { name: "Projects on this PC" });
  await expect.element(projects.getByRole("heading", { name: "api-server" })).toBeVisible();
  expect(projects.getByRole("button", { name: /^Scan now/ }).elements()).toHaveLength(0);
  expect(projects.getByText("Project settings").elements()).toHaveLength(0);
  await userEvent.click(page.getByRole("button", { name: "Go to projects" }));
  await expect.element(projects).toHaveFocus();
  // What the lockfile records about the package is marked on its row and listed in its evidence.
  await expect.element(projects.getByText("Deprecated", { exact: true })).toBeVisible();
  await expect.element(projects.getByText("Install script", { exact: true })).toBeVisible();
  await userEvent.click(projects.getByRole("button", { name: "hono", exact: true }));
  await expect.element(page.getByText("Dependency evidence")).toBeVisible();
  await expect.element(page.getByText("Use hono 5.")).toBeVisible();
  await expect.element(page.getByText("Runs a script when installed")).toBeVisible();
  await expect.element(page.getByText("MIT", { exact: true })).toBeVisible();
});

test("one project of a connected PC is scanned from its menu", async () => {
  await page.viewport(1280, 1000);
  render("/computers/work");
  const project = page.getByRole("region", { name: "Projects on this PC" });
  await userEvent.click(
    project.getByRole("button", { name: "More actions for api-server" }).first(),
  );
  await userEvent.click(page.getByRole("menuitem", { name: "Scan this project now" }));
  await expect
    .poll(() => sent)
    .toEqual([
      { url: "/api/application/computers/scan", body: { id: "work", projectId: "api-server" } },
    ]);
  await expect
    .element(page.getByText("Scan of api-server requested on Work-laptop."))
    .toBeVisible();
});

test("a connected PC's project keeps its folder to itself", async () => {
  await page.viewport(1280, 1000);
  window.versionstead = {
    openProject: vi.fn(),
    setWindowTheme: async () => {},
  } as unknown as DesktopBridge;
  try {
    render("/computers/work");
    const project = page.getByRole("region", { name: "Projects on this PC" });
    await userEvent.click(
      project.getByRole("button", { name: "More actions for api-server" }).first(),
    );
    await expect.element(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: /^Open (folder|terminal)/ }).elements()).toEqual([]);
  } finally {
    delete window.versionstead;
  }
});

test("an unreachable PC's results read as earlier ones, and a search does not follow to another PC", async () => {
  await page.viewport(1280, 1000);
  const history = render("/computers/work");
  const search = page.getByRole("searchbox", { name: "Search global tools" });
  await userEvent.fill(search, "vercel");
  history.push("/computers/studio");
  await expect.element(page.getByText("2 previously recorded global tool updates")).toBeVisible();
  await expect.element(search).toHaveValue("");
  expect(row("typescript")).toContain("Previous result");
  expect(row("typescript")).not.toContain("Up to date");
  const sidebar = page.getByRole("navigation", { name: "Connected computers" });
  await expect.element(sidebar.getByText("Disconnected").first()).toBeVisible();
  await expect.element(sidebar.getByText("Connecting…")).toBeVisible();
});

test("a PC that failed says what to try and when it is tried again, on its page and in Connections", async () => {
  await page.viewport(1280, 1000);
  const history = render("/computers/studio");
  await expect.element(page.getByText("Studio-PC did not answer.", { exact: false })).toBeVisible();
  await expect.element(page.getByText("Check that Studio-PC is on and awake.")).toBeVisible();
  await expect.element(page.getByText(/Tries again in 2 minutes/)).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Retry now: Studio-PC" }));
  await expect.poll(() => refreshed).toEqual(["studio"]);

  history.push("/settings/connections");
  await expect.element(page.getByText("Check that Studio-PC is on and awake.")).toBeVisible();
  // A pairing that ended is not tried again, so no time is promised.
  await expect
    .element(page.getByText("It is not tried again until you pair again or choose Retry now."))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry now: Den-PC" })).toBeVisible();
});

test("a connected PC's open findings are snoozed and ignored from here, by asking that PC", async () => {
  await page.viewport(1280, 1000);
  render("/computers/work");
  const queue = page.getByRole("region", { name: "Needs attention on Work-laptop" });
  // Worst first: the advisory leads the updates.
  await expect
    .element(
      queue.getByRole("listitem").first().getByRole("button", { name: "Snooze or ignore hono" }),
    )
    .toBeVisible();
  await userEvent.click(queue.getByRole("button", { name: "Snooze or ignore hono" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Snooze 30 days" }));
  await expect
    .poll(() => sent)
    .toEqual([
      {
        url: "/api/application/computers/work/rules",
        body: { findingId: "advisoryapi-serverhono", mode: "snooze", days: 30 },
      },
    ]);

  await userEvent.click(queue.getByRole("button", { name: "Snooze or ignore hono" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Ignore…" }));
  const save = page.getByRole("button", { name: "Ignore on Work-laptop" });
  await expect.element(save).toBeDisabled();
  await userEvent.fill(page.getByRole("textbox", { name: /^Reason/ }), "Not reachable");
  // What that PC answers is shown in the dialog, which stays open.
  refusal = "Work-laptop has not allowed snoozing or ignoring its findings from this PC.";
  await userEvent.click(save);
  await expect.element(page.getByRole("alert").getByText(refusal)).toBeVisible();
  refusal = null;
  await userEvent.click(save);
  await expect
    .poll(() => sent.at(-1)?.body)
    .toEqual({
      findingId: "advisoryapi-serverhono",
      mode: "ignore",
      reason: "Not reachable",
    });
  await expect.poll(() => save.elements()).toEqual([]);
});

test("Connections lets a paired PC snooze and ignore this PC's findings with its own switch", async () => {
  await page.viewport(1280, 1000);
  render("/settings/connections");
  await expect.element(page.getByText("1 paired · One-time links")).toBeVisible();
  document.querySelector<HTMLDetailsElement>(".authorized-clients")!.open = true;
  const allow = page.getByRole("switch", {
    name: "Allow Laptop to snooze and ignore this PC's findings",
  });
  await expect.element(allow).not.toBeChecked();
  await userEvent.click(allow);
  await expect
    .poll(() => sent)
    .toEqual([{ url: "/api/application/clients/triage", body: { id: "c1", allowed: true } }]);
});

const places = () =>
  [...document.querySelectorAll("tbody tr")].map((item) => item.textContent ?? "");

test("Find everywhere lists a package on this PC and on each paired PC, each place with its own scan, and names what it could not search", async () => {
  await page.viewport(1280, 1000);
  const history = render("/find?q=hono");
  await expect.element(page.getByRole("heading", { name: "hono", exact: true })).toBeVisible();
  // This PC, then each paired PC whose evidence is held; the one that never sent any is named.
  await expect.poll(() => places().length).toBe(4);
  const [own, work] = places();
  for (const text of [
    "My PC",
    "api-server",
    "Direct",
    "4.6.1",
    "1 known advisory",
    "2 minutes ago",
  ])
    expect(own).toContain(text);
  expect(work).toContain("Work-laptop");
  expect(places().find((text) => text.includes("Studio-PC"))).toContain("Disconnected");
  await expect.element(page.getByText(/Not searched: New-PC/)).toBeVisible();
  const links = [...document.querySelectorAll("tbody a")].map((item) => item.getAttribute("href"));
  expect(links.slice(0, 2)).toEqual([
    "/projects?project=api-server&dependency=hono",
    "/computers/work",
  ]);
  // The same box takes an advisory's ID: every place it affects, with the fixed version it lists.
  await userEvent.fill(
    page.getByRole("searchbox", { name: "Package name or advisory ID" }),
    "ghsa-1",
  );
  await expect.element(page.getByRole("heading", { name: "GHSA-1", exact: true })).toBeVisible();
  await expect.poll(() => places().length).toBe(4);
  for (const text of ["My PC", "api-server", "hono 4.6.1", "Fixed in 4.6.9"])
    expect(places()[0]).toContain(text);
  expect(history.location.search).toBe("?q=ghsa-1");
  // Nothing found is said with what was searched, never as "not in use".
  await userEvent.fill(
    page.getByRole("searchbox", { name: "Package name or advisory ID" }),
    "left-pad",
  );
  await expect.element(page.getByText("Nothing found for “left-pad”")).toBeVisible();
  await expect.element(page.getByText(/Not searched: New-PC/)).toBeVisible();
});

test("a package's menu takes its name to Find everywhere", async () => {
  await page.viewport(1280, 1000);
  const history = render("/projects?project=api-server");
  await userEvent.click(page.getByRole("button", { name: /^Actions for hono/ }));
  await userEvent.click(page.getByRole("menuitem", { name: "Find everywhere" }));
  await expect.element(page.getByRole("heading", { name: "hono", exact: true })).toBeVisible();
  expect(history.location.href).toBe("/find?q=hono");
});

test("a connected PC's page is titled with that PC's name", async () => {
  await page.viewport(1280, 1000);
  render("/computers/work");
  await expect.element(page.getByText("2 updates available", { exact: true })).toBeVisible();
  await expect.poll(() => document.title).toBe("Work-laptop · Versionstead");
  expect(document.querySelector(".breadcrumb-current")?.textContent).toBe("Work-laptop");
});

test("Export offers each connected PC that sent evidence, and exports that PC's findings without its name", async () => {
  await page.viewport(1280, 1000);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  render("/pc");
  await userEvent.click(page.getByRole("button", { name: "Export" }));
  await userEvent.click(page.getByRole("combobox", { name: "Include" }));
  await page.getByRole("option", { name: "Work-laptop and its projects" }).click();
  await userEvent.click(page.getByRole("button", { name: "Copy export" }));
  await expect.poll(() => write.mock.calls.length).toBe(1);
  const text = String(write.mock.calls[0]![0]);
  expect(text).toContain("# Versionstead findings: A connected PC and its projects");
  expect(text).toContain("hono");
  expect(text).not.toContain("Work-laptop");
  // New-PC has sent nothing yet, so there is nothing of it to export.
  await userEvent.click(page.getByRole("combobox", { name: "Include" }));
  await expect.element(page.getByRole("option", { name: "This PC", exact: true })).toBeVisible();
  expect(page.getByRole("option", { name: /^New-PC/ }).elements()).toHaveLength(0);
});

test("Version drift with the same tools on every PC says so, and names a PC that sent nothing", async () => {
  await page.viewport(1280, 1000);
  render("/projects");
  await userEvent.click(page.getByRole("button", { name: /^Version drift/ }));
  await expect
    .element(page.getByRole("heading", { name: "No version drift in compared packages" }))
    .toBeVisible();
  // New-PC has sent no evidence, so "no drift" is not said of it.
  await expect
    .element(page.getByText(/Not compared, no successful scan yet: .*New-PC/))
    .toBeVisible();
});

test("Version drift compares a global tool on this PC with the connected PCs", async () => {
  await page.viewport(1280, 1000);
  remoteTypescript = "5.8.0";
  render("/projects");
  await userEvent.click(page.getByRole("button", { name: /^Version drift/ }));
  const table = page.getByRole("table", { name: "Version drift" });
  await expect.element(table.getByRole("columnheader", { name: "Work-laptop" })).toBeVisible();
  await expect.element(table.getByRole("columnheader", { name: "This PC" })).toBeVisible();
  // New-PC has sent no evidence, so it has no column.
  expect(table.getByRole("columnheader", { name: "New-PC" }).elements()).toHaveLength(0);

  await userEvent.click(table.getByRole("button", { name: "typescript", exact: true }));
  const copies = page.getByRole("list", { name: "typescript copies" });
  await expect.element(copies.getByText("Work-laptop", { exact: true })).toBeVisible();
  await expect.element(copies.getByText("5.8.0", { exact: true }).first()).toBeVisible();
  // The copy behind is on another PC, so no command is offered for it here.
  await expect.element(copies.getByText(/update it on that PC/).first()).toBeVisible();
  expect(copies.getByRole("button", { name: /^Copy align command/ }).elements()).toHaveLength(0);
});
