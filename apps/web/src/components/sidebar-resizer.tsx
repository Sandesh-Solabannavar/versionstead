import { useRef } from "react";
import { clampSidebarWidth, sidebarWidths, useWorkspaceChrome } from "../workspace-chrome";

/**
 * The sidebar's right edge. Dragging it, or Arrow keys while it has focus, sets the sidebar's width
 * on this device; a double click restores the default.
 */
export function SidebarResizer() {
  const { sidebarWidth, setSidebarWidth } = useWorkspaceChrome();
  const drag = useRef<{ x: number; width: number; shell: HTMLElement } | null>(null);
  // During a drag the width goes straight to the shell's style, so the app does not re-render per move.
  const preview = (width: number) =>
    drag.current?.shell.style.setProperty("--sidebar-width", `${clampSidebarWidth(width)}px`);
  const finish = (event: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    delete current.shell.dataset.sidebarResizing;
    // The shell's inline width is React's too, and React writes it again only when the width changes.
    const width = clampSidebarWidth(
      commit ? current.width + event.clientX - current.x : current.width,
    );
    current.shell.style.setProperty("--sidebar-width", `${width}px`);
    setSidebarWidth(width);
  };
  return (
    <div
      className="sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-controls="workspace-sidebar"
      aria-valuemin={sidebarWidths.min}
      aria-valuemax={sidebarWidths.max}
      aria-valuenow={sidebarWidth}
      tabIndex={0}
      onPointerDown={(event) => {
        const shell = event.currentTarget.closest<HTMLElement>(".app-shell");
        if (event.button !== 0 || !shell) return;
        // No preventDefault: it would suppress the double click. CSS keeps text from being selected.
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: sidebarWidth, shell };
        shell.dataset.sidebarResizing = "true";
      }}
      onPointerMove={(event) => {
        if (drag.current) preview(drag.current.width + event.clientX - drag.current.x);
      }}
      onPointerUp={(event) => finish(event, true)}
      onPointerCancel={(event) => finish(event, false)}
      onDoubleClick={() => setSidebarWidth(sidebarWidths.default)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 48 : 16;
        const next =
          event.key === "ArrowLeft"
            ? sidebarWidth - step
            : event.key === "ArrowRight"
              ? sidebarWidth + step
              : event.key === "Home"
                ? sidebarWidths.min
                : event.key === "End"
                  ? sidebarWidths.max
                  : null;
        if (next === null) return;
        event.preventDefault();
        setSidebarWidth(next);
      }}
    />
  );
}
