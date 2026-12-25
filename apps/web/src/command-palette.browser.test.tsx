import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { CommandPalette } from "./command-palette";

const spies = vi.hoisted(() => ({
  snapshot: null as MonitoringSnapshot | null,
  mutate: vi.fn(async () => undefined),
  navigate: vi.fn(async () => undefined),
}));
vi.mock("./monitoring", () => ({
  useMonitoring: () => ({
    snapshot: spies.snapshot,
    connection: "connected",
    mutate: spies.mutate,
  }),
  useMonitoringProgress: () => null,
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: () => spies.navigate,
}));

const evidence = {
  status: "complete" as const,
  lastAttempt: null,
  lastSuccess: null,
  coverage: [],
  errors: [],
};
const active = {
  targetId: "app",
  targetLabel: "App",
  kind: "project" as const,
  scanId: "scan-1",
  stage: "versions" as const,
  completed: 1,
  total: 4,
  startedAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-10-08T00:00:01Z",
};
const snapshot: MonitoringSnapshot = {
  protocolVersion: 1,
  runtime: {
    startedAt: "2026-10-08T00:00:00Z",
    mode: "interactive",
    host: "session",
    platform: "linux",
    nextScanAt: null,
  },
  device: { id: "pc", label: "My PC", platform: "linux" },
  settings: {
    paused: false,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: { collector: "npm-bun-global-v1", evidence, installations: [] },
  projects: [
    {
      id: "app",
      name: "App",
      path: "/work/app",
      mode: "maintained",
      packageManager: "pnpm",
      manifestPath: null,
      lockfilePath: null,
      evidence,
      dependencies: [],
      createdAt: "2026-10-01T00:00:00Z",
    },
  ],
  findings: [],
  history: [],
  notifications: [],
  scanProgress: { active, queued: [] },
};

let root: Root;
const close = vi.fn();
const open = vi.fn();
const render = () => root.render(<CommandPalette close={close} open={open} />);
const input = () => page.getByRole("combobox").element() as HTMLInputElement;
const ranNothing = () => {
  expect(close).not.toHaveBeenCalled();
  expect(spies.mutate).not.toHaveBeenCalled();
  expect(spies.navigate).not.toHaveBeenCalled();
};

beforeEach(() => {
  spies.snapshot = snapshot;
  vi.clearAllMocks();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  render();
});
afterEach(() => root.unmount());

test("Shift+Home selects the typed text and runs no command", async () => {
  await userEvent.type(page.getByRole("combobox"), "scan");
  await userEvent.keyboard("{Shift>}{Home}{/Shift}");
  expect([input().selectionStart, input().selectionEnd]).toEqual([0, 4]);
  ranNothing();
});

test("Enter that ends an IME composition runs no command", async () => {
  await userEvent.type(page.getByRole("combobox"), "scan");
  // A live option is highlighted, so a plain Enter here would run it.
  await expect.element(page.getByRole("option").first()).toBeVisible();
  expect(input().getAttribute("aria-activedescendant")).toBeTruthy();
  const field = input();
  field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  field.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  ranNothing();
});

test("a highlighted command a refresh removes is never run, and the highlight names a live option", async () => {
  await userEvent.click(page.getByRole("combobox"));
  const options = () => [...document.querySelectorAll('[role="option"]')];
  const cancel = options().findIndex((option) => option.textContent?.startsWith("Cancel scan"));
  expect(cancel).toBeGreaterThan(0);
  for (let i = 0; i < cancel; i++) await userEvent.keyboard("{ArrowDown}");
  expect(
    document.getElementById(input().getAttribute("aria-activedescendant")!)?.textContent,
  ).toMatch(/^Cancel scan/);
  // The scan starts writing its results, so it can no longer be cancelled.
  spies.snapshot = {
    ...snapshot,
    scanProgress: { active: { ...active, writing: true }, queued: [] },
  };
  render();
  await expect
    .poll(() => options().some((o) => o.textContent?.startsWith("Cancel scan")))
    .toBe(false);
  const highlighted = input().getAttribute("aria-activedescendant");
  expect(highlighted).toBeTruthy();
  expect(options().map((o) => o.id)).toContain(highlighted);
  await userEvent.keyboard("{Enter}");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(spies.mutate.mock.calls.flat()).not.toContain("/api/scans/cancel");
});

test("options are one line each under group headings, and a click runs the one shown", async () => {
  const pages = page.getByRole("group", { name: "Pages" });
  await expect.element(pages).toBeVisible();
  await expect.element(page.getByRole("group", { name: "Actions" })).toBeVisible();
  const options = page.getByRole("option").elements();
  // A heading is not an option, and every option is as tall as one line.
  expect(options.some((option) => option.textContent?.startsWith("Pages"))).toBe(false);
  expect(Math.max(...options.map((option) => option.getBoundingClientRect().height))).toBeLessThan(
    40,
  );
  await page.getByRole("option", { name: /^Projects/ }).click();
  await expect.poll(() => spies.navigate).toHaveBeenCalledWith({ to: "/projects", hash: "" });
});

test("a Needs attention tab opens with its filter, and Check for updates asks through the address", async () => {
  await userEvent.fill(page.getByRole("combobox"), "snoozed");
  await page.getByRole("option", { name: /^Needs attention: Snoozed & ignored/ }).click();
  await expect
    .poll(() => spies.navigate)
    .toHaveBeenCalledWith({ to: "/", search: { filter: "suppressed" } });

  render();
  await userEvent.fill(page.getByRole("combobox"), "check for updates");
  await page.getByRole("option", { name: /^Check for updates/ }).click();
  await expect.poll(() => window.location.hash).toBe("#updates");
  history.replaceState(history.state, "", window.location.pathname + window.location.search);
});

test("a connected PC is found by its name and opens its page", async () => {
  root.render(
    <CommandPalette
      close={() => {}}
      open={() => {}}
      computers={[{ id: "work", label: "Work-laptop" }]}
    />,
  );
  await userEvent.fill(page.getByRole("combobox"), "laptop");
  await page.getByRole("option", { name: /^Work-laptop/ }).click();
  await expect
    .poll(() => spies.navigate)
    .toHaveBeenCalledWith({ to: "/computers/$computerId", params: { computerId: "work" } });
});
