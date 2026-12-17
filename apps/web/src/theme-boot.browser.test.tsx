import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vite-plus/test";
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

test.each(states)(
  "a saved %s appearance shows before the first render as the app renders it",
  async (name, saved) => {
    // Headless Chromium reports a light color scheme, so "system" resolves to light here.
    expect(matchMedia("(prefers-color-scheme: dark)").matches).toBe(false);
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
    if (name === "unreadable") {
      expect(boot.data.theme).toBe("system");
      expect(boot.data.density).toBe("comfortable");
    } else expect(boot.data.theme).toBe(name);
  },
);
