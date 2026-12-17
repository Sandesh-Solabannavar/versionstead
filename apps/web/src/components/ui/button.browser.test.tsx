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
