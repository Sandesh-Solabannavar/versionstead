const AREA_SELECTOR = "[data-workspace-area]";
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

/** Marks a top-level landmark as one stop in the F6 / Shift+F6 workspace focus cycle. */
export function workspaceAreaProps(name: string, order: number) {
  return {
    "data-workspace-area": name,
    "data-workspace-order": order,
    tabIndex: -1,
  } as const;
}

export interface OrderedArea {
  readonly name: string;
  readonly order: number;
}

/** Chooses the next (or previous) landmark in `areas` by ascending `order`, wrapping around. */
export function nextWorkspaceArea<T extends OrderedArea>(
  areas: readonly T[],
  currentName: string | undefined,
  direction: 1 | -1,
): T | null {
  if (areas.length === 0) return null;
  const sorted = [...areas].sort((a, b) => a.order - b.order);
  const index = currentName ? sorted.findIndex((area) => area.name === currentName) : -1;
  if (index === -1) return direction === 1 ? sorted[0]! : sorted.at(-1)!;
  return sorted[(index + direction + sorted.length) % sorted.length]!;
}

/**
 * Picks the neighboring item id to receive focus after `removedIndex` leaves a list: the item now
 * sitting at `removedIndex` (the next row), or the previous row if the last row was removed.
 */
export function neighborAfterRemoval<T>(remaining: readonly T[], removedIndex: number): T | null {
  if (remaining.length === 0) return null;
  const target = Math.max(0, Math.min(removedIndex, remaining.length - 1));
  return remaining[target] ?? null;
}

function isAreaVisible(element: HTMLElement): boolean {
  if (
    !element.isConnected ||
    element.closest(
      '[hidden], [inert], [aria-hidden="true"], [data-sidebar-collapsed="true"] > aside',
    )
  ) {
    return false;
  }
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return element.getClientRects().length > 0;
}

/**
 * Tracks per-area keyboard focus and provides F6 / Shift+F6 landmark cycling between visible
 * workspace regions (titlebar, sidebar, main content).
 */
export function createWorkspaceFocusController(doc: Document) {
  const lastFocused = new Map<string, HTMLElement>();
  let lastArea: string | undefined;

  const remember = (event: FocusEvent) => {
    if (!(event.target instanceof HTMLElement)) return;
    const area = event.target.closest<HTMLElement>(AREA_SELECTOR);
    const name = area?.dataset.workspaceArea;
    if (!area || !name) return;
    lastArea = name;
    lastFocused.set(name, event.target);
  };
  doc.addEventListener("focusin", remember);

  const focusArea = (area: HTMLElement): boolean => {
    const name = area.dataset.workspaceArea;
    const previous = name ? lastFocused.get(name) : undefined;
    const usable = (el: HTMLElement | undefined | null): el is HTMLElement =>
      Boolean(
        el && el.isConnected && area.contains(el) && !el.matches(":disabled") && isAreaVisible(el),
      );
    const currentNav = area.querySelector<HTMLElement>('a[aria-current="page"]');
    const firstFocusable = Array.from(area.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
      usable,
    );
    const candidates = [
      usable(previous) && previous !== area ? previous : undefined,
      usable(currentNav) ? currentNav : undefined,
      firstFocusable,
      area,
    ];
    for (const target of candidates) {
      if (!target) continue;
      target.focus({ preventScroll: true });
      if (
        doc.activeElement === target ||
        (doc.activeElement && target.contains(doc.activeElement))
      ) {
        return true;
      }
    }
    return false;
  };

  return {
    cycle(direction: 1 | -1): boolean {
      const areas = Array.from(doc.querySelectorAll<HTMLElement>(AREA_SELECTOR))
        .filter(isAreaVisible)
        .map((element) => ({
          element,
          name: element.dataset.workspaceArea ?? "",
          order: Number(element.dataset.workspaceOrder ?? 0),
        }))
        .filter((item) => item.name.length > 0);
      const activeArea =
        doc.activeElement?.closest<HTMLElement>(AREA_SELECTOR)?.dataset.workspaceArea;
      const target = nextWorkspaceArea(areas, activeArea ?? lastArea, direction);
      if (!target) return false;
      return focusArea(target.element);
    },
    dispose() {
      doc.removeEventListener("focusin", remember);
      lastFocused.clear();
    },
  };
}

/**
 * Whether focus recovery may safely move focus after `removedId` leaves a list: only when focus
 * fell to body/#content, was detached with the removed row, or is still inside that row. Never
 * steals focus if the user already moved into another control (such as the search box).
 */
export function shouldRecoverRowFocus(
  doc: Pick<Document, "activeElement" | "body">,
  removedId: string,
  attr = "data-finding-row",
): boolean {
  const active = doc.activeElement;
  if (!active || active === doc.body) return true;
  if ("isConnected" in active && active.isConnected === false) return true;
  if ("id" in active && active.id === "content") return true;
  if (typeof active.closest === "function") {
    const row = active.closest<HTMLElement>(`[${attr}]`);
    if (row?.getAttribute(attr) === removedId) return true;
  }
  return false;
}

/**
 * Moves focus to the neighboring finding row after the focused finding is snoozed, ignored, or
 * unsnoozed, instead of dropping focus to document.body or jumping to the top of #content.
 */
export function focusNeighborRow(
  container: ParentNode | null,
  remainingIds: readonly string[],
  removedIndex: number,
  removedId?: string,
  attr = "data-finding-row",
) {
  if (removedId !== undefined && !shouldRecoverRowFocus(document, removedId, attr)) return;
  const nextId = neighborAfterRemoval(remainingIds, removedIndex);
  if (container && nextId) {
    const selector = `[${attr}="${CSS.escape(nextId)}"]`;
    const row = container.querySelector<HTMLElement>(selector);
    const control = row?.querySelector<HTMLElement>(
      'button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
    );
    if (control) {
      control.focus({ preventScroll: true });
      return;
    }
    if (row) {
      row.focus({ preventScroll: true });
      return;
    }
  }
  document.getElementById("content")?.focus({ preventScroll: true });
}
