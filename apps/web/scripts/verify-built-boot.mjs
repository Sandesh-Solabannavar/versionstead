/**
 * Production bundle boot verification: serves the compiled `apps/web/dist` through the real
 * compiled `@versionstead/server` against a temporary SQLite coordinator (requires a prior
 * `pnpm build`), opens it in headless Chromium, verifies pre-paint theme boot, browser session
 * auth, live SSE push, and `/welcome`, and asserts zero page or post-auth console errors.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { ApplicationService } from "../../server/dist/application.js";
import { MonitoringCoordinator } from "../../server/dist/monitoring.js";
import { startServer } from "../../server/dist/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const webDist = resolve(here, "../dist");
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;

let dataDir;
let coordinator;
let server;
let browser;
try {
  dataDir = await mkdtemp(join(tmpdir(), "vs-built-boot-"));
  coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  coordinator.changeSettings({ paused: true });
  const application = await ApplicationService.create(coordinator);
  const token = randomBytes(32).toString("base64url");
  server = await startServer({
    port: 0,
    webRoot: webDist,
    monitoring: coordinator,
    application,
    authToken: token,
  });

  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext();
  // Seed saved dark + orchid appearance before navigation so theme-boot.js must apply it pre-paint.
  await context.addInitScript(() => {
    window.localStorage.setItem("versionstead.theme", "dark");
    window.localStorage.setItem(
      "versionstead.theme-halves",
      JSON.stringify({ dark: "orchid", light: "default" }),
    );
  });

  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  let authenticated = false;
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // Before browser session auth, the initial probe returns an expected 401 to show the access-code form.
    if (!authenticated && text.includes("401 (Unauthorized)")) return;
    consoleErrors.push(text);
  });

  // Load the real built SPA and verify theme-boot.js applied dark/orchid before hydration.
  await page.goto(server.origin, { waitUntil: "domcontentloaded" });
  const bootAttrs = await page.evaluate(() => ({
    resolved: document.documentElement.dataset.resolvedTheme,
    background: document.documentElement.style.getPropertyValue("--background"),
  }));
  assert.equal(bootAttrs.resolved, "dark", "theme-boot.js must set data-resolved-theme=dark");
  assert.equal(
    bootAttrs.background,
    "oklch(0.22813 0.020366 307.469)",
    "theme-boot.js must set the orchid dark --background before paint",
  );

  // Track the authenticated SSE connection before submitting the access code.
  const sseConnected = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/events" && response.status() === 200,
    { timeout: 10_000 },
  );

  // Authenticate via the browser access-code form (verifying real POST /api/session cookie flow).
  const codeInput = page.getByPlaceholder("Local access code");
  await codeInput.waitFor({ timeout: 10_000 });
  await codeInput.fill(token);
  await page.getByRole("button", { name: "Connect" }).click();

  // Verify main workspace renders paused coordinator status and the SSE stream connects.
  await page.getByRole("heading", { name: "Needs attention" }).waitFor({ timeout: 10_000 });
  authenticated = true;
  await page.getByText("Coordinator running · scans paused").waitFor({ timeout: 10_000 });
  await sseConnected;
  // Let the initial `ready` SSE event and catch-up settle before mutating coordinator settings.
  await page.waitForTimeout(150);

  // Verify live SSE push updates the rendered status well under the 5 s / 30 s polling intervals.
  const startedPush = Date.now();
  coordinator.changeSettings({ paused: false });
  await page.getByText("Session coordinator running").waitFor({ timeout: 2_000 });
  assert.ok(Date.now() - startedPush < 2_000, "SSE push should update the UI promptly");

  // Verify the lazy /welcome checklist route loads cleanly with its own document title.
  await page.goto(`${server.origin}/welcome`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Welcome to Versionstead" }).waitFor({ timeout: 10_000 });
  await page.getByText("1. Verify local coordinator").waitFor({ timeout: 5_000 });
  assert.equal(await page.title(), "Welcome · Versionstead");

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
  console.log("Built web boot verification passed.");
} finally {
  await browser?.close();
  await server?.close();
  await coordinator?.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}
