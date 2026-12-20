/* Pre-paint appearance boot script (external same-origin asset; complies with strict `script-src 'self'` CSP). */
(() => {
  try {
    const palettes = {
      default: { light: ["#fcfcfc", "#27272a"], dark: ["#0a0a0a", "#f5f5f5"] },
      orchid: {
        light: ["oklch(0.982446 0.010114 325.653)", "oklch(0.325698 0.116116 325.037)"],
        dark: ["oklch(0.22813 0.020366 307.469)", "oklch(0.980735 0.004092 301.426)"],
      },
      grove: {
        light: ["oklch(0.972369 0.005497 157.15)", "oklch(0.222003 0.03479 328.979)"],
        dark: ["oklch(0.260865 0.02152 162.75)", "oklch(0.990339 0.008411 325.64)"],
      },
      ocean: {
        light: ["oklch(0.974199 0.002856 241.597)", "oklch(0.222003 0.03479 328.979)"],
        dark: ["oklch(0.242641 0.024125 250.573)", "oklch(0.990339 0.008411 325.64)"],
      },
      ember: {
        light: ["oklch(0.976527 0.002685 60.725)", "oklch(0.222003 0.03479 328.979)"],
        dark: ["oklch(0.245899 0.019144 42.044)", "oklch(0.990339 0.008411 325.64)"],
      },
      iris: {
        light: ["oklch(0.976531 0.003855 303.226)", "oklch(0.222003 0.03479 328.979)"],
        dark: ["oklch(0.225975 0.031062 293.741)", "oklch(0.990339 0.008411 325.64)"],
      },
    };
    const rawTheme = localStorage.getItem("versionstead.theme");
    const theme =
      rawTheme === "light" || rawTheme === "dark" || rawTheme === "system" ? rawTheme : "system";
    const resolved =
      theme === "system"
        ? matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : theme;
    let halfId = "default";
    try {
      const halves = JSON.parse(localStorage.getItem("versionstead.theme-halves") || "null");
      const rawHalf = halves && typeof halves[resolved] === "string" ? halves[resolved] : "";
      const mapped = rawHalf === "t3-chat" ? "orchid" : rawHalf;
      if (mapped && Object.hasOwn(palettes, mapped)) {
        halfId = mapped;
      }
    } catch {
      /* Default palette applies until React loads any custom theme. */
    }
    const [canvas, ink] = palettes[halfId][resolved];
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.dataset.resolvedTheme = resolved;
    root.dataset.density =
      localStorage.getItem("versionstead.compact") === "true" ? "compact" : "comfortable";
    root.dataset.reducedMotion = String(
      localStorage.getItem("versionstead.reducedMotion") === "true",
    );
    root.style.colorScheme = resolved;
    root.style.setProperty("--background", canvas);
    root.style.setProperty("--foreground", ink);
  } catch {
    /* Restricted storage keeps the default stylesheet until React boots. */
  }
})();
