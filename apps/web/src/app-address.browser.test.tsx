import { RouterProvider } from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "./index.css";
import { router } from "./router";

// The whole app with its own router and no coordinator behind it: only what the address does is checked.
test("a window loaded at /#updates opens the update drawer, and the tray can ask again", async () => {
  const before = window.location.href;
  history.replaceState(null, "", "/#updates");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  root.render(<RouterProvider router={router} />);
  const drawer = page.getByRole("dialog", { name: "Versionstead updates" });
  await expect.element(drawer).toBeVisible();
  await page.getByRole("button", { name: "Close dialog" }).click();
  await expect.element(drawer).not.toBeInTheDocument();
  // What the tray's click does to a window already on this page.
  window.location.hash = "#updates";
  await expect.element(drawer).toBeVisible();
  root.unmount();
  host.remove();
  history.replaceState(null, "", before);
});
