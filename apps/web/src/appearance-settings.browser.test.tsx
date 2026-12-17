import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "./index.css";
import { AppearanceSettings } from "./appearance-settings";
import { TooltipProvider } from "./components/ui/tooltip";
import { AppearanceProvider } from "./theme";

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
afterEach(() => root.render(null));

test("an icon button shows its tooltip on keyboard focus", async () => {
  root.render(
    <AppearanceProvider>
      <TooltipProvider delay={0}>
        <AppearanceSettings />
      </TooltipProvider>
    </AppearanceProvider>,
  );
  const duplicate = page.getByRole("button", { name: /^Duplicate / }).first();
  await expect.element(duplicate).toBeVisible();
  (duplicate.element() as HTMLElement).focus();
  // A native title never shows on focus; the hint must reach keyboard users.
  await expect.element(page.getByText("Duplicate theme")).toBeVisible();
});
