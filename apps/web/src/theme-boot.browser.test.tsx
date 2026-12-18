import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";
import "./index.css";
import { AppearanceProvider, applySavedAppearance } from "./theme";

const root = document.documentElement;
const reset = () => {
  for (const key of Object.keys(root.dataset)) delete root.dataset[key];
  root.removeAttribute("style");
};
// Everything the page shows from the root: its data attributes, inline variables, and the page background.
const applied = () => ({
  data: { ...root.dataset },
  style: root.style.cssText,
  background: getComputedStyle(document.body).backgroundColor,
});
afterEach(() => {
  localStorage.clear();
  reset();
});

const states: [string, Record<string, string>][] = [
  ["light", { "versionstead.theme": "light", "versionstead.compact": "true" }],
  ["dark", { "versionstead.theme": "dark", "versionstead.reducedMotion": "true" }],
  ["system", { "versionstead.theme": "system" }],
  [
    "unreadable",
    {
      "versionstead.theme": "purple",
      "versionstead.appearance": "{not json",
      "versionstead.compact": "maybe",
      "versionstead.theme-halves": "[",
    },
  ],
];

// Applies the saved values as the boot script does, then renders the app and expects the same page.
async function bootMatchesApp(saved: Record<string, string>) {
  for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value);
  applySavedAppearance();
  const boot = applied();
  reset();
  const app = createRoot(document.body.appendChild(document.createElement("div")));
  app.render(
    <AppearanceProvider>
      <div />
    </AppearanceProvider>,
  );
  await expect.poll(() => root.dataset.theme).toBeDefined();
  expect(boot.background).not.toBe("rgba(0, 0, 0, 0)");
  expect(boot).toEqual(applied());
  app.unmount();
  return boot;
}

test.each(states)(
  "a saved %s appearance shows before the first render as the app renders it",
  async (name, saved) => {
    // Headless Chromium reports a light color scheme, so "system" resolves to light here.
    expect(matchMedia("(prefers-color-scheme: dark)").matches).toBe(false);
    const boot = await bootMatchesApp(saved);
    if (name === "unreadable") {
      expect(boot.data.theme).toBe("system");
      expect(boot.data.density).toBe("comfortable");
    } else expect(boot.data.theme).toBe(name);
  },
);

test("a saved system appearance on a dark system boots dark, as the app renders it", async () => {
  const light = await bootMatchesApp({ "versionstead.theme": "system" });
  localStorage.clear();
  reset();
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  });
  try {
    expect(matchMedia("(prefers-color-scheme: dark)").matches).toBe(true);
    const dark = await bootMatchesApp({ "versionstead.theme": "system" });
    expect(dark.data.theme).toBe("system");
    expect(dark.background).not.toBe(light.background);
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});
