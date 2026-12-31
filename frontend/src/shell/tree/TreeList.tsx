import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { Button } from "../../kit/Button";
import { Chip } from "../../kit/Chips";
import { Icon } from "../../kit/Icon";
import { IconButton } from "../../kit/IconButton";
import type { IconName } from "../../kit/icons";
import { KIND } from "../../kit/look";
import { NoticeList, type Notice } from "../../kit/NoticeList";
import { Popover } from "../../kit/Popover";
import type { MarkColor } from "../../live/streamState";
import { HoverPicture } from "../HoverPicture";
import { useHoverPicture } from "../useHoverPicture";
import { useSpanWindow } from "../useSpanWindow";
import { treeKey, type TreeKeyRow } from "./treeKeys";

/** The colour of a mark by its state. */
export const MARK_COLOR: Record<MarkColor, string> = {
  live: KIND.live,
  caution: "text-caution",
  muted: "text-muted",
};

/** A button at the right of a row's first line. */
export type RowButton = {
  id: string;
  icon: IconName;
  label: string;
  disabled: boolean;
  /** A borderless icon, not a bordered button. */
  plain?: boolean;
  /** Show the label in place of its icon. */
  text?: boolean;
  /** Drawn only while the pointer is over the row or the keyboard is on it. */
  faint?: boolean;
};

/** What a row shows, decided by its view; the tree draws it and decides nothing. */
export type RowLook = {
  label: string;
  /** Truncate the start when the distinction is at the end of the name. */
  keepEnd?: boolean;
  mark: { icon: IconName; className: string };
  /** A short chip before the label. */
  tag?: string;
  /** Muted text after the label, right-aligned; it ends in an ellipsis before the label does. */
  aside?: string;
  /** Muted text under the label. */
  detail: string;
  /** Optional status at the end of the detail, beside a camera address. */
  detailEnd?: string;
  detailWarning?: boolean;
  /** More muted lines under the detail. */
  lines?: readonly string[];
  /** What a screen reader adds after the label. */
  note?: string;
  /** The tooltip, left out for a row with a picture, which would show beside its card. */
  title: string;
  /** The URL of the picture a hover shows. */
  picture?: string | null;
  dim: boolean;
  /** Whether a viewer shows it, which gives the accent edge. */
  open: boolean;
  /** True when an open row has an open descendant, so it gets a quieter parent indicator. */
  openAncestor?: boolean;
  busy?: boolean;
  warnings?: readonly Notice[];
  buttons: readonly RowButton[];
};

/** A row placed in its tree: what the keys need, where it stands, how it looks, and the view's own row. */
export type Placed<S> = TreeKeyRow & {
  level: number;
  /** Its place among the rows that share its parent, from 1, and how many they are; the tree draws only some. */
  position: number;
  siblings: number;
  look: RowLook;
  row: S;
};

/** Rows indent one fold arrow's width per level below the first. */
const indentOf = (level: number): CSSProperties => ({
  paddingLeft: `calc(var(--spacing-m) + var(--spacing-xl) * ${level - 1})`,
});

const halt = (event: SyntheticEvent) => event.stopPropagation();

interface Props<S> {
  label: string;
  /** Camera lists put metadata below the name and leave no empty icon columns. */
  compact?: boolean;
  /** Makes the ids of the rows unique among the trees of the page. */
  prefix: string;
  rows: readonly Placed<S>[];
  /** The scrolling element that holds the tree, which draws only the rows in view. */
  scroller: RefObject<HTMLElement | null>;
  /** The key of the row the keyboard is on, which may be in another tree. */
  current: string | null;
  /** Whether Ctrl, Alt and Meta keys are the tree's (see `treeKey`). */
  chords: boolean;
  /** Action lists open on the first click instead of selecting for a double click, and never fold, so they keep no
   * chevron column. */
  singleClick?: boolean;
  onCurrent: (key: string) => void;
  /** The keyboard moved to a place in the rows, which may be outside them. */
  onMove: (to: number | "first" | "last") => void;
  onFold: (row: Placed<S>, collapse: boolean) => void;
  /** Enter, F2, Delete, Space or a double click, to the `side` with Ctrl or by the `pointer`. */
  onCommand: (
    row: Placed<S>,
    command: "open" | "edit" | "remove" | "info",
    how: { side: boolean; pointer: boolean },
  ) => void;
  onButton: (row: Placed<S>, id: string) => void;
  /** The menu of a row at a point, and the tree to give the focus back to when it closes. */
  onMenu: (row: Placed<S>, x: number, y: number, tree: HTMLElement | null) => void;
  /** The tree went away, holding the focus or not; the focus is its owner's to give to something that stays. */
  onGone?: (focused: boolean) => void;
}

/**
 * One section's rows as a tree that draws only the rows in view, however many a scan lists, with the hover card of
 * the row the pointer rests on. The keys are `treeKey`'s; a key that reaches it from a control inside a row is the
 * control's. Focusing the tree puts the keyboard on its first row unless it is already on one of its rows.
 */
export function TreeList<S>(props: Props<S>) {
  const { rows, current, onCurrent, onCommand, onFold, onMenu } = props;
  const { ref, start, end, before, after, reveal } = useSpanWindow(
    rows.map(({ key }) => key),
    props.scroller,
  );
  const picture = useHoverPicture(
    useMemo(() => new Set(rows.flatMap(({ look }) => look.picture ?? [])), [rows]),
  );
  // The asides start in one column as wide as the longest, after room for the most buttons any row has.
  const { asideChars, trailing } = useMemo(
    () =>
      rows.reduce(
        (most, { look }) => ({
          asideChars: Math.max(most.asideChars, look.aside?.length ?? 0),
          trailing: Math.max(most.trailing, look.buttons.length + (look.warnings?.length ? 1 : 0)),
        }),
        { asideChars: 0, trailing: 0 },
      ),
    [rows],
  );
  const at = rows.findIndex(({ key }) => key === current);
  const idOf = (index: number) => `${props.prefix}-${index}`;

  // Every move brings its row into view, also a move to the row the keyboard is already on.
  const [moves, setMoves] = useState(0);
  useEffect(() => {
    if (at >= 0) reveal(at);
  }, [current, moves]);
  const gone = useRef(props.onGone);
  gone.current = props.onGone;
  useLayoutEffect(() => {
    const tree = ref.current;
    return () => {
      gone.current?.(!!tree?.contains(document.activeElement));
    };
  }, [ref]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    const from = Math.max(at, 0);
    const effect = treeKey(event, rows, at, { chords: props.chords });
    const row = rows[from];
    if (!effect || !row) return;
    event.preventDefault();
    if ("move" in effect) {
      setMoves((now) => now + 1);
      props.onMove(effect.move);
    } else if ("fold" in effect) onFold(row, effect.collapse);
    else if (effect.command === "menu") {
      const box = document.getElementById(idOf(from))?.getBoundingClientRect();
      onMenu(row, box?.left ?? 0, box?.bottom ?? 0, ref.current);
    } else {
      const side = effect.command === "open" && effect.side;
      onCommand(row, effect.command, { side, pointer: false });
    }
  };

  /** A line of muted text under a row's first line, starting where its label does. */
  const lineOf = (
    text: string,
    spoken: boolean,
    columns: number,
    warning = false,
    end?: string,
  ) => (
    <div key={text} className="flex gap-s">
      {Array.from({ length: columns }, (_, column) => (
        <span key={column} aria-hidden className="size-icon shrink-0" />
      ))}
      {spoken && <span className="sr-only">, </span>}
      <span className={`min-w-0 truncate text-small ${warning ? "text-caution" : "text-muted"}`}>
        {text}
      </span>
      {end && (
        <span className="ml-auto max-w-1/2 shrink-0 truncate text-small text-muted" title={end}>
          {end}
        </span>
      )}
    </div>
  );

  return (
    <>
      <div
        ref={ref}
        role="tree"
        aria-label={props.label}
        aria-activedescendant={at >= start && at < end ? idOf(at) : undefined}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          // The keyboard starts on the first row, so the first arrow key moves on from it.
          const first = rows[0];
          if (event.target === event.currentTarget && at < 0 && first) onCurrent(first.key);
        }}
        // The rows left out stand in as padding, which only their measured heights can give.
        style={{ paddingTop: before, paddingBottom: after }}
        className="group/tree relative flex flex-col focus:outline-none"
      >
        {rows.slice(start, end).map((placed, offset) => {
          const { key, level, expanded, position, siblings, can } = placed;
          const shown = placed.look;
          const index = start + offset;
          const columns = props.compact
            ? Number(expanded !== null || level === 1)
            : props.singleClick
              ? 1
              : 2;
          const isCurrent = index === at;
          const fold = () => onFold(placed, expanded === true);
          const chevron = expanded !== null && (
            <Icon name={expanded ? "chevron-down" : "chevron-right"} />
          );
          return (
            <div
              key={key}
              id={idOf(index)}
              role="treeitem"
              data-span={key}
              data-cursor-id={`row:${key}`}
              aria-level={level}
              aria-posinset={position}
              aria-setsize={siblings}
              aria-expanded={expanded ?? undefined}
              aria-selected={isCurrent}
              aria-current={shown.open || undefined}
              aria-busy={shown.busy || undefined}
              title={(!shown.picture && shown.title) || undefined}
              onClick={(event) => {
                // The focus first: a tree that takes it starts on its first row, which the click then overrides.
                ref.current?.focus({ preventScroll: true });
                onCurrent(key);
                if (props.singleClick) {
                  if (event.detail <= 1) onCommand(placed, "open", { side: false, pointer: true });
                } else if (can.info) onCommand(placed, "info", { side: false, pointer: true });
              }}
              onDoubleClick={
                props.singleClick
                  ? undefined
                  : (event) => onCommand(placed, "open", { side: event.ctrlKey, pointer: true })
              }
              onContextMenu={(event) => {
                if (!can.menu) return;
                event.preventDefault();
                onCurrent(key);
                onMenu(placed, event.clientX, event.clientY, ref.current);
              }}
              onPointerEnter={(event) =>
                picture.enter(shown.picture ?? null, event.clientX, event.clientY)
              }
              onPointerLeave={picture.leave}
              style={props.compact && level === 1 ? undefined : indentOf(level)}
              className={`group/row flex min-h-row shrink-0 cursor-pointer flex-col justify-center border-l-edge pr-m hover:bg-hover ${shown.dim ? "text-muted" : "text-fg"} ${shown.open ? (shown.openAncestor ? "border-accent/40" : "border-accent bg-accent/15 font-medium") : "border-transparent"} ${
                isCurrent
                  ? "bg-hover group-focus-visible/tree:outline-(length:--stroke-focus) group-focus-visible/tree:-outline-offset-(--stroke-focus) group-focus-visible/tree:outline-accent"
                  : ""
              }`}
            >
              <div className="flex h-row items-center gap-s">
                {chevron ? (
                  <span
                    aria-hidden
                    className="flex"
                    onClick={(event) => {
                      event.stopPropagation();
                      fold();
                    }}
                    onDoubleClick={halt}
                  >
                    {chevron}
                  </span>
                ) : (
                  columns > (props.singleClick ? 1 : 0) && (
                    <span aria-hidden className="size-icon shrink-0" />
                  )
                )}
                {(!props.compact || shown.mark.className !== MARK_COLOR.muted) && (
                  <Icon name={shown.mark.icon} className={shown.mark.className} />
                )}
                {shown.tag && (
                  <span className="flex shrink-0">
                    <Chip>{shown.tag}</Chip>
                  </span>
                )}
                <span
                  dir={shown.keepEnd ? "rtl" : undefined}
                  className={`${props.compact ? "min-w-0" : "min-w-title-least"} flex-auto truncate text-left`}
                >
                  {shown.keepEnd ? <bdi>{shown.label}</bdi> : shown.label}
                </span>
                {shown.note && <span className="sr-only">{`, ${shown.note}`}</span>}
                {shown.aside && (
                  <span
                    style={{ "--chars": asideChars } as CSSProperties}
                    className="chars-column truncate text-small text-muted"
                  >
                    {shown.aside}
                  </span>
                )}
                {shown.warnings?.length ? (
                  <span onClick={halt} onDoubleClick={halt}>
                    <Popover
                      label={`${shown.label}: warnings`}
                      trigger={<Icon name="triangle-alert" />}
                      className="size-row justify-center"
                    >
                      <NoticeList notices={shown.warnings} />
                    </Popover>
                  </span>
                ) : null}
                {shown.buttons.map(({ id, icon, label: name, disabled, plain, faint, text }) => {
                  const press = (event: SyntheticEvent) => {
                    event.stopPropagation();
                    if (id === "menu") {
                      const at = event.currentTarget.getBoundingClientRect();
                      onMenu(placed, at.left, at.bottom, ref.current);
                    } else props.onButton(placed, id);
                  };
                  if (text)
                    return (
                      <Button
                        key={id}
                        size="small"
                        tabIndex={-1}
                        data-cursor-id={`action:${key}`}
                        disabled={disabled}
                        onClick={press}
                        onDoubleClick={halt}
                      >
                        {name}
                      </Button>
                    );
                  return plain ? (
                    <IconButton
                      key={id}
                      icon={icon}
                      label={name}
                      data-cursor-id={`action:${key}:${id}`}
                      tabIndex={-1}
                      disabled={disabled}
                      onClick={press}
                      onDoubleClick={halt}
                      className={`rounded-control ${
                        faint && !isCurrent
                          ? "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
                          : ""
                      }`}
                    />
                  ) : (
                    <Button
                      key={id}
                      size="small"
                      icon={icon}
                      label={name}
                      tabIndex={-1}
                      data-cursor-id={`action:${key}`}
                      disabled={disabled}
                      onClick={press}
                      onDoubleClick={halt}
                    />
                  );
                })}
                {Array.from(
                  {
                    length: props.compact
                      ? 0
                      : trailing - shown.buttons.length - (shown.warnings?.length ? 1 : 0),
                  },
                  (_, slot) => (
                    <span key={slot} aria-hidden className="square-row shrink-0" />
                  ),
                )}
              </div>
              {shown.detail &&
                lineOf(shown.detail, true, columns, shown.detailWarning, shown.detailEnd)}
              {shown.lines?.map((line) => lineOf(line, false, columns))}
            </div>
          );
        })}
      </div>
      {picture.shown && <HoverPicture {...picture.shown} />}
    </>
  );
}
