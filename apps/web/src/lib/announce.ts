// Screen readers skip a live region that appears already filled, and moving focus cuts off
// speech in progress. Keep two pre-mounted polite regions, wait briefly for focus to settle,
// alternate regions so repeated messages are still spoken, and clear stale text so NVDA does not
// re-read old announcements when focus returns from a dialog.
export const FOCUS_SETTLE_MS = 250;
export const CLEAR_SPOKEN_AFTER_MS = 7_000;

export interface LiveRegionElement {
  className: string;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
}

export interface AnnouncerDocument<TRegion extends LiveRegionElement = LiveRegionElement> {
  body: { append(node: TRegion): void };
  createElement(tag: "div"): TRegion;
  addEventListener(type: "focusin", listener: () => void): void;
  removeEventListener(type: "focusin", listener: () => void): void;
}

export function createAnnouncer<TRegion extends LiveRegionElement = LiveRegionElement>(
  doc: AnnouncerDocument<TRegion>,
) {
  let regions: readonly [TRegion, TRegion] | null = null;
  let pending: { message: string; source: string | undefined }[] = [];
  let spokenSources: (string | undefined)[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleFlush = () => {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, FOCUS_SETTLE_MS);
  };

  const clearSpoken = () => {
    clearTimeout(clearTimer);
    spokenSources = [];
    for (const region of regions ?? []) region.textContent = "";
  };

  const flush = () => {
    if (!regions || pending.length === 0) return;
    clearSpoken();
    const [target, other] = regions;
    regions = [other, target];
    target.textContent = pending.map((entry) => entry.message).join(". ");
    spokenSources = pending.map((entry) => entry.source);
    pending = [];
    clearTimer = setTimeout(clearSpoken, CLEAR_SPOKEN_AFTER_MS);
  };

  const onFocusIn = () => {
    if (pending.length > 0) scheduleFlush();
  };

  const createRegion = () => {
    const region = doc.createElement("div");
    region.className = "sr-only";
    region.setAttribute("aria-live", "polite");
    region.setAttribute("aria-atomic", "true");
    doc.body.append(region);
    return region;
  };

  return {
    announce(message: string, source?: string) {
      if (!message.trim()) return;
      if (!regions) {
        regions = [createRegion(), createRegion()];
        doc.addEventListener("focusin", onFocusIn);
      }
      if (source !== undefined) pending = pending.filter((entry) => entry.source !== source);
      if (pending.at(-1)?.message !== message) pending.push({ message, source });
      scheduleFlush();
    },
    cancel(source: string) {
      pending = pending.filter((entry) => entry.source !== source);
      if (spokenSources.includes(source)) clearSpoken();
    },
    dispose() {
      clearTimeout(flushTimer);
      clearTimeout(clearTimer);
      pending = [];
      spokenSources = [];
      if (regions) {
        doc.removeEventListener("focusin", onFocusIn);
        regions = null;
      }
    },
  };
}

let shared: ReturnType<typeof createAnnouncer<HTMLDivElement>> | null = null;

/** Announces a status change to screen readers once focus settles; safe in non-DOM test runs. */
export function announce(message: string, source?: string) {
  if (typeof document === "undefined") return;
  shared ??= createAnnouncer<HTMLDivElement>(document);
  shared.announce(message, source);
}

/** Cancels a queued or currently spoken announcement from `source`. */
export function cancelAnnouncement(source: string) {
  shared?.cancel(source);
}
