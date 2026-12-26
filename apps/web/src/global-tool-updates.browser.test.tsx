import type { Installation } from "@versionstead/contracts/monitoring";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  GlobalToolUpdateButton,
  GlobalToolUpdateDetails,
  GlobalToolUpdateHistory,
  UpdateOutputButton,
} from "./global-tool-updates";

type Updater = ComponentProps<typeof GlobalToolUpdateButton>["updater"];
const updater = (remote: boolean): Updater =>
  ({
    snapshot: null,
    runs: [],
    batch: null,
    history: [],
    output: null,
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

test("a tool's details list the updates made here, and the newest one can be reversed after a question", async () => {
  const tsx: Installation = {
    id: "tsx",
    name: "tsx",
    version: "2.0.0",
    source: "npm global",
    scope: "user",
    channel: "stable",
    manager: "npm",
    packageId: "tsx",
    origin: "registry",
    rootId: "a".repeat(32),
    availableVersion: null,
    updateStatus: "current",
  };
  const made = {
    at: "2026-12-20T10:00:00.000Z",
    rootId: tsx.rootId!,
    manager: "npm" as const,
    name: "tsx",
    packageId: "tsx",
    from: "1.0.0",
    to: "2.0.0",
    ok: true,
  };
  const started: unknown[] = [];
  const withHistory = {
    ...updater(false),
    history: [
      { ...made, at: "2026-12-01T10:00:00.000Z", from: "0.9.0", to: "1.0.0", ok: false },
      made,
    ],
    start: async (...call: unknown[]) => void started.push(call),
  } as Updater;
  root.render(<GlobalToolUpdateHistory item={tsx} updater={withHistory} />);
  const section = page.getByRole("region", { name: "Updates made here" });
  await expect.element(section).toBeVisible();
  expect(section.element().textContent).toContain("1.0.0 → 2.0.0");
  expect(section.element().textContent).toContain("0.9.0 → 1.0.0 (failed)");
  await page.getByRole("button", { name: "Install 1.0.0 back" }).click();
  await expect
    .poll(() => page.getByRole("dialog").element().textContent)
    .toContain("can have advisories");
  expect(started).toEqual([]);
  await page.getByRole("button", { name: "Install 1.0.0", exact: true }).click();
  expect(started).toEqual([[tsx, "1.0.0"]]);

  // A paired PC's tool, and a tool that moved on since, have the record and no way back.
  root.render(
    <GlobalToolUpdateHistory item={{ ...tsx, version: "2.1.0" }} updater={withHistory} />,
  );
  await expect.element(section).toBeVisible();
  await expect.element(page.getByRole("button")).not.toBeInTheDocument();
  // No record, no section.
  root.render(<GlobalToolUpdateHistory item={tsx} updater={updater(false)} />);
  await expect.element(section).not.toBeInTheDocument();
});

test("a failed update offers the installer's output while the desktop app holds it, and says when it does not", async () => {
  let held: string | null = "npm error code E404\nnpm error 404 Not Found";
  const asked: string[] = [];
  const withOutput = {
    ...updater(false),
    output: async (id: string) => {
      asked.push(id);
      return held;
    },
  } as Updater;
  root.render(<UpdateOutputButton installationId="tsx" name="tsx" updater={withOutput} />);
  const show = page.getByRole("button", { name: "Show output of the failed update of tsx" });
  await show.click();
  await expect
    .element(page.getByLabelText("Installer output"))
    .toHaveTextContent("npm error code E404 npm error 404 Not Found");
  expect(asked).toEqual(["tsx"]);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  held = null;
  await show.click();
  await expect
    .poll(() => page.getByRole("dialog").element().textContent)
    .toContain("No output is held");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  // A browser, and a paired PC's page, have no output to offer.
  root.render(<UpdateOutputButton installationId="tsx" name="tsx" updater={updater(true)} />);
  await expect.element(show).not.toBeInTheDocument();
});
