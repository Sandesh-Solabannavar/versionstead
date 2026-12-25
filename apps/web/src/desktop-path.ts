/** A page the desktop app asks this window to show: a path inside the app, or null. */
export function desktopPath(value: unknown): string | null {
  return typeof value === "string" && value.length <= 2000 && /^\/(?![/\\])/.test(value)
    ? value
    : null;
}
