import type { ShowShortcutState } from "@versionstead/contracts/desktop";
import { formatShortcut } from "./keybindings.ts";

/** What the row says under "Show Versionstead from any app". The keys are the desktop app's own. */
export function showShortcutNote(state: ShowShortcutState, mac: boolean) {
  const keys = formatShortcut("mod+alt+shift+v", mac);
  if (!state.available)
    return "Not offered in a Wayland session, where the desktop does not let an application take a key. Bind a key to the command versionstead open in your desktop's settings instead.";
  if (state.enabled && !state.registered)
    return `Another application holds ${keys}, so it does nothing now. Close that application, then turn this off and on.`;
  return `${keys} shows this window from any application.`;
}
