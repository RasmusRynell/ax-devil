import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { onModalCloseFocus } from "../kit/Dialog";

// The viewer waiting to take keyboard focus (e.g. opened from a dialog, tree, or bookmark), and mounted panes by id.
interface Request {
  viewer: number;
  seq: number;
}
let pending: Request | null = null;
let nextSeq = 1;
const mounted = new Map<number, HTMLElement>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

function notify() {
  listeners.forEach((listener) => listener());
}

function set(next: Request | null) {
  if (pending === next) return;
  pending = next;
  notify();
}

function modalOpen(): boolean {
  return document.querySelector("dialog[open]") !== null;
}

onModalCloseFocus(() => {
  if (pending === null) return false;
  const element = mounted.get(pending.viewer);
  if (element) {
    pending = null;
    element.focus({ preventScroll: true });
    notify();
  }
  // Even if the viewer is still resolving and has not mounted yet, do not hand focus back to the dialog's opener:
  // the viewer will take focus as soon as it mounts.
  return true;
});

/**
 * Asks for `viewer` to take keyboard focus as soon as it is mounted and no modal dialog is open. Replaces any earlier
 * request so the most recently opened or chosen viewer wins.
 */
export function focusViewer(viewer: number): void {
  set({ viewer, seq: nextSeq++ });
}

/** Drops any pending focus request for `viewer`, or for every viewer when omitted. */
export function dropViewerFocus(viewer?: number): void {
  if (viewer === undefined || pending?.viewer === viewer) set(null);
}

/**
 * Gives `pane` keyboard focus when it opens in front, when `focusViewer(viewer)` targets it, or as soon as a modal
 * dialog that opened it closes. Leaves focus alone when it is already inside `pane` or when a modal dialog is open.
 */
export function useViewerFocus(
  viewer: number,
  active: boolean,
  pane: RefObject<HTMLElement | null>,
): void {
  const opensInFront = useRef(active);
  const wasActive = useRef(active);
  const request = useSyncExternalStore(subscribe, () =>
    pending?.viewer === viewer ? pending : null,
  );

  useEffect(() => {
    if (!active) {
      opensInFront.current = false;
      if (pending?.viewer === viewer) set(null);
      return;
    }
    const element = pane.current;
    if (!element) return;
    mounted.set(viewer, element);
    return () => {
      if (mounted.get(viewer) === element) mounted.delete(viewer);
    };
  }, [viewer, active, pane]);

  useEffect(() => {
    const activated = active && !wasActive.current;
    wasActive.current = active;
    if (activated && pending !== null && pending.viewer !== viewer) set(null);
    const wants = request !== null || opensInFront.current;
    if (!active || !wants) return;
    opensInFront.current = false;
    if (modalOpen()) {
      // Wait for the modal dialog to close; `onModalCloseFocus` will claim focus then.
      if (pending?.viewer !== viewer) pending = { viewer, seq: nextSeq++ };
      return;
    }
    if (pending?.viewer === viewer) set(null);
    const element = pane.current;
    if (element && !element.contains(document.activeElement)) {
      element.focus({ preventScroll: true });
    }
  }, [viewer, active, request, pane]);
}
