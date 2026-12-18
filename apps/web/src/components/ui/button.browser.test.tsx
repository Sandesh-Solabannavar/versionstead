import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { Button } from "./button";

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => root?.unmount());

test("a Button renders a native button of type button", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(<Button>Save</Button>);
  await expect
    .element(page.getByRole("button", { name: "Save" }))
    .toHaveAttribute("type", "button");
});

// Element defaults in index.css (button color, every border's color) must not override a variant.
test("a variant's own colors win over the stylesheet's element defaults", async () => {
  await import("../../index.css");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(
    <>
      <Button>Primary</Button>
      <Button variant="ghost">Quiet</Button>
    </>,
  );
  await expect.element(page.getByRole("button", { name: "Quiet" })).toBeVisible();
  const primary = page.getByRole("button", { name: "Primary" }).element();
  const quiet = page.getByRole("button", { name: "Quiet" }).element();
  const accentText = getComputedStyle(document.documentElement).getPropertyValue("--accent-text");
  const probe = document.body.appendChild(document.createElement("span"));
  probe.style.color = accentText;
  expect(getComputedStyle(primary).color).toBe(getComputedStyle(probe).color);
  expect(getComputedStyle(quiet).borderTopColor).toBe("rgba(0, 0, 0, 0)");
  probe.remove();
});
