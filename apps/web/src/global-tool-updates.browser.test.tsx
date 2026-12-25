import type { Installation } from "@versionstead/contracts/monitoring";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { GlobalToolUpdateButton, GlobalToolUpdateDetails } from "./global-tool-updates";

type Updater = ComponentProps<typeof GlobalToolUpdateButton>["updater"];
const updater = (remote: boolean): Updater =>
  ({
    snapshot: null,
    runs: [],
    batch: null,
    start: async () => undefined,
    startAll: async () => true,
    stopAll: async () => undefined,
    warnings: () => [],
    blocked: null,
    pendingItem: null,
    error: null,
    desktop: true,
    remote,
  }) as Updater;
const claude: Installation = {
  id: "claude",
  name: "Claude Code",
  version: "2.1.340",
  source: "Claude installer",
  vendor: "claude",
  scope: "user",
  channel: "stable",
  rootId: "a".repeat(32),
  availableVersion: "2.1.353",
  updateStatus: "available",
};
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
afterEach(() => root.render(null));

test("an available vendor update has Update now, and says what it runs, on this PC", async () => {
  // An earlier file can leave the pointer where the button appears. The browser may then report it as
  // entered before the tooltip listens, and hovering would only move within it and open nothing.
  await userEvent.unhover(document.body);
  root.render(<GlobalToolUpdateButton item={claude} updater={updater(false)} />);
  const button = page.getByRole("button", { name: "Update now Claude Code" });
  await expect.element(button).toBeVisible();
  await userEvent.hover(button);
  await expect
    .element(page.getByText('Runs "claude update", which installs the newest release.'))
    .toBeVisible();
});

test("a paired PC's vendor update has no Update now", async () => {
  root.render(<GlobalToolUpdateButton item={claude} updater={updater(true)} />);
  await expect.element(page.getByRole("button")).not.toBeInTheDocument();
});

test("the details of a vendor update show its command and the desktop note", async () => {
  root.render(<GlobalToolUpdateDetails item={claude} updater={updater(false)} />);
  await expect
    .element(page.getByText(/Claude Code's own updater installs the newest release/))
    .toBeVisible();
  await expect.element(page.getByText("claude update")).toBeVisible();
});

test("another copy says how to update it and has no button or command", async () => {
  const other = { ...claude, origin: "unknown" as const, updateStatus: "unknown" as const };
  root.render(
    <>
      <GlobalToolUpdateButton item={other} updater={updater(false)} />
      <GlobalToolUpdateDetails item={other} updater={updater(false)} />
    </>,
  );
  await expect
    .element(
      page.getByText(
        "This copy was not installed by the vendor's installer. Update it the way you installed it.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button")).not.toBeInTheDocument();
  await expect.element(page.getByText("claude update")).not.toBeInTheDocument();
});

test("a pnpm tool offers pnpm's command to copy, never Update now, in the desktop app", async () => {
  const tool: Installation = {
    ...claude,
    name: "tsx",
    packageId: "tsx",
    manager: "pnpm",
    vendor: undefined,
    origin: "registry",
    source: "pnpm global",
    version: "4.0.0",
    availableVersion: "4.1.0",
  };
  root.render(
    <>
      <GlobalToolUpdateButton item={tool} updater={updater(false)} />
      <GlobalToolUpdateDetails item={tool} updater={updater(false)} />
    </>,
  );
  await expect.element(page.getByRole("button", { name: "Copy command for tsx" })).toBeVisible();
  await expect.element(page.getByText("pnpm add -g tsx@4.1.0")).toBeVisible();
  await expect.element(page.getByText(/Versionstead does not run pnpm/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Update now/ })).not.toBeInTheDocument();
});

test("a system package offers the system's command to copy, never Update now, in the desktop app", async () => {
  const system: Installation = {
    ...claude,
    name: "node-gyp",
    packageId: "node-gyp",
    manager: "npm",
    vendor: undefined,
    source: "Arch package",
    scope: "machine",
    system: { package: "node-gyp", updater: "omarchy" },
    updateCheckedAt: "2026-12-22T06:45:29.000Z",
  };
  root.render(
    <>
      <GlobalToolUpdateButton item={system} updater={updater(false)} />
      <GlobalToolUpdateDetails item={system} updater={updater(false)} />
    </>,
  );
  await expect
    .element(page.getByRole("button", { name: "Copy command for node-gyp" }))
    .toBeVisible();
  await expect.element(page.getByText("omarchy update")).toBeVisible();
  await expect
    .element(page.getByText(/Installed by your system as the Arch package/))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: /Update now/ })).not.toBeInTheDocument();

  const current = { ...system, availableVersion: null, updateStatus: "current" as const };
  root.render(
    <>
      <GlobalToolUpdateButton item={current} updater={updater(false)} />
      <GlobalToolUpdateDetails item={current} updater={updater(false)} />
    </>,
  );
  await expect.element(page.getByText(/Compared with pacman's package lists as of/)).toBeVisible();
  await expect.element(page.getByRole("button")).not.toBeInTheDocument();

  root.render(
    <GlobalToolUpdateDetails
      item={{ ...current, updateStatus: "unknown" }}
      updater={updater(false)}
    />,
  );
  await expect.element(page.getByText(/Its version was not checked/)).toBeVisible();
});
