import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "./index.css";
import { Dialog } from "./ui";

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
afterEach(() => {
  root.render(null);
  delete document.documentElement.dataset.desktop;
});

async function drawerTop(desktop?: string) {
  if (desktop) document.documentElement.dataset.desktop = desktop;
  root.render(
    <Dialog drawer title="Versionstead updates" onClose={() => {}}>
      Notes
    </Dialog>,
  );
  const close = page.getByRole("button", { name: "Close dialog" });
  await expect.element(close).toBeVisible();
  const popup = document.querySelector<HTMLElement>('[data-slot="sheet-popup"]')!;
  return {
    top: popup.getBoundingClientRect().top,
    bottom: popup.getBoundingClientRect().bottom,
    close: (close.element() as HTMLElement).getBoundingClientRect().top,
  };
}

test("on Windows a drawer and its close button start below the window buttons", async () => {
  // Outside an app window the title bar area falls back to the 40px the desktop draws.
  const windows = await drawerTop("win32");
  expect(windows.top).toBe(40);
  expect(windows.close).toBeGreaterThanOrEqual(40);
  expect(windows.bottom).toBe(window.innerHeight);
});

test("in a browser a drawer fills the window's height", async () => {
  const browser = await drawerTop();
  expect(browser.top).toBe(0);
  expect(browser.bottom).toBe(window.innerHeight);
});
