import { useEffect, useState, type ReactNode } from "react";
import { reasonOf } from "../client/errors";
import type { FileScopeUnavailable, SearchWire } from "../generated/api";
import { Button } from "../kit/Button";
import type { EventItem } from "./eventItem";
import { SCOPES, type Scope } from "./listState";
import { neighbour, type Steps } from "./pageStack";
import { NO_STEPS } from "./UnderPage";

/** Rows asked of the backend at once, and how many rows the window moves before another page is asked for. */
export const LIST_PAGE = 200;
export const LIST_STEP = 50;

/** Rounds a visible table start index down to the nearest page-request bucket. */
export const bucketOffset = (start: number): number => Math.floor(start / LIST_STEP) * LIST_STEP;

/** The page offset to request so `near` sits inside the window, or `offset` when no row is pinned. */
export const windowAround = (near: number | null, offset: number): number =>
  near === null ? offset : Math.max(0, bucketOffset(near) - LIST_STEP);

/** Flushes a lane's debounced file request after a committed search (Return or Clear). */
export function useCommittedFlush(target: { flush(lane: number): void }, lane: number): () => void {
  const [committed, setCommitted] = useState(false);
  useEffect(() => {
    if (!committed) return;
    target.flush(lane);
    setCommitted(false);
  }, [target, lane, committed]);
  return () => setCommitted(true);
}

/** Previous/next event page steps around `from` within a paged or full event row list. */
export function eventSteps(
  from: string | null,
  keys: readonly string[],
  offset: number,
  matched: number,
  items: readonly EventItem[],
): Steps {
  if (from === null) return NO_STEPS;
  const rows = { keys, offset, matched };
  const at = (delta: number) => {
    const key = neighbour(rows, from, delta);
    const event = key === null ? undefined : items[keys.indexOf(key)];
    return event ? ({ kind: "event", event } as const) : null;
  };
  return { previous: at(-1), next: at(1) };
}

/** Centered empty-state message for a list with zero rows. */
export function emptyMessage(text: string): ReactNode {
  return (
    <p role="status" className="m-0 pt-l text-center text-small text-muted">
      {text}
    </p>
  );
}

/** Status or loading message that replaces a list's rows while unavailable or awaiting data. */
export function statusMessage(text: string, busy = false): ReactNode {
  return (
    <p role="status" aria-busy={busy} className="m-0 p-m text-muted">
      {text}
    </p>
  );
}

/** Banner shown above stale rows when a refresh failed, with a Retry button that restores focus. */
export function StaleBanner({ stale, onRetry }: { stale: string; onRetry: () => void }) {
  return (
    <div role="status" className="flex items-center gap-s pt-xs text-small text-muted">
      <span className="min-w-0 flex-1">{stale}</span>
      <Button size="small" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/** What a list of the file says when the backend has no rows, but for a failure, which says why, and a plain lane. */
const UNAVAILABLE: Record<
  Exclude<FileScopeUnavailable["state"], "Failed" | "PlainLane">,
  string
> = {
  Reading: "Reading the file…",
  Following: "Not available while following",
  TooLarge: "The file is too large to list",
};

/** Why the backend has no rows; `plain` is what a lane that draws no file is told it has none of. */
export function whyUnavailable(unavailable: FileScopeUnavailable, plain: string): string {
  if (unavailable.state === "Failed") return reasonOf(unavailable);
  return unavailable.state === "PlainLane" ? plain : UNAVAILABLE[unavailable.state];
}

/** What File scope says when the query names a field it does not search; it searches these. */
const FILE_PATHS: ReadonlySet<string> = new Set(["id", "class", "event"]);
const FILE_NOTE = "File scope filters id, class and event only";

/** What to say under the search box: File scope's note on a field it does not search, Frame scope's on a field no object has. */
export function noticeOf(
  inFile: boolean,
  wire: SearchWire,
  missing: readonly string[],
): string | null {
  if (inFile)
    return wire.groups
      .flat()
      .some(({ path }) => path !== null && !FILE_PATHS.has(path.toLowerCase()))
      ? FILE_NOTE
      : null;
  return missing.length > 0 ? `No object has ${missing.join(", ")} in this frame` : null;
}

/** What replaces the rows of Frame scope while the leaves a search needs are awaited, or will not come. */
export function leavesMessage(state: "pending" | "unavailable", showLoading = true): ReactNode {
  return statusMessage(
    state === "pending" ? (showLoading ? "Loading…" : "") : "Details are not available",
    state === "pending",
  );
}

/** What replaces the rows while the list has none to show, or `null` when it has. */
export function listMessage(
  scope: Scope,
  inFile: boolean,
  unavailable: FileScopeUnavailable | null,
  loaded: boolean,
  count: number,
  total: number,
  showLoading = true,
): ReactNode {
  // A page that could not be refreshed keeps its rows; `staleOf` says so beside them.
  if (inFile && unavailable && !loaded)
    return statusMessage(
      whyUnavailable(unavailable, "This lane has no objects"),
      unavailable.state === "Reading",
    );
  if (inFile && !loaded) return statusMessage(showLoading ? "Loading…" : "", true);
  if (count === 0) return emptyMessage(total === 0 ? SCOPES[scope].none : "No matching objects");
  return null;
}

/** What to say over rows that are the last ones the backend gave because it could not list them again, or `null`. */
export function staleOf({
  page,
  unavailable,
}: {
  page: unknown;
  unavailable: FileScopeUnavailable | null;
}): string | null {
  return page !== null && unavailable?.state === "Failed"
    ? `Out of date: ${reasonOf(unavailable)}`
    : null;
}
