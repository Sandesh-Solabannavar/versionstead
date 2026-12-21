export const settingsSections = [
  { path: "/settings/general", label: "General" },
  { path: "/settings/appearance", label: "Appearance" },
  { path: "/settings/project", label: "Project" },
  { path: "/settings/keybindings", label: "Keybindings" },
  { path: "/settings/source-control", label: "Source Control" },
  { path: "/settings/connections", label: "Connections" },
] as const;
export type SettingsPath = (typeof settingsSections)[number]["path"];
export const settingTargetId = (label: string) =>
  `setting-${label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}`;
const entries: readonly [SettingsPath, readonly string[]][] = [
  [
    "/settings/general",
    [
      "Scheduled scans",
      "PC scan interval",
      "Project scan interval",
      "Scan selected repositories automatically",
      "Release cooldown",
      "Use deps.dev for release age, license and provenance",
      "Notify about new findings",
      "Notify about",
      "Notify about watch-only projects",
      "Quiet hours",
      "Notification delivery",
      "Check for Versionstead releases",
    ],
  ],
  [
    "/settings/appearance",
    [
      "Contrast",
      "Glass opacity",
      "Content width",
      "Compact rows",
      "Panel animations",
      "Reduce motion",
      "Interface font",
      "Monospace font",
      "Word wrap",
    ],
  ],
  ["/settings/project", ["Name", "Project icon", "Actions"]],
  ["/settings/source-control", ["Automatically scan", "Scan interval"]],
  [
    "/settings/connections",
    [
      "Local environment",
      "Version",
      "Network access",
      "Tailscale network",
      "Background monitoring",
    ],
  ],
];
// Rows only the desktop app renders; a browser search must not land on a row that is not there.
const desktopEntries: readonly [SettingsPath, readonly string[]][] = [
  ["/settings/general", ["Open Versionstead at login"]],
];
const rows = (list: readonly [SettingsPath, readonly string[]][]) =>
  list.flatMap(([path, labels]) =>
    labels.map((label) => ({
      path,
      label,
      id: `${path}:${label}`,
      target: settingTargetId(label) as string | null,
    })),
  );
export const searchableSettings = [
  ...settingsSections.map((s) => ({
    ...s,
    id: s.path,
    target: null as string | null,
  })),
  ...rows(entries),
];
const desktopSettings = rows(desktopEntries);
const pageKeywords: Partial<Record<SettingsPath, string>> = {
  "/settings/general": "restore device defaults monitoring notifications schedules quiet snooze",
  "/settings/appearance": "themes palettes system light dark",
  "/settings/project": "remove custom commands checkout",
  "/settings/keybindings": "keyboard shortcuts hotkeys",
  "/settings/source-control": "git github gitlab providers repositories",
  "/settings/connections": "pc device pairing ssh tailscale network",
};
// Words a control answers to beyond its label, so the search lands on the control, not its page.
const rowKeywords: Readonly<Record<string, string>> = {
  "Notification delivery": "digest daily",
  "Open Versionstead at login": "startup autostart",
};
/** True where the desktop app's own settings rows render (the same bridge methods LoginItemRow needs). */
export const hasDesktopSettings = () =>
  Boolean(
    globalThis.window?.versionstead?.loginItem && globalThis.window.versionstead.setLoginItem,
  );
/** `desktop`: include rows only the desktop app renders (see hasDesktopSettings). */
export function searchSettings(query: string, desktop = false) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return (desktop ? [...searchableSettings, ...desktopSettings] : searchableSettings)
    .filter((item) => {
      const section = settingsSections.find((s) => s.path === item.path)!.label;
      const keywords =
        item.target === null ? (pageKeywords[item.path] ?? "") : (rowKeywords[item.label] ?? "");
      return words.every((word) =>
        `${item.label} ${section} ${keywords}`.toLowerCase().includes(word),
      );
    })
    .sort(
      (a, b) =>
        Number(!a.label.toLowerCase().startsWith(query.toLowerCase().trim())) -
        Number(!b.label.toLowerCase().startsWith(query.toLowerCase().trim())),
    );
}
export function workspaceHref(href: string) {
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  try {
    const u = new URL(href, "https://versionstead.invalid");
    if (u.origin !== "https://versionstead.invalid") return null;
    return ["/", "/pc", "/projects", "/service", "/welcome"].includes(u.pathname) ||
      /^\/computers\/[a-zA-Z0-9-]{1,100}$/.test(u.pathname)
      ? `${u.pathname}${u.search}${u.hash}`
      : null;
  } catch {
    return null;
  }
}
