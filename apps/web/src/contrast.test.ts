import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appearanceVariables, defaultAppearance } from "./appearance.ts";
import { builtInThemes } from "./theme-palettes.ts";

// Evaluates the stylesheet's colors the way a browser does: the palette's inline variables sit on
// top of the :root defaults. Only the few color forms the stylesheet uses are understood, and
// anything else fails loudly, so a new form has to be taught here rather than skipped.
const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const css = read("./index.css").replace(/\/\*[\s\S]*?\*\//g, "");
const projectCss = read("./project-settings.css").replace(/\/\*[\s\S]*?\*\//g, "");
type Rgb = [number, number, number];
type Mode = "light" | "dark";
const modes: Mode[] = ["light", "dark"];

const must = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) throw new Error(`Missing ${what}`);
  return value;
};
const hex = (value: string): Rgb => {
  const digits = must(/^#([\da-f]{6})$/i.exec(value), `hex color ${value}`)[1]!;
  return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16)) as Rgb;
};
// CSS Color 4 oklch(L C H) -> gamma-encoded sRGB [0..255].
const oklch = (l: number, c: number, h: number): Rgb => {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);
  const lc = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mc = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const sc = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [
    +4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc,
    -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc,
    -0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc,
  ];
  const encode = (v: number) => {
    const clamped = Math.min(1, Math.max(0, v));
    return (clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055) * 255;
  };
  return lin.map(encode) as Rgb;
};
// color-mix(in srgb): component-wise in gamma-encoded sRGB.
const mix = (a: Rgb, share: number, b: Rgb) =>
  a.map((v, i) => v * share + b[i]! * (1 - share)) as Rgb;
const toHex = (rgb: Rgb) =>
  `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const channel = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: Rgb) =>
  0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
const ratio = (a: Rgb, b: Rgb) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
};
// A comma outside any parentheses splits a function's arguments.
const args = (text: string) => {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else current += char;
  }
  return [...parts, current.trim()];
};

const rootBlock = must(/:root \{([\s\S]*?)\n\}/.exec(css), ":root block")[1]!;
const declared: Record<string, string> = {};
for (const [, name, value] of rootBlock.matchAll(/(--[\w-]+):\s*([^;]+);/g))
  declared[name!] = value!.trim();

function colors(mode: Mode, local: Record<string, string> = {}, theme = builtInThemes[0]!) {
  const palette = appearanceVariables(theme[mode], defaultAppearance, mode);
  const evaluate = (value: string): Rgb => {
    value = value.trim();
    if (value.startsWith("#")) return hex(value);
    const oklchMatch = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value);
    if (oklchMatch)
      return oklch(Number(oklchMatch[1]), Number(oklchMatch[2]), Number(oklchMatch[3]));
    const lightDark = /^light-dark\(([\s\S]*)\)$/.exec(value);
    if (lightDark) {
      const [light, dark] = args(lightDark[1]!);
      return evaluate(mode === "light" ? must(light, "light value") : must(dark, "dark value"));
    }
    const variable = /^var\((--[\w-]+)\)$/.exec(value);
    if (variable) {
      const name = variable[1]!;
      return evaluate(must(local[name] ?? palette[name] ?? declared[name], `variable ${name}`));
    }
    const colorMix = /^color-mix\(in srgb,\s*([\s\S]*)\)$/.exec(value);
    if (colorMix) {
      const [first, second] = args(colorMix[1]!);
      const part = must(/^([\s\S]+?)\s+([\d.]+)%$/.exec(must(first, "mix color")), "mix share");
      const share = Number(part[2]) / 100;
      const a = evaluate(part[1]!);
      const b = evaluate(must(second, "mix base"));
      return mix(a, share, b);
    }
    throw new Error(`Unsupported color: ${value}`);
  };
  return evaluate;
}
const declarations = (source: string, selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A rule starts the file or follows the previous rule's closing brace, not a line of a selector list.
  const rule = new RegExp(`(?:^|\\})\\s*${escaped} \\{([^}]*)\\}`);
  const body = must(rule.exec(source), `rule ${selector}`)[1]!;
  return Object.fromEntries(
    [...body.matchAll(/([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]),
  );
};
const surfaces = ["--background", "--surface", "--surface-raised", "--sidebar", "--overlay"];
// Tailwind's color tokens (`bg-success`, `text-info-foreground`) are the @theme block's --color-*.
const themeBlock = must(/@theme inline \{([\s\S]*?)\n\}/.exec(css), "@theme block")[1]!;
const tokens: Record<string, string> = {};
for (const [, name, value] of themeBlock.matchAll(/--color-([\w-]+):\s*([^;]+);/g))
  tokens[name!] = value!.trim();
const token = (name: string) => must(tokens[name], `--color-${name}`);
// A variant's classes, read from the component so the test follows what it renders.
const variant = (file: string, name: string) =>
  must(
    new RegExp(`\\n\\s*${name}:\\s*\\n?\\s*"([^"]+)"`).exec(read(file)),
    `${name} variant in ${file}`,
  )[1]!;
// A tone badge: its tone's text on its background, which is opaque (`bg-x`) or the tone at N% over
// the surface beneath (`bg-x/N`, with `dark:bg-x/M` in dark mode).
const badge = (tone: string, mode: Mode, surface: string, theme = builtInThemes[0]!) => {
  const classes = variant("./components/ui/badge.tsx", tone);
  const [, color, light] = must(
    /(?:^| )bg-([\w-]+?)(?:\/(\d+))?(?= |$)/.exec(classes),
    `${tone} bg`,
  );
  const dark = /dark:bg-[\w-]+\/(\d+)/.exec(classes)?.[1] ?? light;
  const text = must(/(?:^| )text-([\w-]+)/.exec(classes), `${tone} text`)[1]!;
  const evaluate = colors(mode, {}, theme);
  const share = Number((mode === "light" ? light : dark) ?? 100) / 100;
  return {
    text: evaluate(token(text)),
    background: mix(evaluate(token(color!)), share, evaluate(`var(${surface})`)),
  };
};
// Dialogs and drawers are glass: the overlay color at --glass-opacity over a page the scrim has
// darkened. The scrim is black at the alpha of a four-digit hex such as #0006.
const scrimDigit = must(
  /\[data-slot="sheet-backdrop"\] \{[^}]*?background:\s*#000([\da-f]);/.exec(css),
  "scrim",
)[1]!;
const scrimAlpha = parseInt(scrimDigit + scrimDigit, 16) / 255;
const glassOpacity = parseFloat(must(declared["--glass-opacity"], "--glass-opacity")) / 100;
const glassSurface = (mode: Mode, theme = builtInThemes[0]!) => {
  const evaluate = colors(mode, {}, theme);
  const dimmed = mix(hex("#000000"), scrimAlpha, evaluate("var(--background)"));
  return mix(evaluate("var(--overlay)"), glassOpacity, dimmed);
};

test("Tailwind dark: and light: variants track data-resolved-theme instead of OS media queries", () => {
  assert.match(
    css,
    /@custom-variant\s+dark\s+\(&:where\(\[data-resolved-theme="dark"\],\s*\[data-resolved-theme="dark"\]\s*\*\)\);/,
  );
  assert.match(
    css,
    /@custom-variant\s+light\s+\(&:where\(\[data-resolved-theme="light"\],\s*\[data-resolved-theme="light"\]\s*\*\)\);/,
  );
});

test("the CSS defaults are the default palette, so a first paint matches what React then applies", () => {
  for (const mode of modes) {
    const palette = appearanceVariables(builtInThemes[0]![mode], defaultAppearance, mode);
    const evaluate = colors(mode);
    for (const [name, value] of Object.entries(palette)) {
      if (!value.startsWith("#")) continue;
      assert.equal(
        toHex(evaluate(must(declared[name], `CSS default for ${name}`))),
        value.toLowerCase(),
        `${name} (${mode})`,
      );
    }
  }
});

test("control boundaries and the switch's off state are visible against every surface", () => {
  for (const mode of modes) {
    const evaluate = colors(mode);
    const boundaries = [
      declarations(css, "input")["border"]!.replace("1px solid ", ""),
      declarations(css, '[data-slot="select-trigger"]')["border-color"]!,
      declarations(css, ".settings-switch")["background"]!,
      declarations(css, ".settings-switch")["border"]!.replace("1px solid ", ""),
      declarations(css, ".theme-import textarea")["border"]!.replace("1px solid ", ""),
      declarations(css, '.theme-color-fields input[type="color"]')["border"]!.replace(
        "1px solid ",
        "",
      ),
      declarations(projectCss, ".project-action-form textarea")["border"]!.replace(
        "1px solid ",
        "",
      ),
    ];
    for (const boundary of boundaries) {
      for (const surface of [...surfaces, "--accent-soft"])
        assert.ok(
          ratio(evaluate(boundary), evaluate(`var(${surface})`)) >= 3,
          `${boundary} on ${surface} (${mode}) is ${ratio(evaluate(boundary), evaluate(`var(${surface})`)).toFixed(2)}:1`,
        );
      // Inside a dialog or drawer the field sits on glass, darker than a surface, with margin
      // because glass opacity is a setting.
      const onGlass = ratio(evaluate(boundary), glassSurface(mode));
      assert.ok(onGlass >= 3.2, `${boundary} on glass (${mode}) is ${onGlass.toFixed(2)}:1`);
    }
    // The on state and its thumb are distinguishable too.
    const on = evaluate(declarations(css, ".settings-switch[data-checked]")["background"]!);
    assert.ok(ratio(on, evaluate("var(--surface)")) >= 3, `switch on (${mode})`);
    assert.ok(ratio(evaluate("var(--surface)"), on) >= 3, `switch thumb on (${mode})`);
    assert.ok(
      ratio(evaluate("var(--surface)"), evaluate("var(--control-border)")) >= 3,
      `switch thumb off (${mode})`,
    );
  }
});

test("link and badge text reach 4.5:1 on their backgrounds in both themes", () => {
  for (const mode of modes) {
    const evaluate = colors(mode);
    const link = evaluate(declarations(css, ".text-link")["color"]!);
    for (const surface of [...surfaces, "--accent-soft"])
      assert.ok(ratio(link, evaluate(`var(${surface})`)) >= 4.5, `link on ${surface} (${mode})`);
    for (const tone of ["success", "warning", "error", "info"])
      for (const surface of surfaces) {
        const { text, background } = badge(tone, mode, surface);
        assert.ok(
          ratio(text, background) >= 4.5,
          `${tone} badge on ${surface} (${mode}) is ${ratio(text, background).toFixed(2)}:1`,
        );
      }
    // Status dots are graphics, so 3:1 on the surface they sit on.
    assert.ok(ratio(evaluate("var(--success)"), evaluate("var(--surface)")) >= 3, `dot (${mode})`);
  }
});

test("primary text reaches 4.5:1 on every surface across all built-in themes", () => {
  for (const theme of builtInThemes)
    for (const mode of modes) {
      const evaluate = colors(mode, {}, theme);
      const text = evaluate("var(--foreground)");
      for (const surface of surfaces) {
        const value = ratio(text, evaluate(`var(${surface})`));
        assert.ok(
          value >= 4.5,
          `${theme.id} text on ${surface} (${mode}) is ${value.toFixed(2)}:1`,
        );
      }
    }
});

test("a success badge is green and an update or info badge is blue, never the same color", () => {
  for (const mode of modes) {
    const success = badge("success", mode, "--surface");
    const info = badge("info", mode, "--surface");
    const [r, g, b] = success.text;
    const [infoR, infoG, infoB] = info.text;
    assert.ok(g > r && g > b, `success is green (${mode})`);
    assert.ok(infoB > infoR && infoB > infoG, `info is blue (${mode})`);
    assert.notEqual(toHex(success.background), toHex(info.background));
  }
});

test("every project monogram color keeps 4.5:1 text on its tint", () => {
  const monogram = declarations(projectCss, ".project-badge");
  const palette = [
    ...projectCss.matchAll(/\.project-color-([a-z]+) \{\s*--project-color:\s*(#[\da-f]{6});/g),
  ];
  assert.equal(palette.length, 18);
  for (const mode of modes)
    for (const [, name, color] of palette) {
      const evaluate = colors(mode, { "--project-color": color! });
      const ratioFor = ratio(
        evaluate(must(monogram["color"], "badge color")),
        evaluate(must(monogram["background"], "badge background")),
      );
      assert.ok(ratioFor >= 4.5, `${name} (${mode}) is ${ratioFor.toFixed(2)}:1`);
    }
});

test("muted text on dialogs and drawers keeps 4.5:1 over the dimmed page they sit on", () => {
  const glass = must(
    /\.form-dialog,[^{]*\{[^}]*?--muted:\s*([^;]+);/.exec(css),
    "glass rule's muted",
  )[1]!;
  for (const mode of modes) {
    const text = colors(mode)(glass);
    const surface = glassSurface(mode);
    assert.ok(
      ratio(text, surface) >= 4.5,
      `muted on glass (${mode}) is ${ratio(text, surface).toFixed(2)}:1`,
    );
  }
});

test("link text on the selected control tint reaches 4.5:1", () => {
  const selected = declarations(projectCss, '.project-icon-types [aria-pressed="true"]');
  for (const mode of modes) {
    const evaluate = colors(mode);
    const text = evaluate(must(selected["color"], "selected color"));
    const tint = evaluate(must(selected["background"], "selected background"));
    assert.ok(
      ratio(text, tint) >= 4.5,
      `selected control (${mode}) is ${ratio(text, tint).toFixed(2)}:1`,
    );
  }
});

test("a quiet button on a warning notice reaches 4.5:1", () => {
  // Its text is the foreground: muted text there would be only 4.4:1 (light) and 4.0:1 (dark).
  const text = must(
    /(?:^| )text-([\w-]+)/.exec(variant("./components/ui/button.tsx", "ghost")),
    "ghost text",
  )[1]!;
  const notice = declarations(css, ".notice.warning,\n.connection-banner.warning");
  for (const mode of modes) {
    const evaluate = colors(mode);
    const tint = evaluate(must(notice["background"], "notice background"));
    const contrast = ratio(evaluate(token(text)), tint);
    assert.ok(
      contrast >= 4.5,
      `ghost button on a warning notice (${mode}) is ${contrast.toFixed(2)}:1`,
    );
  }
});
