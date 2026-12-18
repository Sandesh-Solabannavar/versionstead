import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";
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

// Compact contextual sizes (theme cards, source control, the title bar) must still give a finger 40 px.
test("on a touch screen every button is at least 40 px, compact ones included", async () => {
  await import("../../index.css");
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  try {
    expect(matchMedia("(pointer: coarse)").matches).toBe(true);
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <>
        <Button>Plain</Button>
        <Button size="icon" aria-label="Icon" />
        <div className="theme-card-actions">
          <Button variant="ghost" aria-label="Duplicate" />
        </div>
        <div className="source-control-controls">
          <Button variant="ghost" aria-label="Expand" />
        </div>
        <div className="app-titlebar">
          <Button variant="ghost">Title bar</Button>
        </div>
        <Button variant="ghost" className="appearance-reset" aria-label="Reset" />
      </>,
    );
    await expect.element(page.getByRole("button", { name: "Reset" })).toBeVisible();
    for (const button of document.querySelectorAll<HTMLElement>('[data-slot="button"]')) {
      const { width, height } = button.getBoundingClientRect();
      expect([button.textContent || button.ariaLabel, width >= 40 && height >= 40]).toEqual([
        button.textContent || button.ariaLabel,
        true,
      ]);
    }
  } finally {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});
