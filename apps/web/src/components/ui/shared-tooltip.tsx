import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { Tooltip, TooltipPopup } from "./tooltip";

// Base UI's tooltip cadence: wait briefly on first hover, reopen immediately while moving across controls.
const OPEN_DELAY_MS = 500;
const REOPEN_WINDOW_MS = 350;
const CLOSE_GRACE_MS = 80;

interface SharedTooltipContent {
  readonly content: ReactNode;
  readonly side?: "top" | "bottom" | "left" | "right" | undefined;
  readonly align?: "start" | "center" | "end" | undefined;
  readonly sideOffset?: number | undefined;
  readonly variant?: "default" | "glass" | "code" | undefined;
  readonly className?: string | undefined;
}

interface SharedTooltipState extends SharedTooltipContent {
  readonly anchor: HTMLElement;
  readonly open: boolean;
}

interface SharedTooltipApi {
  hover(anchor: HTMLElement, content: SharedTooltipContent): void;
  focus(anchor: HTMLElement, content: SharedTooltipContent): void;
  leave(anchor: HTMLElement): void;
  dismiss(anchor: HTMLElement): void;
  release(anchor: HTMLElement): void;
}

function setAriaDescribedBy(element: HTMLElement, id: string, present: boolean) {
  const tokens = (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  const next = present
    ? tokens.includes(id)
      ? tokens
      : [...tokens, id]
    : tokens.filter((token) => token !== id);
  if (next.length > 0) element.setAttribute("aria-describedby", next.join(" "));
  else element.removeAttribute("aria-describedby");
}

const SharedTooltipContext = createContext<SharedTooltipApi | null>(null);

/**
 * Single Base UI tooltip shared by any number of triggers across tables and toolbars so large
 * lists mount O(1) tooltip portals instead of one per row.
 */
export function SharedTooltipProvider({ children }: { children: ReactNode }) {
  const popupId = useId();
  const [state, setState] = useState<SharedTooltipState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const current = useRef<SharedTooltipState | null>(null);
  const pendingAnchor = useRef<HTMLElement | null>(null);
  const lastClosedAt = useRef(0);

  const commit = (next: SharedTooltipState | null) => {
    current.current = next;
    setState(next);
  };
  const [api] = useState<SharedTooltipApi>(() => {
    const clearTimer = () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      pendingAnchor.current = null;
    };
    const show = (anchor: HTMLElement, spec: SharedTooltipContent, immediate: boolean) => {
      clearTimer();
      const next: SharedTooltipState = { ...spec, anchor, open: true };
      const open = current.current?.open === true;
      const reopen = performance.now() - lastClosedAt.current < REOPEN_WINDOW_MS;
      if (immediate || open || reopen) {
        commit(next);
        return;
      }
      pendingAnchor.current = anchor;
      timer.current = setTimeout(() => {
        pendingAnchor.current = null;
        if (anchor.isConnected) commit(next);
      }, OPEN_DELAY_MS);
    };
    const close = (anchor: HTMLElement, immediate: boolean) => {
      if (pendingAnchor.current === anchor) {
        clearTimer();
        return;
      }
      if (current.current?.anchor !== anchor || !current.current.open) return;
      clearTimer();
      if (immediate) {
        lastClosedAt.current = performance.now();
        commit({ ...current.current, open: false });
        return;
      }
      timer.current = setTimeout(() => {
        if (current.current?.anchor === anchor && current.current.open) {
          lastClosedAt.current = performance.now();
          commit({ ...current.current, open: false });
        }
      }, CLOSE_GRACE_MS);
    };
    return {
      hover(anchor, spec) {
        show(anchor, spec, false);
      },
      focus(anchor, spec) {
        show(anchor, spec, true);
      },
      leave(anchor) {
        close(anchor, false);
      },
      dismiss(anchor) {
        close(anchor, true);
      },
      release(anchor) {
        if (pendingAnchor.current === anchor) clearTimer();
        if (current.current?.anchor === anchor) {
          clearTimer();
          commit(null);
        }
      },
    };
  });

  useEffect(() => {
    const anchor = state?.open ? state.anchor : null;
    if (!anchor) return;
    setAriaDescribedBy(anchor, popupId, true);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") api.dismiss(anchor);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      setAriaDescribedBy(anchor, popupId, false);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [state?.anchor, state?.open, popupId, api]);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      pendingAnchor.current = null;
    },
    [],
  );

  // Native showModal() dialogs live in the browser top layer; portaling into an ancestor <dialog open>
  // keeps shared tooltips visible above modal dialogs instead of behind the backdrop.
  const portalContainer = state?.anchor.isConnected
    ? (state.anchor.closest<HTMLElement>("dialog[open]") ?? undefined)
    : undefined;

  return (
    <SharedTooltipContext value={api}>
      {children}
      {state && state.anchor.isConnected && (
        <Tooltip open={state.open}>
          <TooltipPopup
            id={popupId}
            anchor={state.anchor}
            {...(portalContainer ? { container: portalContainer } : {})}
            {...(state.side ? { side: state.side } : {})}
            {...(state.align ? { align: state.align } : {})}
            {...(state.sideOffset !== undefined ? { sideOffset: state.sideOffset } : {})}
            {...(state.variant ? { variant: state.variant } : {})}
            {...(state.className ? { className: state.className } : {})}
          >
            {state.content}
          </TooltipPopup>
        </Tooltip>
      )}
    </SharedTooltipContext>
  );
}

type TriggerHandlers = {
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
};

/**
 * Attaches the shared tooltip to a single child element. When `content` is empty/null or no
 * `SharedTooltipProvider` is mounted (such as in isolated component tests), renders `children` as-is.
 */
export function SharedTooltip({
  content,
  side = "top",
  align = "center",
  sideOffset = 4,
  variant = "default",
  className,
  children,
}: {
  content: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  variant?: "default" | "glass" | "code";
  className?: string;
  children: ReactElement<TriggerHandlers>;
}) {
  const api = useContext(SharedTooltipContext);
  const [trackedAnchor, setTrackedAnchor] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (!trackedAnchor || !api) return;
    return () => {
      api.release(trackedAnchor);
    };
  }, [api, trackedAnchor]);

  if (
    !api ||
    content === null ||
    content === undefined ||
    content === "" ||
    !isValidElement(children)
  ) {
    return children;
  }

  const spec: SharedTooltipContent = { content, side, align, sideOffset, variant, className };
  const props = children.props;

  return cloneElement(children, {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      props.onPointerEnter?.(event);
      if (event.pointerType === "touch") return;
      setTrackedAnchor(event.currentTarget);
      api.hover(event.currentTarget, spec);
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      props.onPointerLeave?.(event);
      api.leave(event.currentTarget);
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      props.onPointerDown?.(event);
      api.dismiss(event.currentTarget);
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      props.onFocus?.(event);
      if (!event.currentTarget.matches(":focus-visible")) return;
      setTrackedAnchor(event.currentTarget);
      api.focus(event.currentTarget, spec);
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      props.onBlur?.(event);
      api.dismiss(event.currentTarget);
    },
  });
}
