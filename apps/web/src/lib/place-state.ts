import { useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";

const read = (key: string): unknown => {
  try {
    const saved = sessionStorage.getItem(key);
    return saved === null ? undefined : JSON.parse(saved);
  } catch {
    return undefined;
  }
};

/**
 * useState that survives a reload and Back: the value is kept for this history entry in
 * sessionStorage, the way a browser keeps scroll position. A page reached by a link is a new entry
 * and starts at `initial`; a page that navigates to itself (a tab in the address) carries the
 * value along. `name` must be unique among the states on one page.
 */
export function usePlaceState<T>(name: string, initial: T): [T, (value: T) => void] {
  const entry = useRouterState({ select: (state) => state.location.state.key });
  // The address changes before the page does. Until the new page is up, a page that is about to
  // leave keeps its own entry, so it neither shows nor overwrites what belongs to the next one.
  const settled = useRouterState({
    select: (state) => state.resolvedLocation?.state.key === state.location.state.key,
  });
  const [held, setHeld] = useState(() => {
    const key = `place:${entry}:${name}`;
    const saved = read(key);
    return { key, value: saved === undefined ? initial : (saved as T) };
  });
  const key = settled ? `place:${entry}:${name}` : held.key;
  let { value } = held;
  if (held.key !== key) {
    // Back or Forward to an entry that has a saved value shows it; a new entry keeps the current one.
    const saved = read(key);
    if (saved !== undefined) value = saved as T;
    setHeld({ key, value });
  }
  useEffect(() => {
    // ponytail: entries are never pruned within a window's session (a few short strings per page
    // visit); prune the oldest if a session that stays open for weeks nears the storage quota
    try {
      sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // A full or blocked store only loses the place.
    }
  }, [key, value]);
  // Stable while the entry is, so memoized rows that receive it are not redrawn on every poll.
  const set = useCallback((next: T) => setHeld({ key, value: next }), [key]);
  return [value, set];
}
