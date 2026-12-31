import type { Scope } from "../client/commands";
import type { Can, View } from "../generated/api";

/** What the window shows before anyone has chosen anything. */
export const EMPTY_VIEW: View = {
  sidebar: { view: "offline", open: true },
  viewers: {},
  overlays: { objectDetails: true, laneNames: true },
};

/** A view change the window has applied and numbered, which the backend has not settled yet. */
export interface Pending {
  seq: number;
  view: View;
}

/**
 * What the window shows. The latest change this window made that the backend has not settled (`seq > viewsDone`)
 * wins, so a click never waits for the backend, and a refusal advances `viewsDone` so the change stops winning.
 * Otherwise the backend's own: the presenter's view while following, the seat's own while exploring. The overlays are
 * always the backend's: only their own command changes them, so a change waiting never carries or reverts them.
 */
export function shownView(authoritative: View | undefined, pending: Pending | null): View {
  const backend = authoritative ?? EMPTY_VIEW;
  return pending ? { ...pending.view, overlays: backend.overlays } : backend;
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * `next` with every part that equals the same part of `previous` replaced by it, so parts keep their identity
 * while they do not change and a component reading one of them does not render for another's change.
 */
export function shareView(previous: View, next: View): View {
  const viewers = Object.fromEntries(
    Object.entries(next.viewers).map(([id, viewer]) => {
      const before = previous.viewers[Number(id)];
      return [id, same(before, viewer) ? before : viewer];
    }),
  ) as View["viewers"];
  const sameViewers =
    Object.keys(viewers).length === Object.keys(previous.viewers).length &&
    Object.entries(viewers).every(([id, viewer]) => previous.viewers[Number(id)] === viewer);
  return {
    sidebar: same(previous.sidebar, next.sidebar) ? previous.sidebar : next.sidebar,
    active: next.active,
    viewers: sameViewers ? previous.viewers : viewers,
    keptLanes: same(previous.keptLanes, next.keptLanes) ? previous.keptLanes : next.keptLanes,
    layout: same(previous.layout, next.layout) ? previous.layout : next.layout,
    overlays: same(previous.overlays, next.overlays) ? previous.overlays : next.overlays,
  };
}

/** The most panes a window lays out; the backend refuses a view with more. */
export const MAX_PANES = 8;

/** Why another pane cannot open. */
export const PANES_FULL = `Up to ${MAX_PANES} panes can be open`;

/** What a seat may change in `scope`; `false` before the backend has said what the seat can do. */
export function canDo(can: Can | null, scope: Scope): boolean {
  return scope === "app" || (can?.[scope] ?? false);
}
