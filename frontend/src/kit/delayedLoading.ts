import { useEffect, useState } from "react";

/**
 * How long a pending state must last before "Loading…" appears, in milliseconds.
 * Absorbs fast local round-trips so frame stepping, playback, and navigation do not flicker,
 * while still showing progress when the backend is slow.
 */
export const LOADING_DELAY_MS = 150;

/**
 * Delays showing a loading indicator until `loading` has stayed true for `delayMs`.
 * Staying true across re-renders (such as consecutive frames during slow playback) does not reset
 * the timer; changing `resetKey` (such as switching to another object or search) starts a fresh
 * grace window.
 */
export function useDelayedLoading(
  loading: boolean,
  delayMs = LOADING_DELAY_MS,
  resetKey?: string,
): boolean {
  const [shown, setShown] = useState(false);
  const [prevKey, setPrevKey] = useState(resetKey);
  if (prevKey !== resetKey) {
    setPrevKey(resetKey);
    if (shown) setShown(false);
  }
  if (!loading && shown) setShown(false);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [loading, delayMs, resetKey]);
  return loading && shown && prevKey === resetKey;
}

/**
 * Holds the last settled value for the same `scope` while `loading` is true, up to `delayMs`.
 *
 * - Settled (`!loading`, `value !== null`): records `{ scope, value }` and returns it.
 * - Non-loading empty (`!loading`, `value === null`, e.g. absent or unavailable): clears any held
 *   value immediately.
 * - Loading within `delayMs` for the same `scope`: returns the held value with `showLoading: false`
 *   so the view updates in place without unmounting or flashing "Loading…".
 * - Loading for another `scope`: clears the held value immediately (never shows another entity's
 *   data) while still suppressing "Loading…" for `delayMs`.
 * - Loading past `delayMs`: clears the held value and returns `showLoading: true` so slow replies
 *   report loading instead of displaying stale data.
 */
export function useHeldWhileLoading<T>(
  value: T | null,
  loading: boolean,
  scope: string,
  delayMs = LOADING_DELAY_MS,
): { value: T | null; showLoading: boolean } {
  const showLoading = useDelayedLoading(loading, delayMs, scope);
  const [held, setHeld] = useState<{ scope: string; value: T } | null>(() =>
    !loading && value !== null ? { scope, value } : null,
  );

  if (!loading) {
    if (value !== null) {
      if (held === null || held.scope !== scope || held.value !== value) {
        setHeld({ scope, value });
      }
    } else if (held !== null) {
      setHeld(null);
    }
    return { value, showLoading: false };
  }

  if (held !== null && (held.scope !== scope || showLoading)) {
    setHeld(null);
  }
  const kept = !showLoading && held !== null && held.scope === scope ? held.value : null;
  return { value: kept, showLoading };
}
