import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type Ref,
} from "react";
import { Icon } from "../kit/Icon";
import { IconButton } from "../kit/IconButton";
import { FIELD_IN } from "../kit/look";
import { Popover } from "../kit/Popover";
import { parseSearch, type SearchTokenKind } from "../search/query";

/**
 * How each kind of word is drawn: terms on a tint of the accent, free text on a lighter one, operators and OR dimmed,
 * and a word the language cannot use dimmed and underlined (the underline, not the colour, says it is invalid). The
 * tints and `text-fg/70` are chosen together: every word keeps at least 4.5:1 against its background in both themes
 * (free text 11.3 light and 8.5 dark, terms 10.7 and 8.1, operators 4.55 and 4.8, OR and invalid words 5.0 and 5.4).
 * Same glyph widths as the text, so the colored copy lines up under the caret.
 */
const LOOK: Record<SearchTokenKind, string> = {
  text: "bg-accent/8",
  field: "bg-accent/12",
  operator: "bg-accent/12 text-fg/70",
  value: "bg-accent/12",
  or: "text-fg/70",
  not: "bg-accent/12",
  invalid: "text-fg/70 underline",
};

/** What to type and what it does, one row each. */
type Syntax = readonly (readonly [string, string])[];

/** What the Objects search takes: any path of an object's data can be searched, so no field names. */
const OBJECT_SYNTAX = [
  ["human 17", "text in id, class or state"],
  ["class:human", "field equals value"],
  ["score>0.7", "compare with > < >= <= ="],
  ["-state:parked", "exclude matches"],
  ["a OR b", "either term"],
  ["a b", "both terms (default)"],
] as const satisfies Syntax;

/** What the Events search takes: the kind, an involved object and the label. */
export const EVENT_SYNTAX = [
  ["kind:merge", "kind of event"],
  ["object:17", "involves object 17"],
  ["moved", "text in the label"],
  ["-kind:delete", "exclude matches"],
  ["a OR b", "either term"],
  ["a b", "both terms (default)"],
] as const satisfies Syntax;

/**
 * A search box for the query language of `parseSearch`, its words drawn as `LOOK` says. The text is typed in a transparent input over a colored
 * copy of itself. `onChange` follows every keystroke; Return and Clear also say `onCommit`, for the owner to apply the
 * text at once instead of when typing stops. Clear shows only with text and leaves the field focused; `handle` lets
 * the owner focus the field too.
 */
export function SearchBar({
  handle,
  label,
  value,
  syntax = OBJECT_SYNTAX,
  onChange,
  onCommit,
}: {
  /** Gives the owner a way to focus the field. */
  handle?: Ref<{ focus(): void }>;
  /** The accessible name and the placeholder. */
  label: string;
  value: string;
  /** The examples the help lists; the Objects search's when omitted. */
  syntax?: Syntax;
  onChange: (value: string) => void;
  /** Return was pressed or the field was cleared: `value` is the text to apply now. */
  onCommit: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const copy = useRef<HTMLSpanElement>(null);
  useImperativeHandle(handle, () => ({ focus: () => input.current?.focus() }), []);
  const { tokens } = useMemo(() => parseSearch(value), [value]);
  // A long text scrolls inside the input; the copy follows it.
  const follow = useCallback(() => {
    if (input.current && copy.current) copy.current.scrollLeft = input.current.scrollLeft;
  }, []);
  // The copy is rebuilt only when the text changes; the input's own scrolling is followed by `onScroll`.
  useLayoutEffect(follow, [follow, value]);
  let at = 0;
  const parts = tokens.flatMap(({ start, end, kind }) => {
    const part = [
      value.slice(at, start),
      <span key={start} className={LOOK[kind]}>
        {value.slice(start, end)}
      </span>,
    ];
    at = end;
    return part;
  });
  return (
    <div className="flex items-center gap-s">
      <label
        className={`relative flex min-w-0 flex-1 items-center gap-s ${value === "" ? "" : "font-mono"} ${FIELD_IN}`}
      >
        <span className="flex text-muted">
          <Icon name="search" />
        </span>
        <span className="relative h-full min-w-0 flex-1">
          <span
            ref={copy}
            aria-hidden
            className="pointer-events-none absolute inset-0 flex items-center overflow-hidden text-fg"
          >
            <span className="whitespace-pre">
              {parts}
              {value.slice(at)}
            </span>
          </span>
          <input
            ref={input}
            type="text"
            value={value}
            aria-label={label}
            placeholder={label}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              // Return that confirms an input-method candidate is not the user's Return.
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229)
                onCommit(event.currentTarget.value);
            }}
            onScroll={follow}
            className="relative size-full bg-transparent text-transparent caret-fg outline-none placeholder:text-muted"
          />
        </span>
        {value !== "" && (
          <IconButton
            icon="x"
            label="Clear"
            onClick={() => {
              onChange("");
              onCommit("");
              input.current?.focus();
            }}
          />
        )}
      </label>
      <Popover
        label="Query syntax"
        trigger={<Icon name="circle-help" />}
        className="size-row justify-center"
      >
        <SyntaxSheet syntax={syntax} />
      </Popover>
    </div>
  );
}

/** The syntax rows. They hold no control for the popover to focus, so the sheet takes focus itself when it opens. */
function SyntaxSheet({ syntax }: { syntax: Syntax }) {
  const sheet = useRef<HTMLDListElement>(null);
  useEffect(() => sheet.current?.focus(), []);
  return (
    <dl
      ref={sheet}
      tabIndex={0}
      className="m-0 grid grid-cols-[max-content_max-content] gap-x-l gap-y-s focus-ring-inset"
    >
      {syntax.map(([example, meaning]) => (
        <div key={example} className="contents">
          <dt className="font-mono">{example}</dt>
          <dd className="m-0 text-small text-muted">{meaning}</dd>
        </div>
      ))}
    </dl>
  );
}
