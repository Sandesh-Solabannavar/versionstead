import type { AppUpdateState } from "@versionstead/contracts/desktop";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Bell,
  CircleAlert,
  Download,
  Folder,
  FolderCog,
  GitBranch,
  Keyboard,
  Link2,
  Monitor,
  Palette,
  PanelLeft,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Timer,
} from "lucide-react";
import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Link,
  Outlet,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { AddProjectDialog, useDroppedFolder } from "./add-project";
import { SidebarResizer } from "./components/sidebar-resizer";
import { CommandPalette } from "./command-palette";
import { Attention } from "./pages/attention-page";
import { ExportDialog } from "./pages/shared";
import { MonitoringProvider, useMonitoring } from "./monitoring";
import { AppearanceProvider, useAppearance } from "./theme";
import { ApplicationProvider, useApplication } from "./application";
import { computerStatus, latestEvidence } from "./computer-evidence";
import { desktopSettingRows, searchSettings, settingsSections } from "./settings-navigation";
import { WorkspaceChromeProvider, sidebarWidths, useWorkspaceChrome } from "./workspace-chrome";
import { commands, defaultBindings, hasCommandModifier, isMac, keyChord } from "./keybindings";
import { defaultAppearance, readThemeHalves } from "./appearance";
import {
  currentBuild,
  decodeAcceptedResponse,
  decodeMonitoringSettings,
} from "@versionstead/contracts/monitoring";
import { CommandBlock, Button, Dialog, hasOpenModal, timestamp, useNow } from "./ui";
import { actionKeys } from "./monitoring-actions";
import { Input } from "./components/ui/input";
import { SharedTooltip, SharedTooltipProvider } from "./components/ui/shared-tooltip";
import {
  appUpdateProgress,
  attentionGroups,
  attentionSearch,
  bootHostBadge,
  platformLabel,
  plural,
  restartAdvice,
  offersAppUpdate,
  showsAppUpdater,
} from "./monitoring-view";
import { Toaster, toast } from "./components/ui/toast";
import { RenderErrorBoundary, RootRouteErrorView } from "./error-boundary";
import { InAppNotifications } from "./in-app-notifications";
import { AppLogo } from "./components/app-logo";
import { announce } from "./lib/announce";
import { undoLast } from "./undo";
import { createWorkspaceFocusController, workspaceAreaProps } from "./lib/workspace-focus";
import { UpdateDrawer, useAppUpdateState, useUpdatesRequested } from "./update-drawer";
import { UpdateEverythingPanel, useUpdateEverything } from "./update-everything-panel";

/** Hides its banner. The focused button is about to go, so keyboard focus moves into the page. */
function DismissButton({ onDismiss }: { onDismiss: () => void }) {
  return (
    <Button
      variant="ghost"
      onClick={() => {
        onDismiss();
        document.getElementById("content")?.focus({ preventScroll: true });
      }}
    >
      Dismiss
    </Button>
  );
}

/** The connection-lost banner. Dismissing lasts until the connection is next lost. */
function DisconnectedBanner() {
  const { snapshot, connectionError, refreshing, refresh } = useMonitoring();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <section className="connection-banner warning" role="status">
      <div>
        <strong>Disconnected · background health unknown</strong>
        <p>
          {connectionError}{" "}
          {snapshot
            ? "Last received evidence remains readable with its original scan times."
            : "No saved evidence is available in this session."}
        </p>
      </div>
      <div className="row-actions">
        <Button
          disabled={refreshing}
          onClick={() => {
            void refresh();
          }}
        >
          {refreshing ? "Reconnecting…" : "Retry connection"}
        </Button>
        <DismissButton onDismiss={() => setDismissed(true)} />
      </div>
    </section>
  );
}

/**
 * Shown on every page until the owner dismisses it: the monitor started without its saved
 * connections, which otherwise looks like accounts and PCs that vanished for no reason.
 */
function LostConnectionsNotice() {
  const { snapshot, change } = useApplication();
  const [dismissing, setDismissing] = useState(false);
  if (!snapshot?.connectionsLostAt) return null;
  return (
    <section className="connection-banner warning" aria-labelledby="lost-connections-title">
      <div>
        <strong id="lost-connections-title">Saved connections could not be read</strong>
        <p>
          Monitoring found them unreadable when it started ({timestamp(snapshot.connectionsLostAt)})
          and started without them. GitHub and GitLab accounts are signed out, and connected PCs,
          paired clients, Network access and the notification address need setting up again in
          Settings. What this PC has scanned is unchanged. The record that could not be read is kept
          in the database.
        </p>
      </div>
      <Button
        variant="ghost"
        disabled={dismissing}
        onClick={() => {
          setDismissing(true);
          void change("connections-lost", {}, "Dismissed.").finally(() => setDismissing(false));
        }}
      >
        Dismiss
      </Button>
    </section>
  );
}

// Banners are for the connection. A failed action is reported once, by the action itself.
function ConnectionNotice() {
  const { connection, snapshot, pending, authenticate } = useMonitoring();
  const [token, setToken] = useState("");
  // The coordinator process whose older-build banner was dismissed; a restarted one is a new case.
  const [dismissedBuild, setDismissedBuild] = useState<string | null>(null);
  // Why the last submitted code was refused; the first visit has no code to be wrong about.
  const [error, setError] = useState<string | null>(null);
  if (connection === "unauthorized")
    return (
      <section className="connection-banner warning" aria-labelledby="access-title">
        <h2 id="access-title">Connect to your local coordinator</h2>
        <p>
          Open Versionstead desktop to connect automatically; browser connection requires the owner
          access code. Run this command in the project folder to read it.
        </p>
        <CommandBlock
          command="pnpm run access"
          label="Copy command that shows the access code"
          className="w-full max-w-md"
        />
        <form
          className="connection-form"
          onSubmit={(event) => {
            event.preventDefault();
            setError(null);
            void authenticate(token.trim(), setError).then((connected) => {
              if (connected) setToken("");
            });
          }}
        >
          <label>
            <span className="sr-only">Local access code</span>
            <Input
              type="password"
              autoComplete="off"
              placeholder="Local access code"
              required
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          <Button
            variant="primary"
            type="submit"
            disabled={pending.has(actionKeys.session) || !token.trim()}
          >
            Connect
          </Button>
        </form>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  if (connection === "connecting")
    return (
      <div className="connection-banner" role="status">
        Connecting to the local coordinator…
      </div>
    );
  if (connection === "disconnected") return <DisconnectedBanner />;
  if (
    connection === "connected" &&
    snapshot &&
    !currentBuild(snapshot) &&
    snapshot.runtime.startedAt !== dismissedBuild
  )
    // Nothing is held back by this banner (the PC scan controls say so themselves), so it can be
    // dismissed like the connection one.
    return (
      <div className="connection-banner warning" role="status">
        <div>
          <strong>Monitoring is running an older build</strong>
          <p>
            Restart monitoring to load the current settings and connection features.{" "}
            {restartAdvice(
              snapshot.runtime.host,
              Boolean(window.versionstead),
              snapshot.runtime.platform,
            )}
          </p>
        </div>
        <DismissButton onDismiss={() => setDismissedBuild(snapshot.runtime.startedAt)} />
      </div>
    );
  return null;
}

function ShellContent() {
  const { collapsed, setCollapsed, narrow, dismissSidebar, sidebarWidth } = useWorkspaceChrome();
  const covered = narrow && !collapsed;
  const { snapshot, connection, refreshing, refresh } = useMonitoring();
  const path = useLocation({ select: (location) => location.pathname });
  const hash = useLocation({ select: (location) => location.hash });
  const settings = path.startsWith("/settings/");
  const { snapshot: application, computerEvidence, unreadableEvidence } = useApplication();
  const now = useNow();
  const attentionCount = useMemo(
    () =>
      (snapshot ? attentionGroups(snapshot, "all", "", now).length : 0) +
      (application?.computers.reduce((total, computer) => {
        // A PC whose evidence has not arrived, is still being read, or whose latest evidence could
        // not be read counts as at least one target.
        const evidence = computerEvidence.get(computer.id)?.snapshot;
        return (
          total +
          Math.max(
            evidence ? attentionGroups(evidence).length : 0,
            computer.error ||
              !evidence ||
              latestEvidence(computer, computerEvidence, unreadableEvidence) === "failed"
              ? 1
              : 0,
          )
        );
      }, 0) ?? 0),
    [snapshot, application, computerEvidence, unreadableEvidence, now],
  );
  const title = settings
    ? (settingsSections.find((section) => section.path === path)?.label ?? "Settings")
    : path.startsWith("/computers/")
      ? // The PC's own name, so two connected PCs are told apart in the title and the breadcrumb.
        (application?.computers.find((computer) => path === `/computers/${computer.id}`)?.label ??
        "Connected PC")
      : path === "/pc"
        ? "This PC"
        : path === "/projects"
          ? "Projects"
          : path === "/find"
            ? "Find everywhere"
            : path === "/service"
              ? "Background service"
              : path === "/welcome"
                ? "Welcome"
                : "Needs attention";
  // A route change is announced by the page title and by moving focus to the new page's content. The
  // first load is not a change, and a link to one setting (a hash) focuses that setting itself.
  const previousPath = useRef(path);
  useEffect(() => {
    // Settings › Projects would otherwise be read out under the Projects page's title.
    document.title = `${settings && title === "Projects" ? "Project settings" : title} · Versionstead`;
  }, [title, settings]);
  useEffect(() => {
    if (previousPath.current === path) return;
    previousPath.current = path;
    if (!hash) document.getElementById("content")?.focus({ preventScroll: true });
  }, [path, hash]);
  const serviceText =
    connection !== "connected"
      ? "Service health unknown"
      : snapshot?.settings.paused
        ? "Coordinator running · scans paused"
        : snapshot?.runtime.host === "boot-task"
          ? `${bootHostBadge(snapshot.runtime.platform)} connected`
          : "Session coordinator running";
  return (
    <div
      className="app-shell"
      data-sidebar-collapsed={collapsed}
      data-sidebar-over={narrow}
      style={{ "--sidebar-width": `${sidebarWidth}px` } as React.CSSProperties}
    >
      <a className="skip-link" href="#content" inert={covered}>
        Skip to content
      </a>
      <header className="app-titlebar" {...workspaceAreaProps("titlebar", 0)}>
        <div className="titlebar-leading">
          <AppLogo />
          <Button
            variant="ghost"
            size="icon"
            aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
            aria-expanded={!collapsed}
            aria-controls="workspace-sidebar"
            onClick={() => setCollapsed(!collapsed)}
          >
            <PanelLeft size={16} aria-hidden />
          </Button>
          <div className="breadcrumb">
            {settings ? (
              <span className="muted">Settings</span>
            ) : (
              <Link to="/" className="brand" aria-label="Versionstead home">
                Versionstead
              </Link>
            )}
            <span className="muted" aria-hidden>
              /
            </span>
            <span className="breadcrumb-current">{title}</span>
          </div>
        </div>
        <div className="titlebar-trailing">
          {path === "/settings/general" && <RestoreDeviceDefaults />}
          <div
            className="topbar-status"
            data-testid="connection-state"
            data-state={connection === "connected" ? "online" : connection}
          >
            <span
              className={`status-dot ${connection === "connected" ? "" : "unknown"}`}
              aria-hidden
            />
            <span className="connection-label">
              {connection === "connected"
                ? "Connected"
                : connection === "connecting"
                  ? "Connecting"
                  : connection === "unauthorized"
                    ? "Access code required"
                    : "Disconnected"}
            </span>
            <Button
              variant="ghost"
              size="icon"
              disabled={refreshing}
              aria-label="Refresh coordinator state"
              onClick={() => {
                void refresh();
              }}
            >
              <RefreshCw size={14} aria-hidden />
            </Button>
          </div>
        </div>
      </header>
      {covered && <div className="sidebar-scrim" aria-hidden onClick={dismissSidebar} />}
      <aside
        className="sidebar"
        id="workspace-sidebar"
        {...workspaceAreaProps("sidebar", 1)}
        onClick={(event) => {
          // Also for a link to the page that is already open, which changes no address.
          if ((event.target as Element).closest("a")) dismissSidebar();
        }}
      >
        <SidebarResizer />
        <div className="sidebar-inner">
          {!settings && (
            <div className="device-summary">
              <Monitor size={18} aria-hidden="true" />
              <div>
                <p className="device-name">{snapshot?.device.label ?? "This PC"}</p>
                <p className="muted small">
                  {snapshot ? platformLabel(snapshot.device.platform) : "Local computer"}
                </p>
              </div>
            </div>
          )}
          {settings ? (
            <SettingsNavigation />
          ) : (
            <>
              <p className="nav-heading eyebrow">Workspace</p>
              <nav aria-label="Main navigation">
                <Link to="/" activeOptions={{ exact: true }}>
                  <CircleAlert size={16} aria-hidden="true" />
                  Needs attention
                  {snapshot && (
                    <span
                      className="nav-count"
                      aria-label={`${plural(attentionCount, "target")} ${attentionCount === 1 ? "needs" : "need"} attention`}
                    >
                      {attentionCount}
                    </span>
                  )}
                </Link>
                <Link to="/pc">
                  <Monitor size={16} aria-hidden="true" />
                  This PC
                </Link>
                <Link to="/projects">
                  <Folder size={16} aria-hidden="true" />
                  Projects
                  {snapshot && <span className="nav-count">{snapshot.projects.length}</span>}
                </Link>
                <Link to="/find">
                  <Search size={16} aria-hidden="true" />
                  Find everywhere
                </Link>
                <Link to="/service">
                  <Timer size={16} aria-hidden="true" />
                  Background service
                </Link>
              </nav>
              {application && application.computers.length > 0 && (
                <>
                  <p className="nav-heading eyebrow">Connected PCs</p>
                  <nav aria-label="Connected computers">
                    {application.computers.map((computer) => {
                      const status = computerStatus(computer);
                      return (
                        <Link
                          key={computer.id}
                          to="/computers/$computerId"
                          params={{ computerId: computer.id }}
                        >
                          <Monitor size={16} aria-hidden />
                          <span className="nav-label">{computer.label}</span>
                          {status.tone !== "connected" && (
                            <span className="nav-status" data-tone={status.tone}>
                              {status.label}
                            </span>
                          )}
                        </Link>
                      );
                    })}
                  </nav>
                </>
              )}
              <p className="sidebar-note muted">
                Scans collect evidence. You decide when to update your software.
              </p>
            </>
          )}
        </div>
        <div className="sidebar-footer">
          <Link to="/service" className="service-link">
            <span
              className={`status-dot ${connection === "connected" ? "" : "unknown"}`}
              aria-hidden="true"
            />
            {serviceText}
          </Link>
          <UtilityControls />
          <p className="sidebar-version">
            Versionstead <span>Local workspace</span>
          </p>
        </div>
      </aside>
      <div className="workspace" inert={covered}>
        <main id="content" className="content" {...workspaceAreaProps("content", 2)}>
          <ConnectionNotice />
          <LostConnectionsNotice />
          <div className="page">
            <RenderErrorBoundary resetKey={location.pathname}>
              <Outlet />
            </RenderErrorBoundary>
          </div>
        </main>
      </div>
    </div>
  );
}

function Shell() {
  // Secondary route pages are separate chunks. Fetch them once the shell is up, while whatever
  // served the shell still answers, so every page opens even after monitoring stops.
  useEffect(() => {
    void ThisPcPage.preload?.();
    void ProjectsPage.preload?.();
    void ServicePage.preload?.();
    void SettingsPage.preload?.();
    void ComputerPage.preload?.();
    void FindPage.preload?.();
  }, []);
  return (
    <MonitoringProvider>
      <ApplicationProvider>
        <AppearanceProvider>
          <SharedTooltipProvider>
            <Toaster>
              <WorkspaceChromeProvider>
                <InAppNotifications />
                <Shortcuts />
                <ShellContent />
              </WorkspaceChromeProvider>
            </Toaster>
          </SharedTooltipProvider>
        </AppearanceProvider>
      </ApplicationProvider>
    </MonitoringProvider>
  );
}

function Shortcuts() {
  const { focusSettingsSearch } = useWorkspaceChrome();
  const { bindings } = useAppearance();
  const { snapshot, connection, pending, refresh, mutate } = useMonitoring();
  const { refresh: refreshApplication, snapshot: application } = useApplication();
  const navigate = useNavigate();
  const { history } = useRouter();
  // The command palette, or the dialog one of its actions opened.
  const [overlay, setOverlay] = useState<"palette" | "add-project" | "export" | null>(null);
  const [droppedFolder, setDroppedFolder] = useState("");
  useDroppedFolder((path) => {
    setDroppedFolder(path);
    setOverlay("add-project");
  });
  const focusControllerRef = useRef<ReturnType<typeof createWorkspaceFocusController> | null>(null);
  useEffect(() => {
    const controller = createWorkspaceFocusController(document);
    focusControllerRef.current = controller;
    return () => {
      controller.dispose();
      focusControllerRef.current = null;
    };
  }, []);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || hasOpenModal()) return;
      // F6 / Shift+F6 cycles focus across visible workspace landmarks (titlebar, sidebar, content),
      // yielding to Base UI's ToastViewport F6 focus shortcut whenever a toast is visible.
      if (event.key === "F6" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (document.querySelector('[data-slot="toast"]') !== null) return;
        if (focusControllerRef.current?.cycle(event.shiftKey ? -1 : 1)) {
          event.preventDefault();
        }
        return;
      }
      const chord = keyChord(event, isMac());
      const command = commands.find((c) => chord && bindings[c.id] === chord)?.id;
      if (!command) return;
      // Typing fields keep their keys, except the palette's shortcut when it holds Ctrl, Alt, or Command.
      if (
        event.target instanceof HTMLElement &&
        event.target.closest(
          'input,textarea,select,[contenteditable="true"],[role="textbox"],[role="combobox"]',
        ) &&
        !(command === "palette" && hasCommandModifier(bindings.palette))
      )
        return;
      event.preventDefault();
      if (command === "palette") {
        setOverlay("palette");
        return;
      }
      const destinations = {
        settings: "/settings/general",
        attention: "/",
        pc: "/pc",
        projects: "/projects",
        service: "/service",
      } as const;
      if (command in destinations) {
        void navigate({ to: destinations[command as keyof typeof destinations] });
        return;
      }
      if (command === "search") {
        const search = document.querySelector<HTMLInputElement>(
          '#settings-search, #content input[type="search"]',
        );
        if (search?.id === "settings-search") focusSettingsSearch();
        else search?.focus();
        return;
      }
      if (command === "undo") {
        undoLast();
        return;
      }
      if (command === "back" || command === "forward") {
        // The app's first page has nothing before it; in a browser, Back there would leave the app.
        if (command === "forward") history.forward();
        else if (history.canGoBack()) history.back();
        return;
      }
      if (command === "refresh") {
        void refresh();
        void refreshApplication();
        return;
      }
      if (connection !== "connected") return;
      // Each shortcut waits only for its own action, the same one its button waits for.
      const scan = actionKeys.scan("all");
      const pause = actionKeys.setting("paused");
      if (command === "scan" && !pending.has(scan))
        void mutate(
          "/api/scans",
          { target: "all" },
          decodeAcceptedResponse,
          "Read-only scans requested.",
          "POST",
          { key: scan },
        );
      if (command === "pause" && snapshot && !pending.has(pause))
        void mutate(
          "/api/settings",
          { paused: !snapshot.settings.paused },
          decodeMonitoringSettings,
          snapshot.settings.paused ? "Scheduled scans resumed." : "Scheduled scans paused.",
          "PATCH",
          { key: pause },
        );
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    bindings,
    history,
    snapshot,
    connection,
    pending,
    refresh,
    refreshApplication,
    mutate,
    navigate,
    focusSettingsSearch,
  ]);
  const close = () => {
    setOverlay(null);
    setDroppedFolder("");
  };
  if (overlay === "palette")
    return <CommandPalette close={close} open={setOverlay} computers={application?.computers} />;
  if (overlay === "add-project")
    return (
      <AddProjectDialog
        close={close}
        added={(id) => void navigate({ to: "/projects", search: { project: id } })}
        initialPath={droppedFolder}
      />
    );
  if (overlay === "export") return <ExportDialog initialScope={{ kind: "all" }} close={close} />;
  return null;
}

const sectionIcons = {
  Scanning: Timer,
  Notifications: Bell,
  Projects: FolderCog,
  "Source control": GitBranch,
  Connections: Link2,
  General: Settings2,
  Appearance: Palette,
  Keybindings: Keyboard,
};
const sections = settingsSections.map((section) => ({
  ...section,
  icon: sectionIcons[section.label],
}));

function SettingsNavigation() {
  const { back, dismissSidebar } = useWorkspaceChrome();
  const { bindings } = useAppearance();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const results = searchSettings(query, desktopSettingRows());
  const selected = Math.min(active, Math.max(0, results.length - 1));
  const choose = (result: (typeof results)[number]) => {
    setQuery("");
    dismissSidebar();
    void navigate({ to: result.path, hash: result.target ?? "" });
  };
  return (
    <>
      <Button variant="ghost" className="settings-back" onClick={back}>
        <ArrowLeft size={15} aria-hidden />
        Back to workspace
      </Button>
      <div className="settings-search">
        <Search size={14} aria-hidden />
        <Input
          id="settings-search"
          type="search"
          aria-label="Search settings"
          placeholder="Search settings…"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={query.trim().length > 0}
          aria-controls="settings-search-results"
          aria-activedescendant={results.length ? `settings-result-${selected}` : undefined}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && results.length) {
              event.preventDefault();
              setActive(
                (selected + (event.key === "ArrowDown" ? 1 : results.length - 1)) % results.length,
              );
            } else if (event.key === "Enter" && results[selected]) {
              event.preventDefault();
              choose(results[selected]);
            }
          }}
        />
        {!query && bindings.search === "/" && <kbd aria-hidden>/</kbd>}
      </div>
      {query.trim() ? (
        <div
          className="settings-search-results"
          id="settings-search-results"
          role="listbox"
          aria-label="Matching settings"
        >
          {results.map((result, index) => (
            <button
              type="button"
              key={result.id}
              id={`settings-result-${index}`}
              role="option"
              aria-selected={index === selected}
              onClick={() => choose(result)}
            >
              <span>{result.label}</span>
              <small>{sections.find((section) => section.path === result.path)!.label}</small>
            </button>
          ))}
          {!results.length && (
            <p className="muted small" role="status">
              No matching settings
            </p>
          )}
        </div>
      ) : (
        <nav aria-label="Settings navigation" className="settings-nav">
          {[...new Set(sections.map((section) => section.group))].map((group) => (
            <div role="group" aria-label={group} key={group}>
              <p className="nav-heading eyebrow" aria-hidden>
                {group}
              </p>
              {sections
                .filter((section) => section.group === group)
                .map(({ path, label, icon: Icon }) => (
                  <Link key={path} to={path}>
                    <Icon size={16} aria-hidden />
                    {label}
                  </Link>
                ))}
            </div>
          ))}
        </nav>
      )}
    </>
  );
}
function RestoreDeviceDefaults() {
  const [open, setOpen] = useState(false);
  const {
    theme,
    compact,
    reducedMotion,
    bindings,
    appearance,
    themeHalves,
    themes,
    restoreDeviceDefaults,
  } = useAppearance();
  const { savedCollapsed, setSavedCollapsed, sidebarWidth, setSidebarWidth } = useWorkspaceChrome();
  const changed =
    savedCollapsed ||
    sidebarWidth !== sidebarWidths.default ||
    theme !== "system" ||
    compact ||
    reducedMotion ||
    JSON.stringify(appearance) !== JSON.stringify(defaultAppearance) ||
    commands.some((command) => bindings[command.id] !== defaultBindings[command.id]) ||
    JSON.stringify(themeHalves) !== JSON.stringify(readThemeHalves(null, themes));
  return (
    <>
      <Button
        variant="ghost"
        size="compact"
        className="restore-device-defaults"
        aria-label="Restore device defaults"
        disabled={!changed}
        onClick={() => setOpen(true)}
      >
        <RotateCcw size={13} aria-hidden />
        <span>Restore device defaults</span>
      </Button>
      {open && (
        <Dialog
          title="Restore device defaults?"
          description="Reset appearance, keyboard shortcuts, and sidebar visibility and width on this device. Custom themes, monitoring schedules, projects, and connections are kept."
          onClose={() => setOpen(false)}
        >
          <div className="dialog-actions">
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                restoreDeviceDefaults();
                setSavedCollapsed(false);
                setSidebarWidth(sidebarWidths.default);
                setOpen(false);
                toast.add({
                  id: "action-feedback",
                  title: "Device defaults restored.",
                  type: "success",
                });
              }}
            >
              Restore defaults
            </Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function UtilityControls() {
  const { snapshot, change } = useApplication();
  const { pending, connection, snapshot: monitoring } = useMonitoring();
  const packaged = monitoring?.runtime.packaged === true;
  const [open, setOpen] = useState(false);
  const checkForUpdate = () => {
    void change("update", {}, "Versionstead release check finished.", "POST", {
      key: actionKeys.update,
    });
  };
  const update = snapshot?.update;
  // As the button below does: a release not yet looked for is looked for on opening.
  useUpdatesRequested(() => {
    setOpen(true);
    if (update?.status === "idle") checkForUpdate();
  });
  const available = offersAppUpdate(update);
  const bridge = useAppUpdateState();
  // The coordinator's own release check still drives idle; a supported updater replaces the manual steps.
  const appUpdate =
    bridge.state && showsAppUpdater(bridge.state.status, available) ? bridge.state : null;
  const downloading = appUpdate?.status === "downloading";
  const readyToInstall = appUpdate?.status === "downloaded";
  const prevUpdateStatus = useRef<AppUpdateState["status"] | null>(null);
  useEffect(() => {
    const status = appUpdate?.status ?? null;
    if (status === prevUpdateStatus.current) return;
    prevUpdateStatus.current = status;
    if (appUpdate?.status === "downloading") {
      announce("Downloading Versionstead update.", "app-update");
    } else if (appUpdate?.status === "downloaded") {
      announce(`Versionstead ${appUpdate.version} is ready to install.`, "app-update");
    }
  }, [appUpdate]);
  const everything = useUpdateEverything({ open, show: () => setOpen(true), bridge });
  const highlightUpdate = available || downloading || readyToInstall;
  // An Update everything run goes on behind a closed drawer and on any page, so it is said here.
  const updatingPcs = everything.activeCount;
  const updateTooltip = updatingPcs
    ? `Updating ${plural(updatingPcs, "PC")}. Open to see the progress.`
    : readyToInstall
      ? `Versionstead ${appUpdate.version} ready to install`
      : downloading
        ? appUpdateProgress(appUpdate)
        : available
          ? `Versionstead ${update?.latestVersion} available`
          : "Versionstead updates";
  return (
    <>
      <div className="sidebar-utilities">
        <SharedTooltip content="Settings">
          <Link to="/settings/general" className="utility-button" aria-label="Settings">
            <Settings2 size={17} aria-hidden />
          </Link>
        </SharedTooltip>
        <SharedTooltip content={updateTooltip}>
          <Button
            variant="ghost"
            className={`utility-button ${highlightUpdate ? "update-available" : ""}`}
            aria-label={updateTooltip}
            onClick={() => {
              setOpen(true);
              if (update?.status === "idle") checkForUpdate();
            }}
          >
            {update?.status === "checking" || updatingPcs > 0 ? (
              <RefreshCw size={17} className="update-checking" aria-hidden />
            ) : (
              <Download size={17} aria-hidden />
            )}
            {highlightUpdate && <span className="update-indicator" />}
          </Button>
        </SharedTooltip>
        {updatingPcs > 0 ? (
          <button type="button" className="text-link small" onClick={() => setOpen(true)}>
            Updating…
          </button>
        ) : downloading ? (
          <span className="muted small">{Math.round(appUpdate.percent)}%</span>
        ) : readyToInstall ? (
          <button type="button" className="text-link small" onClick={() => setOpen(true)}>
            Restart to update
          </button>
        ) : (
          update && <span className="muted small">v{update.currentVersion}</span>
        )}
      </div>
      {open && (
        <UpdateDrawer
          update={update}
          packaged={packaged}
          platform={monitoring?.runtime.platform ?? ""}
          checkDisabled={pending.has(actionKeys.update) || connection !== "connected"}
          onCheck={checkForUpdate}
          onClose={() => {
            setOpen(false);
            everything.close();
          }}
          bridge={bridge}
          locked={everything.active}
          onSkip={(skippedAppVersion) =>
            void change(
              "preferences",
              { skippedAppVersion },
              skippedAppVersion
                ? `Versionstead ${skippedAppVersion} skipped.`
                : "The skipped release is offered again.",
              "PATCH",
              { key: actionKeys.preference("skippedAppVersion") },
            )
          }
        >
          <UpdateEverythingPanel run={everything} />
        </UpdateDrawer>
      )}
    </>
  );
}

// Secondary route pages load outside the main bundle, fetched once the shell has rendered.
const ThisPcPage = lazyRouteComponent(() => import("./pages/this-pc-page"), "ThisPc");
const ProjectsPage = lazyRouteComponent(() => import("./pages/projects-page"), "Projects");
const ServicePage = lazyRouteComponent(() => import("./pages/service-page"), "Service");
const WelcomePage = lazyRouteComponent(() => import("./pages/welcome-page"), "Welcome");
const SettingsPage = lazyRouteComponent(() => import("./settings"), "SettingsPage");
const ComputerPage = lazyRouteComponent(() => import("./pages/computer-page"), "ComputerPage");
const FindPage = lazyRouteComponent(() => import("./pages/find-page"), "FindPage");

const rootRoute = createRootRoute({
  component: Shell,
  errorComponent: RootRouteErrorView,
  notFoundComponent: () => (
    <section>
      <h1>Page not found</h1>
      <p className="muted">This page does not exist in your workspace.</p>
      <Link to="/" className="text-link">
        Return to needs attention
      </Link>
    </section>
  ),
});
const attentionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: attentionSearch,
  component: Attention,
});
const pcRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pc",
  // A link to one installation (the command palette) opens its evidence sheet.
  validateSearch: (search: Record<string, unknown>): { item?: string } =>
    typeof search.item === "string" && search.item.length <= 500 ? { item: search.item } : {},
  component: ThisPcPage,
});
const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects",
  // A link to one project, or one of its dependencies, shows it and opens the evidence sheet.
  validateSearch: (search: Record<string, unknown>): { project?: string; dependency?: string } =>
    typeof search.project === "string" && search.project.length <= 100
      ? {
          project: search.project,
          ...(typeof search.dependency === "string" && search.dependency.length <= 500
            ? { dependency: search.dependency }
            : {}),
        }
      : {},
  component: ProjectsPage,
});
const serviceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/service",
  component: ServicePage,
});
const welcomeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/welcome",
  component: WelcomePage,
});
const generalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/general",
  component: SettingsPage,
});
const scanningRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/scanning",
  component: SettingsPage,
});
const notificationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/notifications",
  component: SettingsPage,
});
const appearanceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/appearance",
  component: SettingsPage,
});
const keybindingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/keybindings",
  component: SettingsPage,
});
const sourceControlRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/source-control",
  component: SettingsPage,
});
const connectionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/connections",
  component: SettingsPage,
});
const projectSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/project",
  validateSearch: (
    search: Record<string, unknown>,
  ): { project?: string; environment?: string } => ({
    ...(typeof search.project === "string" && search.project.length <= 250
      ? { project: search.project }
      : {}),
    ...(typeof search.environment === "string" && search.environment.length <= 100
      ? { environment: search.environment }
      : {}),
  }),
  component: SettingsPage,
});
const computerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/computers/$computerId",
  component: ComputerPage,
});
const findRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/find",
  // A package's menu, an advisory, or the palette brings the text to look for; the address parses a
  // bare number as one.
  validateSearch: (search: Record<string, unknown>): { q?: string } => {
    const q = typeof search.q === "number" ? String(search.q) : search.q;
    return typeof q === "string" && q.length <= 200 ? { q } : {};
  },
  component: FindPage,
});
export const router = createRouter({
  defaultPreload: "intent",
  routeTree: rootRoute.addChildren([
    attentionRoute,
    pcRoute,
    projectsRoute,
    findRoute,
    serviceRoute,
    welcomeRoute,
    scanningRoute,
    notificationsRoute,
    generalRoute,
    appearanceRoute,
    keybindingsRoute,
    sourceControlRoute,
    connectionsRoute,
    projectSettingsRoute,
    computerRoute,
  ]),
});
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
