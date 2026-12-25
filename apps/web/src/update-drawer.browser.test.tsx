import type { AppUpdate } from "@versionstead/contracts/application";
import {
  APP_UPDATE_STALLED,
  type AppUpdateState,
  type DesktopBridge,
} from "@versionstead/contracts/desktop";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "./index.css";
import { UpdateDrawer, useUpdatesRequested } from "./update-drawer";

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
  onSkip,
  ...update
}: Partial<AppUpdate> & {
  app?: AppUpdateState;
  packaged?: boolean;
  onSkip?: (version: string | null) => void;
} = {}) {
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
      {...(onSkip ? { onSkip } : {})}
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

test("Cancel stops a download, and a download that stalled says so with Try again", async () => {
  let push: (state: unknown) => void = () => {};
  let cancels = 0;
  window.versionstead = {
    appUpdate: async () => ({
      status: "downloading",
      version: "0.4.1",
      percent: 42,
      transferred: 52_000_000,
      total: 123_000_000,
    }),
    onAppUpdate: (listener: (state: unknown) => void) => {
      push = listener;
      return () => {};
    },
    cancelAppUpdate: async () => {
      cancels++;
      push({ status: "idle" });
      return { status: "idle" };
    },
  } as unknown as DesktopBridge;
  show();
  await button("Cancel download").click();
  await expect.element(button("Download update")).toBeVisible();
  expect(cancels).toBe(1);
  push({ status: "error", message: APP_UPDATE_STALLED });
  await expect.element(page.getByRole("alert")).toHaveTextContent(APP_UPDATE_STALLED);
  await expect.element(button("Try again")).toBeVisible();
});

test("a release can be skipped, and a skipped one says so and can be offered again", async () => {
  const asked: (string | null)[] = [];
  show({ app: { status: "idle" }, onSkip: (version) => asked.push(version) });
  await button("Skip this version").click();
  expect(asked).toEqual(["0.4.1"]);
  show({ app: { status: "idle" }, skipped: true, onSkip: (version) => asked.push(version) });
  await expect.element(text("You skipped 0.4.1. A newer release is offered again.")).toBeVisible();
  await expect.element(button("Skip this version")).not.toBeInTheDocument();
  // The skipped release can still be installed from here.
  await expect.element(button("Download update")).toBeVisible();
  await button("Offer it again").click();
  expect(asked).toEqual(["0.4.1", null]);
  // Nothing to skip when no release is on offer.
  show({ app: { status: "idle" }, status: "current", onSkip: () => {} });
  await expect.element(text("Versionstead is up to date")).toBeVisible();
  await expect.element(button("Skip this version")).not.toBeInTheDocument();
});

test("the #updates address opens the drawer, at load and when the tray asks later", async () => {
  function Opened() {
    const [open, setOpen] = useState(false);
    useUpdatesRequested(() => setOpen(true));
    return <p>{open ? "drawer open" : "drawer closed"}</p>;
  }
  root.render(<Opened key={shown++} />);
  await expect.element(text("drawer closed")).toBeVisible();
  window.location.hash = "#updates";
  await expect.element(text("drawer open")).toBeVisible();
  // The request is taken off the address, so the tray can ask again after the drawer was closed.
  expect(window.location.hash).toBe("");
  // A window loaded at that address opens it too.
  window.location.hash = "#updates";
  root.render(<Opened key={shown++} />);
  await expect.element(text("drawer open")).toBeVisible();
  await expect.poll(() => window.location.hash).toBe("");
});

test("a failed release check says so, and Check for updates stays in view", async () => {
  show({ status: "failed", latestVersion: null, notes: null, error: "Check the network." });
  await expect.element(page.getByRole("alert")).toHaveTextContent("Check the network.");
  await expect.element(button("Check for updates")).toBeInViewport();
});
