import type { ApplicationSnapshot } from "@versionstead/contracts/application";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "./index.css";
import { router } from "./router";

const container = document.body.appendChild(document.createElement("div"));
const root = createRoot(container);
afterEach(() => {
  root.unmount();
  container.remove();
  vi.restoreAllMocks();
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

// The app's own router: the page renders from its route, which changes later than the address.
test("Project settings opens from another settings page", async () => {
  await page.viewport(1280, 900);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    return url.endsWith("/api/monitoring")
      ? Response.json(monitoring)
      : url.endsWith("/api/application")
        ? Response.json(application)
        : new Response("not found", { status: 404 });
  });
  router.update({ history: createMemoryHistory({ initialEntries: ["/settings/general"] }) });
  root.render(<RouterProvider router={router} />);
  await expect.element(page.getByText("Scheduled scans", { exact: true })).toBeVisible();

  await userEvent.click(page.getByRole("link", { name: "Project", exact: true }));
  await expect.element(page.getByRole("textbox", { name: "Project name" })).toHaveValue("shop");
  await expect.element(page.getByText("Something went wrong")).not.toBeInTheDocument();
});
