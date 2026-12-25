import { openerChoices } from "./project-openers.ts";

export const settingsSections = [
  {
    path: "/settings/scanning",
    label: "Scanning",
    group: "Monitoring",
    description: "When Versionstead checks this PC, your projects and selected repositories.",
  },
  {
    path: "/settings/notifications",
    label: "Notifications",
    group: "Monitoring",
    description:
      "What interrupts you, and when. Every finding stays in Needs attention either way.",
  },
  {
    path: "/settings/project",
    label: "Projects",
    group: "Monitoring",
    description: "Name, icon and actions for each project.",
  },
  {
    path: "/settings/source-control",
    label: "Source control",
    group: "Monitoring",
    description: "Accounts Versionstead reads repositories from. It never pushes changes.",
  },
  {
    path: "/settings/connections",
    label: "Connections",
    group: "Monitoring",
    description: "Share findings between your own PCs.",
  },
  {
    path: "/settings/general",
    label: "General",
    group: "This device",
    description: "How the app starts and updates on this device.",
  },
  {
    path: "/settings/appearance",
    label: "Appearance",
    group: "This device",
    description: "Saved on this device only.",
  },
  {
    path: "/settings/keybindings",
    label: "Keybindings",
    group: "This device",
    description: "Select a shortcut to change it. Saved on this device only.",
  },
] as const;
export type SettingsPath = (typeof settingsSections)[number]["path"];
export const settingTargetId = (label: string) =>
  `setting-${label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}`;
const entries: readonly [SettingsPath, readonly string[]][] = [
  [
    "/settings/scanning",
    [
      "Scheduled scans",
      "PC scan interval",
      "Project scan interval",
      "Scan selected repositories automatically",
      "Release cooldown",
      "Use deps.dev for release age, license and provenance",
    ],
  ],
  [
    "/settings/notifications",
    [
      "Notify about new findings",
      "Notify about",
      "Notify about watch-only projects",
      "Notify when a runtime reaches end of life",
      "Quiet hours",
      "Notification delivery",
    ],
  ],
  [
    "/settings/general",
    [
      "Version",
      "Check for Versionstead releases",
      "Setup checklist",
      "Open source notices",
      "Health checks",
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
  [
    "/settings/project",
    ["Name", "Project icon", "Maintenance intent", "Automatic scans", "Actions"],
  ],
  ["/settings/connections", ["Network access", "Tailscale network", "Background monitoring"]],
];
// Rows only the desktop app renders; a browser search must not land on a row that is not there.
const desktopEntries: readonly [SettingsPath, readonly string[]][] = [
  [
    "/settings/general",
    [
      "Open Versionstead at login",
      "Show Versionstead from any app",
      "Editor for projects",
      "Terminal for projects",
      "Logs folder",
    ],
  ],
  ["/settings/notifications", ["Test notification"]],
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
  "/settings/scanning": "monitoring schedules pause",
  "/settings/notifications": "alerts quiet snooze ntfy phone webhook push",
  "/settings/general": "restore device defaults release update",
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
  "Show Versionstead from any app": "global shortcut hotkey keyboard",
  "Editor for projects": "open vs code cursor zed sublime ide",
  "Terminal for projects": "open shell console ghostty iterm kitty",
  "Health checks": "diagnostics doctor database log report troubleshoot",
  "Logs folder": "diagnostics troubleshoot",
};
/** The desktop-only rows shown here: each needs its own bridge methods, which an older app can lack. */
export function desktopSettingRows(): string[] {
  const app = globalThis.window?.versionstead;
  return [
    ...(app?.loginItem && app.setLoginItem ? ["Open Versionstead at login"] : []),
    ...(app?.showShortcut && app.setShowShortcut ? ["Show Versionstead from any app"] : []),
    ...(app?.openProject && openerChoices("editor", app.platform)
      ? ["Editor for projects", "Terminal for projects"]
      : []),
    ...(app?.openLogsFolder ? ["Logs folder"] : []),
    ...(app?.sendTestNotification ? ["Test notification"] : []),
  ];
}
/** `desktop`: the desktop-only rows to include (see desktopSettingRows). */
export function searchSettings(query: string, desktop: readonly string[] = []) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return [...searchableSettings, ...desktopSettings.filter((item) => desktop.includes(item.label))]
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
    return ["/", "/pc", "/projects", "/find", "/service", "/welcome"].includes(u.pathname) ||
      /^\/computers\/[a-zA-Z0-9-]{1,100}$/.test(u.pathname)
      ? `${u.pathname}${u.search}${u.hash}`
      : null;
  } catch {
    return null;
  }
}
