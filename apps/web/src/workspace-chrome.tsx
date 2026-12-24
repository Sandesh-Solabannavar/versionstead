import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { workspaceHref } from "./settings-navigation";
import { hasOpenModal } from "./ui";

let mainAppHref = "/";
export const sidebarWidths = { min: 180, default: 205, max: 400 } as const;
export const clampSidebarWidth = (value: number) =>
  Math.round(Math.min(sidebarWidths.max, Math.max(sidebarWidths.min, value)));
// Below this the page needs the width more than the navigation does.
const narrowWindow = "(max-width: 900px)";
const Chrome = createContext<{
  /** Whether the sidebar is hidden now: by the saved choice, or in a narrow window until opened. */
  collapsed: boolean;
  setCollapsed: (value: boolean) => void;
  /** The choice this device keeps for wide windows. */
  savedCollapsed: boolean;
  setSavedCollapsed: (value: boolean) => void;
  /** The window is narrow, so an open sidebar covers the page instead of sitting beside it. */
  narrow: boolean;
  /** Closes a sidebar that covers the page; one beside the page stays. */
  dismissSidebar: () => void;
  sidebarWidth: number;
  setSidebarWidth: (value: number) => void;
  back: () => void;
  focusSettingsSearch: () => void;
} | null>(null);
export function WorkspaceChromeProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const href = useLocation({ select: (l) => l.href });
  const [savedCollapsed, setSavedCollapsed] = useState(() => {
    try {
      return localStorage.getItem("versionstead.sidebar-collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [narrow, setNarrow] = useState(() => matchMedia(narrowWindow).matches);
  // The address the covering sidebar was opened at, so any navigation closes it.
  const [openAt, setOpenAt] = useState<string | null>(null);
  const covering = narrow && openAt === href;
  const collapsed = narrow ? !covering : savedCollapsed;
  const setCollapsed = useCallback(
    (value: boolean) => (narrow ? setOpenAt(value ? null : href) : setSavedCollapsed(value)),
    [narrow, href],
  );
  const dismissSidebar = useCallback(() => setOpenAt(null), []);
  useEffect(() => {
    const media = matchMedia(narrowWindow);
    const update = () => {
      setNarrow(media.matches);
      setOpenAt(null);
    };
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  // A sidebar that hides itself must not take the focus with it.
  useLayoutEffect(() => {
    if (collapsed && document.activeElement?.closest("#workspace-sidebar"))
      document.querySelector<HTMLElement>('[aria-controls="workspace-sidebar"]')?.focus();
  }, [collapsed]);
  const [sidebarWidth, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem("versionstead.sidebar-width"));
      return saved ? clampSidebarWidth(saved) : sidebarWidths.default;
    } catch {
      return sidebarWidths.default;
    }
  });
  const setSidebarWidth = useCallback((value: number) => setWidth(clampSidebarWidth(value)), []);
  useEffect(() => {
    try {
      localStorage.setItem("versionstead.sidebar-width", String(sidebarWidth));
    } catch {
      /* Current session still works. */
    }
  }, [sidebarWidth]);
  const pendingSearchFocus = useRef(false);
  const focusSettingsSearch = useCallback(() => {
    if (collapsed) {
      pendingSearchFocus.current = true;
      setCollapsed(false);
    } else document.getElementById("settings-search")?.focus();
  }, [collapsed, setCollapsed]);
  useLayoutEffect(() => {
    if (!collapsed && pendingSearchFocus.current) {
      pendingSearchFocus.current = false;
      document.getElementById("settings-search")?.focus();
    }
  }, [collapsed]);
  useEffect(() => {
    const next = workspaceHref(href);
    if (next !== null) mainAppHref = next;
  }, [href]);
  useEffect(() => {
    try {
      localStorage.setItem("versionstead.sidebar-collapsed", String(savedCollapsed));
    } catch {
      /* Current session still works. */
    }
  }, [savedCollapsed]);
  const back = useCallback(() => {
    void navigate({ href: mainAppHref });
  }, [navigate]);
  useEffect(() => {
    const root = document.documentElement;
    const desktop = window.versionstead;
    if (desktop) root.dataset.desktop = desktop.platform ?? "unknown";
    const overlay = (
      navigator as Navigator & { windowControlsOverlay?: EventTarget & { visible: boolean } }
    ).windowControlsOverlay;
    const update = () => root.classList.toggle("wco", Boolean(overlay?.visible));
    update();
    overlay?.addEventListener("geometrychange", update);
    return () => {
      overlay?.removeEventListener("geometrychange", update);
      root.classList.remove("wco");
      delete root.dataset.desktop;
    };
  }, []);
  useEffect(() => {
    if (!covering && !href.startsWith("/settings/")) return;
    const escape = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.key !== "Escape" ||
        hasOpenModal() ||
        (event.target instanceof HTMLElement &&
          event.target.closest('[data-slot="toast-viewport"]')) ||
        [...document.querySelectorAll<HTMLElement>('[data-slot$="popup"]')].some(
          (popup) =>
            popup.getClientRects().length > 0 && getComputedStyle(popup).visibility !== "hidden",
        )
      )
        return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest('input,textarea,select,[contenteditable="true"]') &&
        event.target.id !== "settings-search"
      )
        return;
      event.preventDefault();
      if (covering) dismissSidebar();
      else back();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [href, back, covering, dismissSidebar]);
  const value = useMemo(
    () => ({
      collapsed,
      setCollapsed,
      savedCollapsed,
      setSavedCollapsed,
      narrow,
      dismissSidebar,
      sidebarWidth,
      setSidebarWidth,
      back,
      focusSettingsSearch,
    }),
    [
      collapsed,
      setCollapsed,
      savedCollapsed,
      narrow,
      dismissSidebar,
      sidebarWidth,
      setSidebarWidth,
      back,
      focusSettingsSearch,
    ],
  );
  return <Chrome value={value}>{children}</Chrome>;
}
export function useWorkspaceChrome() {
  const value = useContext(Chrome);
  if (!value) throw new Error("Workspace chrome provider is missing.");
  return value;
}
