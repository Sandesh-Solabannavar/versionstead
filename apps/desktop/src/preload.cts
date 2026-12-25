const { contextBridge, ipcRenderer, webUtils } = require("electron") as typeof import("electron");

// Channel strings stay literal: a sandboxed preload cannot load workspace modules (test/bridge.test.ts).
const bridge = {
  platform: process.platform,
  onNotificationSummary: (listener: (summary: unknown) => void): (() => void) => {
    const receive = (_event: Electron.IpcRendererEvent, summary: unknown) => listener(summary);
    ipcRenderer.on("versionstead:notification-summary", receive);
    return () => {
      ipcRenderer.removeListener("versionstead:notification-summary", receive);
    };
  },
  onNavigate: (listener: (path: unknown) => void): (() => void) => {
    const receive = (_event: Electron.IpcRendererEvent, path: unknown) => listener(path);
    ipcRenderer.on("versionstead:navigate", receive);
    return () => {
      ipcRenderer.removeListener("versionstead:navigate", receive);
    };
  },
  setWindowTheme: (theme: unknown): Promise<void> =>
    ipcRenderer.invoke("versionstead:window-theme", theme),
  selectProjectDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke("versionstead:select-project-directory"),
  // Electron 32 took File.path away; webUtils is its replacement, and it only works in a preload.
  pathForFile: (file: unknown): string => webUtils.getPathForFile(file as File),
  // Windows PowerShell or the owner's login shell runs these; a browser has no bridge.
  runProjectAction: (
    projectId: string,
    actionId: string,
    expectedCommand: string,
  ): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:run-project-action", { projectId, actionId, expectedCommand }),
  projectActionStatus: (
    input: string | { projectId: string; actionId: string },
  ): Promise<unknown> => ipcRenderer.invoke("versionstead:project-action-status", input),
  stopProjectAction: (id: string): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:project-action-stop", id),
  projectActionShell: (): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:project-action-shell"),
  loginItem: (): Promise<unknown> => ipcRenderer.invoke("versionstead:login-item"),
  setLoginItem: (openAtLogin: unknown): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:login-item-set", openAtLogin),
  showShortcut: (): Promise<unknown> => ipcRenderer.invoke("versionstead:show-shortcut"),
  setShowShortcut: (enabled: unknown): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:show-shortcut-set", enabled),
  commandItem: (): Promise<unknown> => ipcRenderer.invoke("versionstead:command-item"),
  setCommandItem: (installed: unknown): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:command-item-set", installed),
  openLogsFolder: (): Promise<void> => ipcRenderer.invoke("versionstead:open-logs-folder"),
  windowSandbox: (): Promise<unknown> => ipcRenderer.invoke("versionstead:window-sandbox"),
  sendTestNotification: (): Promise<void> => ipcRenderer.invoke("versionstead:test-notification"),
  openProject: (projectId: string, target: string, app?: string): Promise<void> =>
    ipcRenderer.invoke("versionstead:open-project", { projectId, target, ...(app ? { app } : {}) }),
  updateGlobalTool: (input: unknown): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-start", input),
  globalToolUpdateCommand: (input: unknown): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-command", input),
  globalToolUpdateStatus: (): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-status"),
  updateAllGlobalTools: (input: unknown): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-all", input),
  stopGlobalToolUpdates: (): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-stop"),
  globalToolUpdateBatch: (): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-batch"),
  globalToolUpdateOutput: (installationId: string): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-output", installationId),
  globalToolUpdateHistory: (): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-history"),
  restoreGlobalTool: (input: unknown): Promise<unknown> =>
    ipcRenderer.invoke("versionstead:global-tool-update-back", input),
  appUpdate: (): Promise<unknown> => ipcRenderer.invoke("versionstead:app-update"),
  downloadAppUpdate: (): Promise<unknown> => ipcRenderer.invoke("versionstead:app-update-download"),
  cancelAppUpdate: (): Promise<unknown> => ipcRenderer.invoke("versionstead:app-update-cancel"),
  installAppUpdate: (): Promise<unknown> => ipcRenderer.invoke("versionstead:app-update-install"),
  onAppUpdate: (listener: (state: unknown) => void): (() => void) => {
    const receive = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
    ipcRenderer.on("versionstead:app-update-state", receive);
    return () => {
      ipcRenderer.removeListener("versionstead:app-update-state", receive);
    };
  },
} satisfies import("@versionstead/contracts/desktop").DesktopBridge;

contextBridge.exposeInMainWorld("versionstead", bridge);
