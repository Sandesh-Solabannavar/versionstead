import type { AppUpdate } from "@versionstead/contracts/application";
import type { AppUpdateState, DesktopBridge } from "@versionstead/contracts/desktop";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "./index.css";
import { UpdateDrawer } from "./update-drawer";

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
afterEach(() => {
  root.render(null);
  delete window.versionstead;
});

const notes = `## Installing on Windows

Windows SmartScreen shows a warning: choose **More info → Run anyway**.

## What's Changed
* feat: find and update vendor-installed AI coding CLIs by @someone in https://github.com/Sandesh-Solabannavar/versionstead/pull/32
* chore(release): 0.4.1 by @someone in https://github.com/Sandesh-Solabannavar/versionstead/pull/33`;

// A new key each time, so no drawer inherits the updater state of the one before.
let shown = 0;
function show({
  app,
  packaged = true,
  ...update
}: Partial<AppUpdate> & { app?: AppUpdateState; packaged?: boolean } = {}) {
  if (app) window.versionstead = { appUpdate: async () => app } as unknown as DesktopBridge;
  root.render(
    <UpdateDrawer
      key={shown++}
      update={{
        status: "available",
        currentVersion: "0.4.0",
        latestVersion: "0.4.1",
        releaseUrl: "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.4.1",
        notes,
        checkedAt: new Date().toISOString(),
        error: null,
        ...update,
      }}
      packaged={packaged}
      platform="win32"
      checkDisabled={false}
      onCheck={() => {}}
      onClose={() => {}}
    />,
  );
}
const button = (name: string) => page.getByRole("button", { name });
const text = (value: string | RegExp) => page.getByText(value, { exact: true });

test("an update the app can install offers the download and leads with what changed", async () => {
  show({ app: { status: "idle" } });
  await expect.element(button("Download update")).toBeVisible();
  await expect.element(text("Find and update vendor-installed AI coding CLIs")).toBeVisible();
  // The clock the drawer reads can be behind the check that just finished.
  await expect.element(text("just now")).toBeVisible();
  await expect.element(text(/SmartScreen/)).not.toBeInTheDocument();
  await expect.element(text("Open release page")).not.toBeInTheDocument();
});

test("without the updater the drawer links the installer and keeps its SmartScreen note", async () => {
  show();
  await expect.element(page.getByRole("link", { name: "Open release page" })).toBeVisible();
  await expect.element(text(/SmartScreen/)).toBeVisible();
  await expect.element(button("Download update")).not.toBeInTheDocument();
});

test("a download shows its progress, then Restart to install", async () => {
  show({
    app: {
      status: "downloading",
      version: "0.4.1",
      percent: 42,
      transferred: 52_000_000,
      total: 123_000_000,
    },
  });
  await expect
    .element(page.getByRole("progressbar", { name: "Downloading 0.4.1" }))
    .toHaveAttribute("aria-valuetext", "52 of 123 MB");
  show({ app: { status: "downloaded", version: "0.4.1" } });
  await expect.element(button("Restart to install")).toBeVisible();
});

test("a failed release check says so, and Check for updates stays in view", async () => {
  show({ status: "failed", latestVersion: null, notes: null, error: "Check the network." });
  await expect.element(page.getByRole("alert")).toHaveTextContent("Check the network.");
  await expect.element(button("Check for updates")).toBeInViewport();
});
