import { sameEventIdentity } from "../inspect/fileEvents";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { LOADING_DELAY_MS, useDelayedLoading } from "../kit/delayedLoading";
import { MiddleElided } from "../kit/MiddleElided";
import type { PlaybackView } from "../playback/view";
import { missingPaths, type SearchRecord } from "../search/match";
import { parseSearch } from "../search/query";
import { EVENT_COLUMNS, itemOf, type EventItem } from "./eventItem";
import { eventRow, lineFor, lineOf } from "./eventLine";
import type { EventsState } from "./listState";
import {
  LIST_PAGE,
  StaleBanner,
  bucketOffset,
  emptyMessage,
  eventSteps,
  staleOf,
  statusMessage,
  useCommittedFlush,
  whyUnavailable,
  windowAround,
} from "./listStatus";
import type { ObjectSource } from "./ObjectsList";
import type { Steps } from "./pageStack";
import { EVENT_SYNTAX, SearchBar } from "./SearchBar";
import { Table } from "./table/Table";
import { NO_STEPS, UnderPage, type Open } from "./UnderPage";

/** The fields an event can be searched by; a path no event has is named under the search box. */
const RECORD: SearchRecord = { fields: { kind: [], object: [] }, text: [] };

/**
 * The Events list of one lane's file: every event the video shows, in frame order, as the backend lists them a page at
 * a time. The events of the frame on screen are tinted, those still to come dimmed, and a line lies between what has
 * happened and what is to come; the list scrolls to keep the line in view until the user scrolls away from it, and
 * follows again once they bring it back. While a page is `open` the list stays under it, as the objects list does.
 */
export function EventsList({
  source,
  view,
  lane,
  state,
  onState,
  mark,
  open,
  onOpen,
  header,
}: {
  source: ObjectSource;
  view: PlaybackView;
  lane: number;
  /** The search and the follow choice, which the viewer keeps while the panel is closed. */
  state: EventsState;
  onState: (state: EventsState) => void;
  /** The event whose row is marked: the one a page was last opened from. */
  mark: EventItem | null;
  open: Open | null;
  onOpen: (event: EventItem) => void;
  header: ReactNode;
}) {
  const { text, following, anchor, memory } = state;
  const events = source.files.events;
  const [offset, setOffset] = useState(0);
  const searchBar = useRef<{ focus(): void }>(null);
  const { wire } = useMemo(() => parseSearch(text), [text]);
  const listed = useSyncExternalStore(source.files.subscribe, () => events.view(lane));
  const { page: loaded, unavailable } = listed;
  const currentRevision = events.revision(lane);
  const page = loaded?.revision === currentRevision ? loaded : null;
  const frame = view.shown?.sequenceId;
  const items = useMemo(
    () => page?.rows.map((row) => itemOf(row, (at) => source.frameTime(at), page.revision)) ?? [],
    // The frames' times are known once the video is described, which `frameCount` follows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [page, source, view.frameCount],
  );

  const selected =
    mark !== null && items.some((item) => sameEventIdentity(item, mark)) ? String(mark.id) : null;

  // The rows around an open page's event are the ones asked for, so that the page can step to its neighbours.
  const from = open?.from ?? null;
  const eventId =
    from !== null && mark !== null && mark.revision === currentRevision && String(mark.id) === from
      ? mark.id
      : null;
  const { row, near } = eventRow(eventId, page, anchor);
  const wanted = windowAround(near, offset);
  useEffect(() => {
    if (eventId !== null && row !== null && (anchor?.event !== eventId || anchor.row !== row))
      onState({ ...state, anchor: { event: eventId, row } });
  }, [eventId, row, anchor, state, onState]);

  // The backend is asked where the frame is only when the rows loaded do not say.
  const asked = lineOf(page, frame) === null && frame !== undefined ? frame : null;
  useEffect(() => {
    events.request(lane, text, wanted, LIST_PAGE, eventId, asked);
  }, [events, lane, text, wanted, eventId, asked]);
  // Runs after the request effect above so Clear flushes the newly registered query.
  const flushOnCommit = useCommittedFlush(events, lane);

  // A replaced file is a new list, which follows the line again.
  const revision = useRef(page?.revision);
  useEffect(() => {
    const changed =
      page !== null && revision.current !== undefined && revision.current !== page.revision;
    if (page) revision.current = page.revision;
    if (changed && !state.following) onState({ ...state, following: true });
  }, [page, state, onState]);

  const onRange = useCallback((start: number) => setOffset(bucketOffset(start)), []);
  const steps = useMemo<Steps>(() => {
    if (from === null || !page || selected === null) return NO_STEPS;
    return eventSteps(
      from,
      page.rows.map((event) => String(event.event)),
      page.offset,
      page.matched,
      items,
    );
  }, [from, page, items, selected]);

  const total = page?.total ?? 0;
  const matched = page?.matched ?? 0;
  const showLoading = useDelayedLoading(!page && !unavailable, LOADING_DELAY_MS, `${lane}:${text}`);
  const missing = total > 0 ? missingPaths(wire, [RECORD]) : [];
  const stale = staleOf(listed);
  const filtered = wire.groups.length > 0;
  const message = page
    ? matched === 0
      ? emptyMessage(total === 0 ? "No events" : "No matching events")
      : undefined
    : statusMessage(
        unavailable
          ? whyUnavailable(unavailable, "This lane has no events")
          : showLoading
            ? "Loading…"
            : "",
        unavailable === null || unavailable.state === "Reading",
      );
  const line = lineFor(page, frame);

  return (
    <UnderPage open={open} steps={steps}>
      {header}
      <div className="p-m pb-s">
        <SearchBar
          handle={searchBar}
          label="Search events"
          syntax={EVENT_SYNTAX}
          value={text}
          onChange={(value) => onState({ ...state, text: value })}
          onCommit={(value) => {
            onState({ ...state, text: value });
            flushOnCommit();
          }}
        />
        {filtered && page && (
          <div
            role="status"
            className="pt-xs text-small text-muted"
          >{`${matched} of ${total}`}</div>
        )}
        {missing.length > 0 && (
          <div role="status" className="pt-xs text-small text-muted">
            <MiddleElided text={`No event has ${missing.join(", ")}`} />
          </div>
        )}
        {stale !== null && (
          <StaleBanner
            stale={stale}
            onRetry={() => {
              events.flush(lane);
              // The button goes when the rows arrive; focus is not left on it to be lost then.
              searchBar.current?.focus();
            }}
          />
        )}
      </div>
      <Table<EventItem>
        key="events"
        tableKey="events"
        generation={`${text}\n${events.basis(lane)}`}
        label="Events"
        columns={EVENT_COLUMNS}
        count={matched}
        rowAt={(index) => (page ? items[index - page.offset] : undefined)}
        keyOf={(event) => String(event.id)}
        indexOf={(key) => eventRow(Number(key), page, null).row ?? -1}
        selected={selected}
        sort={{ key: "time", descending: false }}
        onSort={() => undefined}
        dimmed={(event) => frame !== undefined && event.frame > frame}
        tint={(event) => event.frame === frame}
        follow={{
          line,
          keep: "third",
          following,
          onFollowing: (on) => onState({ ...state, following: on }),
        }}
        memory={memory}
        busy={listed.pending}
        message={message}
        onActivate={onOpen}
        onRange={onRange}
        cursorId={(event) => `row:event-${event.id}`}
      />
    </UnderPage>
  );
}
