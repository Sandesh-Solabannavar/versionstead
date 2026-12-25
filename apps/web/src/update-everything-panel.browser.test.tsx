import type { AppUpdateState, DesktopBridge } from "@versionstead/contracts/desktop";
import type {
  GlobalToolUpdateBatch,
  RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import { router } from "./router";

const at = new Date(Date.now() - 120_000).toISOString();
const evidence = { status: "complete", lastAttempt: at, lastSuccess: at, coverage: [], errors: [] };
const rootId = "b".repeat(32);
const tool = (name: string, id: string) => ({
  id: id.repeat(32),
  name,
  packageId: name,
  version: "1.0.0",
  availableVersion: "1.1.0",
  updateStatus: "available",
  scope: "user",
  channel: "Stable",
  manager: "npm",
  origin: "registry",
  source: "npm global",
  rootId,
});
/** A PC with one plain update, `vercel`, and one released moments ago, `recent`, which is left out. */
const monitoring = (id: string, label: string) => ({
  protocolVersion: 1,
  runtime: {
    startedAt: at,
    mode: "interactive",
    host: "session",
    platform: "linux",
    nextScanAt: null,
    packaged: true,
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
    evidence,
    updateEvidence: evidence,
    managers: [],
    installations: [tool("vercel", "1"), tool("recent", "2")],
  },
  projects: [],
  findings: ["vercel", "recent"].map((name) => ({
    id: `update-${name}`,
    kind: "update",
    subjectId: id,
    subjectLabel: label,
    name,
    packageName: name,
    installedVersion: "1.0.0",
    availableVersion: "1.1.0",
    severity: "info",
    source: "npm global",
    description: `${name} 1.1.0 is available`,
    advisoryUrl: null,
    detectedAt: at,
    lastSeenAt: at,
    publishedAt: name === "recent" ? at : "2026-01-01T00:00:00.000Z",
  })),
  history: [],
  notifications: [],
  scanProgress: { active: null, queued: [] },
});
const none = { available: false, version: null };
const computer = (id: string, label: string) => ({
  id,
  label,
  origin: "https://100.100.10.20:4389",
  fingerprint: "f",
  deviceId: id,
  checkedAt: at,
  error: null,
  snapshotDigest: "d",
});
const application = (computers: object[]) => ({
  preferences: {
    gitEnabled: true,
    automaticRepositoryScans: true,
    automaticAppUpdateChecks: false,
  },
  providers: [],
  tools: { git: none, github: none, gitlab: none, tailscale: none },
  networkAddresses: [],
  credentialStorageAvailable: true,
  sharing: { enabled: false, address: "", port: 4389, fingerprint: null, error: null, clients: [] },
  computers,
  update: {
    status: "available",
    currentVersion: "0.4.14",
    latestVersion: "0.4.15",
    releaseUrl: null,
    notes: null,
    checkedAt: at,
    error: null,
  },
});
const finished = (status: "succeeded" | "failed" = "succeeded"): GlobalToolUpdateBatch => ({
  id: "3".repeat(36),
  status: "finished",
  stopped: false,
  startedAt: at,
  finishedAt: at,
  note: null,
  items: [
    {
      installationId: "1".repeat(32),
      rootId,
      manager: "npm",
      name: "vercel",
      packageId: "vercel",
      previousVersion: "1.0.0",
      targetVersion: "1.1.0",
      status,
      message: "",
    },
  ],
});

type Peer = {
  status: RemoteUpdateStatus;
  refuse?: string | undefined;
  /** Its own download fails, after its tools have updated. */
  failDownload?: boolean;
  /** Its tools keep installing until the test sets its status. */
  slowTools?: boolean;
  posts: string[];
};
const peer = (changes: Partial<RemoteUpdateStatus> = {}): Peer => ({
  status: {
    allowed: true,
    appRunning: true,
    batch: null,
    app: { version: "0.4.14", update: { state: { status: "idle" }, refusal: null } },
    ...changes,
  },
  posts: [],
});
let peers: Record<string, Peer>;
let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  document.body.replaceChildren();
  // A run is kept for a reload of its window; the next test is another window.
  sessionStorage.clear();
  delete window.versionstead;
  vi.restoreAllMocks();
});

/** Paired PCs whose tools and app update at once when asked, unless they refuse. */
async function open(connected: Record<string, Peer>) {
  peers = connected;
  const names: Record<string, string> = { studio: "Studio-PC", work: "Work-laptop" };
  const app = application(Object.keys(peers).map((id) => computer(id, names[id]!)));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const [, id, path] = /computers\/([^/]+)\/(.+)$/.exec(url) ?? [];
    const target = id ? peers[id] : undefined;
    if (target && path === "snapshot")
      return Response.json({
        snapshotDigest: "d",
        checkedAt: at,
        error: null,
        snapshot: monitoring(id!, names[id!]!),
      });
    if (target && path?.startsWith("updates")) {
      if (init?.method !== "POST") return Response.json(target.status);
      target.posts.push(path);
      if (target.refuse) return Response.json({ error: target.refuse }, { status: 400 });
      target.status =
        path === "updates"
          ? {
              ...target.status,
              batch: target.slowTools
                ? { ...finished(), status: "running", finishedAt: null }
                : finished(),
            }
          : target.failDownload
            ? {
                ...target.status,
                app: {
                  version: "0.4.14",
                  update: { state: { status: "error", message: "No download." }, refusal: null },
                },
              }
            : { ...target.status, app: { version: "0.4.15", update: null } };
      return Response.json({ accepted: true });
    }
    if (url.endsWith("/api/monitoring")) return Response.json(monitoring("pc", "Desk-PC"));
    if (url.includes("/api/application")) return Response.json(app);
    return new Response("not found", { status: 404 });
  });
  await page.viewport(1280, 1000);
  router.update({ history: createMemoryHistory({ initialEntries: ["/"] }) });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(<RouterProvider router={router} />);
  await userEvent.click(page.getByRole("button", { name: /^Versionstead 0\.4\.15/ }));
}

/** The desktop app on this PC: its tools and its download finish at once. */
function desktop() {
  let batch: GlobalToolUpdateBatch | null = null;
  let state: AppUpdateState = { status: "idle" };
  const install = vi.fn(async () => ({ state, refusal: null }));
  window.versionstead = {
    platform: "linux",
    onNotificationSummary: () => () => {},
    setWindowTheme: async () => {},
    globalToolUpdateStatus: async () => [],
    globalToolUpdateBatch: async () => batch,
    updateAllGlobalTools: async () => (batch = finished()),
    appUpdate: async () => state,
    downloadAppUpdate: async () => (state = { status: "downloaded", version: "0.4.15" }),
    installAppUpdate: install,
  } as unknown as DesktopBridge;
  return install;
}
const button = (name: string | RegExp) => page.getByRole("button", { name });
const panel = () => page.getByRole("region", { name: "Update everything" });
const row = (name: string) => panel().getByRole("listitem").filter({ hasText: name });

test("without a paired PC there is nothing to update everywhere", async () => {
  desktop();
  await open({});
  await expect.element(button("Download update")).toBeVisible();
  await expect.element(panel()).not.toBeInTheDocument();
});

test("each PC shows what will change, what is left out, or why it is skipped", async () => {
  desktop();
  await open({ studio: peer(), work: peer({ appRunning: false }) });
  await expect.element(row("This PC")).toMatchTextContent("1 tool · Versionstead 0.4.14 → 0.4.15");
  await expect
    .element(row("Studio-PC"))
    .toMatchTextContent("1 tool · Versionstead 0.4.14 → 0.4.15");
  await expect.element(row("Studio-PC")).toMatchTextContent("1 tool left out");
  await expect.element(row("Work-laptop")).toMatchTextContent("Open Versionstead on Work-laptop");
  await userEvent.click(row("Studio-PC").getByRole("button"));
  await expect.element(row("Studio-PC")).toMatchTextContent("vercel 1.0.0 → 1.1.0");
  await expect.element(button("Update 2 PCs")).toBeEnabled();
});

test("a PC with no Versionstead update still shows the version it runs", async () => {
  desktop();
  const app = { version: "0.4.15", update: null };
  await open({ studio: peer({ app }), work: peer({ allowed: false }) });
  await expect.element(row("Studio-PC")).toMatchTextContent("Version 0.4.15");
  await expect.element(row("Work-laptop")).toMatchTextContent("Version 0.4.14");
  await expect
    .element(row("Work-laptop"))
    .toMatchTextContent(
      "Needs permission: On Work-laptop, allow updates from Desk-PC in Connections › Authorized clients",
    );
  await expect.element(panel()).not.toMatchTextContent("Skipped");
  // The upgrade line already names the running version.
  await expect.element(row("This PC")).toMatchTextContent("Versionstead 0.4.14 → 0.4.15");
  await expect.element(row("This PC")).not.toMatchTextContent("Version 0.4.14");
});

test("without the desktop app this PC is skipped", async () => {
  await open({ studio: peer() });
  await expect.element(row("This PC")).toMatchTextContent("Open the desktop app to update this PC");
  await userEvent.click(button("Update 1 PC"));
  await expect.element(row("Studio-PC")).toMatchTextContent("Updated");
  expect(peers.studio!.posts).toEqual(["updates", "updates/app"]);
});

test("once every other PC is done this PC counts down, and Later keeps it running", async () => {
  const install = desktop();
  await open({ studio: peer() });
  await userEvent.click(button("Update 2 PCs"));
  await expect.element(panel()).toMatchTextContent("Restarting in 5s");
  await expect
    .element(panel().getByRole("status"))
    .toMatchTextContent("This PC restarts in 5 seconds. Press Later to cancel.");
  await userEvent.click(button("Later"));
  await expect.element(panel()).not.toMatchTextContent("Restarting in");
  await new Promise((resolve) => setTimeout(resolve, 5500));
  expect(install).not.toHaveBeenCalled();
}, 15_000);

test("closing the drawer cancels the restart", async () => {
  const install = desktop();
  await open({ studio: peer() });
  await userEvent.click(button("Update 2 PCs"));
  await expect.element(panel()).toMatchTextContent("Restarting in");
  await userEvent.keyboard("{Escape}");
  await expect.element(panel()).not.toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 5500));
  expect(install).not.toHaveBeenCalled();
}, 15_000);

test("the countdown restarts this PC once", async () => {
  const install = desktop();
  await open({ studio: peer() });
  await userEvent.click(button("Update 2 PCs"));
  await expect.element(panel()).toMatchTextContent("Restarting in 5s");
  await vi.waitFor(() => expect(install).toHaveBeenCalled(), { timeout: 7000 });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(install).toHaveBeenCalledTimes(1);
}, 15_000);

test("a PC that failed keeps this one running, and Retry failed runs only that PC", async () => {
  const install = desktop();
  const refused = peer();
  refused.refuse = "Updates are already running on Work-laptop.";
  await open({ studio: peer(), work: refused });
  await userEvent.click(button("Update 3 PCs"));
  await expect.element(row("Work-laptop")).toMatchTextContent(refused.refuse);
  await expect.element(row("Studio-PC")).toMatchTextContent("Updated");
  await expect.element(row("This PC")).toMatchTextContent("Ready to restart");
  await expect.element(button("Retry failed")).toBeVisible();
  await expect.element(panel()).not.toMatchTextContent("Restarting in");
  expect(install).not.toHaveBeenCalled();
  const before = peers.studio!.posts.length;
  refused.refuse = undefined;
  await userEvent.click(button("Retry failed"));
  await expect.element(row("Work-laptop")).toMatchTextContent("Updated");
  expect(peers.studio!.posts).toHaveLength(before);
  // Now every PC has succeeded, so the restart is offered as after a clean run.
  await expect.element(panel()).toMatchTextContent("Restarting in");
  await userEvent.click(button("Later"));
}, 15_000);

test("Retry failed does not send tools that already updated", async () => {
  const studio = peer();
  studio.failDownload = true;
  await open({ studio });
  await userEvent.click(button("Update 1 PC"));
  await expect.element(row("Studio-PC")).toMatchTextContent("No download.");
  expect(studio.posts).toEqual(["updates", "updates/app"]);
  studio.failDownload = false;
  await userEvent.click(button("Retry failed"));
  await expect.element(row("Studio-PC")).toMatchTextContent("Updated");
  expect(studio.posts).toEqual(["updates", "updates/app", "updates/app"]);
});

test("a run goes on after the window reloads, sends nothing twice, and the sidebar says it is running", async () => {
  const studio = peer();
  studio.slowTools = true;
  await open({ studio });
  await userEvent.click(button("Update 1 PC"));
  await expect.element(row("Studio-PC")).toMatchTextContent("Updating tools");
  await userEvent.keyboard("{Escape}");
  // Behind the closed drawer, on any page.
  const sign = button("Updating 1 PC. Open to see the progress.");
  await expect.element(sign).toBeVisible();
  await expect.element(button("Updating…")).toBeVisible();
  // The window reloads: everything it held in memory is gone.
  root!.unmount();
  document.body.replaceChildren();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(<RouterProvider router={router} />);
  await expect.element(sign).toBeVisible();
  await userEvent.click(sign);
  await expect.element(row("Studio-PC")).toMatchTextContent("Updating tools");
  expect(studio.posts).toEqual(["updates"]);
  // The PC finishes its tools; the run goes on to Versionstead itself and ends.
  studio.status = { ...studio.status, batch: finished() };
  await expect.element(row("Studio-PC")).toMatchTextContent("Updated");
  expect(studio.posts).toEqual(["updates", "updates/app"]);
  await expect.element(sign).not.toBeInTheDocument();
  // Seen and closed, the run is forgotten: another reload starts from the plan.
  await userEvent.keyboard("{Escape}");
  expect(sessionStorage.getItem("versionstead.update-everything")).toBe(null);
}, 30_000);
