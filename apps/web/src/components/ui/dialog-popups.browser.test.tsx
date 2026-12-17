import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import { Button, Dialog } from "../../ui";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./menu";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "./tooltip";

let root: Root | undefined;
afterEach(() => root?.unmount());

const inViewport = (rect: DOMRect) =>
  rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth;

// A short centered dialog with its controls on the bottom row: a menu that opens upward used to
// lose its first items at the dialog's edge, because a modal dialog clipped what was portaled in.
test("a menu and a tooltip opened in a centered dialog are drawn whole, above everything", async () => {
  await page.viewport(900, 600);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(
    // No open delay: the test checks placement, not timing.
    <TooltipProvider delay={0}>
      <Dialog title="Installation evidence" onClose={() => {}}>
        <div style={{ display: "flex", justifyContent: "space-between" }}>
          <Tooltip>
            <TooltipTrigger render={<Button variant="outline">Update now</Button>} />
            <TooltipPopup>Scan this PC before updating; results are unverified.</TooltipPopup>
          </Tooltip>
          <Menu>
            <MenuTrigger render={<Button>Actions</Button>} />
            <MenuPopup>
              {["Build", "Test", "Lint", "Deploy preview", "Clean"].map((label) => (
                <MenuItem key={label}>{label}</MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        </div>
      </Dialog>
    </TooltipProvider>,
  );
  await userEvent.hover(page.getByRole("button", { name: "Update now" }));
  const tip = page.getByText("Scan this PC before updating; results are unverified.");
  await expect.element(tip).toBeVisible();
  const popup = tip.element().closest("[data-slot='tooltip-popup']") ?? tip.element();
  // The tooltip ignores the pointer, so elementFromPoint cannot see it; its box must fit the window.
  expect(inViewport(popup.getBoundingClientRect())).toBe(true);
  await userEvent.click(page.getByRole("button", { name: "Actions" }));
  await expect.element(page.getByRole("menuitem", { name: "Clean" })).toBeVisible();
  for (const item of document.querySelectorAll('[role="menuitem"]')) {
    const rect = item.getBoundingClientRect();
    expect(inViewport(rect), `${item.textContent} lies inside the window`).toBe(true);
    const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    expect(item.contains(top), `${item.textContent} is not covered or clipped`).toBe(true);
  }
});
