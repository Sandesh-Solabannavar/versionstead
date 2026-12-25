import {
  APP_UPDATE_ERROR,
  DOWNLOAD_FIRST,
  WAIT_FOR_COMMAND,
  WAIT_FOR_TOOL_UPDATE,
  type AppUpdateState,
} from "@versionstead/contracts/desktop";

export type UpdaterEvent =
  | { type: "checking" }
  | { type: "not-available" }
  | { type: "available"; version: string }
  | { type: "progress"; transferred: number; total: number }
  | { type: "downloaded"; version: string }
  | { type: "error"; message?: string }
  | { type: "cancelled" }
  | { type: "installing" };

const bytes = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
const SAFE_VERSION = /^[0-9A-Za-z.+-]{1,40}$/;

/** Fixed copy when a previous install did not replace the running app. */
export function notAppliedMessage(version: string): string {
  return SAFE_VERSION.test(version)
    ? `The previous update to ${version} did not finish installing. Try again, or download it from the release page.`
    : APP_UPDATE_ERROR;
}

/** The one place update state changes; the updater's events feed it and nothing else writes state. */
export function nextAppUpdateState(state: AppUpdateState, event: UpdaterEvent): AppUpdateState {
  if (state.status === "unsupported") return state;
  switch (event.type) {
    case "checking":
      return state.status === "installing" ? state : { status: "checking" };
    case "not-available":
      return { status: "current" };
    case "available":
      return {
        status: "downloading",
        version: event.version,
        percent: 0,
        transferred: 0,
        total: 0,
      };
    case "progress": {
      if (state.status !== "downloading") return state;
      const transferred = bytes(event.transferred);
      const total = bytes(event.total);
      const percent = total > 0 ? Math.min(100, Math.floor((transferred * 100) / total)) : 0;
      return { ...state, percent, transferred, total };
    }
    case "downloaded":
      return { status: "downloaded", version: event.version };
    case "error":
      return { status: "error", message: event.message ?? APP_UPDATE_ERROR };
    case "cancelled":
      return state.status === "checking" || state.status === "downloading"
        ? { status: "idle" }
        : state;
    case "installing":
      return state.status === "downloaded"
        ? { status: "installing", version: state.version }
        : state;
  }
}

/** Why an install cannot start now, or null when it can. */
export function installRefusal(
  state: AppUpdateState,
  toolUpdateActive: boolean,
  commandActive = false,
): string | null {
  if (state.status !== "downloaded") return DOWNLOAD_FIRST;
  if (toolUpdateActive) return WAIT_FOR_TOOL_UPDATE;
  // The restart ends every command the app runs, and the owner may not be looking at it.
  return commandActive ? WAIT_FOR_COMMAND : null;
}
