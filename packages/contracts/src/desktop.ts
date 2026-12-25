import * as Schema from "effect/Schema";
import type { OpenProjectTarget } from "./project-settings.ts";

export const WindowTheme = Schema.Literals(["system", "light", "dark"]);
export type WindowTheme = typeof WindowTheme.Type;
export const decodeWindowTheme = Schema.decodeUnknownSync(WindowTheme);
export const WindowBounds = Schema.Struct({
  x: Schema.Int.check(Schema.isBetween({ minimum: -100000, maximum: 100000 })),
  y: Schema.Int.check(Schema.isBetween({ minimum: -100000, maximum: 100000 })),
  width: Schema.Int.check(Schema.isBetween({ minimum: 680, maximum: 20000 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 520, maximum: 20000 })),
});
export type WindowBounds = typeof WindowBounds.Type;
export const WindowPreferences = Schema.Struct({
  theme: WindowTheme,
  bounds: Schema.NullOr(WindowBounds),
  maximized: Schema.Boolean,
});
export type WindowPreferences = typeof WindowPreferences.Type;
export const decodeWindowPreferences = Schema.decodeUnknownSync(WindowPreferences);
/** What the OS has registered to open this app at login, read back after every change. */
export const LoginItemState = Schema.Struct({ openAtLogin: Schema.Boolean });
export type LoginItemState = typeof LoginItemState.Type;
export const decodeLoginItemState = Schema.decodeUnknownSync(LoginItemState);
export const decodeLoginItemChange = Schema.decodeUnknownSync(Schema.Boolean);
/** Whether the installed Windows app can put `versionstead` on PATH, and what is there now. */
export const CommandItemState = Schema.Struct({
  available: Schema.Boolean,
  status: Schema.Literals(["absent", "this", "other", "foreign"]),
});
export type CommandItemState = typeof CommandItemState.Type;
export const decodeCommandItemState = Schema.decodeUnknownSync(CommandItemState);
export const decodeCommandItemChange = Schema.decodeUnknownSync(Schema.Boolean);

/** Copy shared by the desktop updater and the update drawer. */
export const APP_UPDATE_ERROR =
  "The update could not be downloaded. Try again, or download it from the release page.";
export const APP_UPDATE_STALLED =
  "The update stopped making progress. Check the network and try again.";
export const NO_INSTALLER =
  "No installer for this PC was found in the latest release. Download it from the release page.";
export const WAIT_FOR_TOOL_UPDATE =
  "Wait for the This PC update to finish, then restart to install.";
export const WAIT_FOR_COMMAND =
  "A project command is running here. Wait for it to finish or stop it, then restart to install.";
export const DOWNLOAD_FIRST = "Download the update first.";
const byteCount = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const version = Schema.String.check(Schema.isMaxLength(100));
/** Where the in-app update of the installed Windows app or the Linux AppImage stands. */
export const AppUpdateState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unsupported") }),
  Schema.Struct({ status: Schema.Literal("idle") }),
  Schema.Struct({ status: Schema.Literal("checking") }),
  Schema.Struct({ status: Schema.Literal("current") }),
  Schema.Struct({
    status: Schema.Literal("downloading"),
    version,
    percent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    transferred: byteCount,
    total: byteCount,
  }),
  Schema.Struct({ status: Schema.Literal("downloaded"), version }),
  Schema.Struct({ status: Schema.Literal("installing"), version }),
  Schema.Struct({
    status: Schema.Literal("error"),
    message: Schema.String.check(Schema.isMaxLength(500)),
  }),
]);
export type AppUpdateState = typeof AppUpdateState.Type;
export const decodeAppUpdateState = Schema.decodeUnknownSync(AppUpdateState);
export const AppUpdateInstallResult = Schema.Struct({
  state: AppUpdateState,
  refusal: Schema.NullOr(Schema.String),
});
export type AppUpdateInstallResult = typeof AppUpdateInstallResult.Type;
export const decodeAppUpdateInstallResult = Schema.decodeUnknownSync(AppUpdateInstallResult);

/** Every IPC channel between the desktop window and the main process. The sandboxed preload keeps
 * these as literals; a desktop test checks that it uses exactly this set. */
export const desktopChannels = {
  notificationSummary: "versionstead:notification-summary",
  windowTheme: "versionstead:window-theme",
  selectProjectDirectory: "versionstead:select-project-directory",
  runProjectAction: "versionstead:run-project-action",
  projectActionStatus: "versionstead:project-action-status",
  projectActionStop: "versionstead:project-action-stop",
  projectActionShell: "versionstead:project-action-shell",
  loginItem: "versionstead:login-item",
  loginItemSet: "versionstead:login-item-set",
  commandItem: "versionstead:command-item",
  commandItemSet: "versionstead:command-item-set",
  openLogsFolder: "versionstead:open-logs-folder",
  testNotification: "versionstead:test-notification",
  openProject: "versionstead:open-project",
  globalToolUpdateStart: "versionstead:global-tool-update-start",
  globalToolUpdateCommand: "versionstead:global-tool-update-command",
  globalToolUpdateStatus: "versionstead:global-tool-update-status",
  globalToolUpdateAll: "versionstead:global-tool-update-all",
  globalToolUpdateStop: "versionstead:global-tool-update-stop",
  globalToolUpdateBatch: "versionstead:global-tool-update-batch",
  globalToolUpdateOutput: "versionstead:global-tool-update-output",
  globalToolUpdateHistory: "versionstead:global-tool-update-history",
  globalToolUpdateBack: "versionstead:global-tool-update-back",
  appUpdate: "versionstead:app-update",
  appUpdateDownload: "versionstead:app-update-download",
  appUpdateCancel: "versionstead:app-update-cancel",
  appUpdateInstall: "versionstead:app-update-install",
  appUpdateState: "versionstead:app-update-state",
} as const;

/** What the desktop preload exposes as `window.versionstead`; a browser has no bridge. Replies stay
 * `unknown` until the caller decodes them. */
export interface DesktopBridge {
  platform: string;
  onNotificationSummary: (listener: (summary: unknown) => void) => () => void;
  setWindowTheme: (theme: unknown) => Promise<void>;
  selectProjectDirectory: () => Promise<string | null>;
  /** The path of a file or folder dropped on the window; empty when it is not one on this PC. */
  pathForFile?: (file: unknown) => string;
  // Windows PowerShell or the owner's login shell runs project commands.
  runProjectAction?: (
    projectId: string,
    actionId: string,
    expectedCommand: string,
  ) => Promise<unknown>;
  projectActionStatus?: (
    input: string | { projectId: string; actionId: string },
  ) => Promise<unknown>;
  stopProjectAction?: (id: string) => Promise<unknown>;
  projectActionShell?: () => Promise<unknown>;
  loginItem?: () => Promise<unknown>;
  setLoginItem?: (openAtLogin: boolean) => Promise<unknown>;
  commandItem?: () => Promise<unknown>;
  setCommandItem?: (installed: boolean) => Promise<unknown>;
  openLogsFolder?: () => Promise<void>;
  /** Shows one native notification; rejects when the system refuses or does not confirm it. */
  sendTestNotification?: () => Promise<void>;
  openProject?: (projectId: string, target: OpenProjectTarget) => Promise<void>;
  updateGlobalTool: (input: unknown) => Promise<unknown>;
  globalToolUpdateCommand: (input: unknown) => Promise<unknown>;
  globalToolUpdateStatus: () => Promise<unknown>;
  updateAllGlobalTools: (input: unknown) => Promise<unknown>;
  stopGlobalToolUpdates: () => Promise<unknown>;
  globalToolUpdateBatch: () => Promise<unknown>;
  /** The end of an installation's last failed installer run, while the desktop app still holds it. */
  globalToolUpdateOutput?: (installationId: string) => Promise<unknown>;
  /** The updates the desktop app ran on this PC, oldest first. */
  globalToolUpdateHistory?: () => Promise<unknown>;
  /** Installs the version the newest recorded update of a tool replaced. */
  restoreGlobalTool?: (input: unknown) => Promise<unknown>;
  // Only the installed Windows app updates itself; elsewhere these report `unsupported`.
  appUpdate?: () => Promise<unknown>;
  downloadAppUpdate?: () => Promise<unknown>;
  cancelAppUpdate?: () => Promise<unknown>;
  installAppUpdate?: () => Promise<unknown>;
  onAppUpdate?: (listener: (state: unknown) => void) => () => void;
}
