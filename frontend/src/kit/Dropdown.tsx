import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Icon } from "./Icon";
import { ownKeys } from "./keys";
import { FIELD_IN } from "./look";

/** One line of a `Dropdown` list; a disabled one is a status, not a choice. */
export interface DropdownOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

/** The most of the window height a list of choices takes. */
const LIST_SHARE = 0.4;
const OPEN_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Escape"]);
const CLOSED_KEYS = new Set(["ArrowDown", "ArrowUp"]);
const BOUNDARY = /[^a-z0-9]/i;

function matchScore(label: string, needle: string): number | null {
  const hay = label.toLowerCase();
  if (hay === needle) return 0;
  if (hay.startsWith(needle)) return 1;
  let at = hay.indexOf(needle);
  if (at !== -1) {
    while (at !== -1) {
      if (at === 0 || BOUNDARY.test(hay[at - 1])) return 2;
      at = hay.indexOf(needle, at + 1);
    }
    return 3;
  }
  let pos = 0;
  for (const ch of needle) {
    pos = hay.indexOf(ch, pos);
    if (pos === -1) return null;
    pos += 1;
  }
  return 4;
}

/**
 * Ranks enabled `options` against `query` (case-insensitive): exact match, prefix, word prefix, substring, then
 * ordered subsequence; ties keep their original order. An empty query returns all options unchanged.
 */
export function rankOptions<T extends DropdownOption>(
  options: readonly T[],
  query: string,
): readonly T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return options;
  const scored: { option: T; score: number }[] = [];
  for (const option of options) {
    if (option.disabled) continue;
    const score = matchScore(option.label, needle);
    if (score !== null) scored.push({ option, score });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.map((item) => item.option);
}

/** Props shared by every searchable dropdown in the kit. */
export interface DropdownProps<T extends string> {
  id?: string;
  /** Accessible name for the popup list and toggle button. */
  listLabel?: string;
  value: T;
  options: readonly DropdownOption<T>[];
  onChange: (value: T) => void;
  /** Allows arbitrary text rather than restricting the value to `options`. */
  freeText?: boolean;
  placeholder?: string;
  disabled?: boolean;
  /** Marks the chosen status line as an error. */
  failed?: boolean;
  title?: string;
  ariaDescription?: string;
  ariaRequired?: boolean;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  /** Runs as the list opens, so the caller can refresh dynamic choices. */
  onOpen?: () => void;
  /** Sizes the field box; omit to size from the options' labels. */
  className?: string;
  /** Sizes the input from the options' labels rather than filling `className`. */
  contentSized?: boolean;
}

/**
 * A searchable dropdown list: start typing to filter and highlight the best match, press Enter or click to choose,
 * Escape to cancel. In `freeText` mode any typed value is kept while matching choices are still offered.
 */
export function Dropdown<T extends string>({
  id: givenId,
  listLabel,
  value,
  options,
  onChange,
  freeText = false,
  placeholder,
  disabled,
  failed = false,
  title,
  ariaDescription,
  ariaRequired,
  ariaInvalid,
  ariaDescribedBy,
  onOpen,
  className = "",
  contentSized = false,
}: DropdownProps<T>) {
  const autoId = useId();
  const id = givenId ?? autoId;
  const listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  // Closed-set mode: `null` shows the selected option's label; a string is the active search query.
  const [query, setQuery] = useState<string | null>(null);
  // Free-text mode: true only after typing, so opening with the chevron or arrows shows all choices.
  const [filtering, setFiltering] = useState(false);
  const [active, setActive] = useState(0);
  const box = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const selectOnClick = useRef(false);

  const selected = options.find((option) => option.value === value);
  const visible = freeText
    ? filtering
      ? rankOptions(options, value)
      : options
    : query !== null
      ? rankOptions(options, query)
      : options;

  const firstEnabled = visible.findIndex((option) => !option.disabled);
  const safeActive =
    visible.length === 0
      ? -1
      : active >= 0 && active < visible.length && !visible[active].disabled
        ? active
        : firstEnabled;

  const close = () => {
    setOpen(false);
    setQuery(null);
    setFiltering(false);
  };

  const reveal = () => {
    if (open || disabled) return;
    onOpen?.();
    setQuery(null);
    setFiltering(false);
    const chosenIndex = options.findIndex((option) => option.value === value && !option.disabled);
    const fallback = options.findIndex((option) => !option.disabled);
    setActive(chosenIndex >= 0 ? chosenIndex : Math.max(0, fallback));
    setOpen(true);
  };

  const choose = (option: DropdownOption<T> | undefined) => {
    if (!option || option.disabled) return;
    if (option.value !== value) onChange(option.value);
    close();
  };

  const dismiss = () => {
    if (!freeText && query !== null && query.trim() !== "" && safeActive >= 0)
      choose(visible[safeActive]);
    else close();
  };
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  const move = (step: number) => {
    const free = visible.flatMap((option, index) => (option.disabled ? [] : [index]));
    if (!free.length) return;
    const at = free.indexOf(safeActive);
    setActive(free[(at + step + free.length) % free.length]);
  };

  const jump = (edge: "first" | "last") => {
    const free = visible.flatMap((option, index) => (option.disabled ? [] : [index]));
    if (!free.length) return;
    setActive(edge === "first" ? free[0] : free[free.length - 1]);
  };

  // The list floats at the box, so a scrolling form does not clip it. It opens below, or above when the room
  // below is smaller than the list needs and the room above is larger, and stays inside the window.
  const position = () => {
    const anchor = box.current?.getBoundingClientRect();
    const popup = list.current;
    if (!anchor || !popup) return;
    const gap = parseFloat(getComputedStyle(popup).marginTop) || 0;
    const below = window.innerHeight - anchor.bottom - 2 * gap;
    const above = anchor.top - 2 * gap;
    const wanted = Math.min(popup.scrollHeight + 2, window.innerHeight * LIST_SHARE);
    const up = below < wanted && above > below;
    popup.style.minWidth = `${anchor.width}px`;
    popup.style.maxWidth = `${Math.max(anchor.width, window.innerWidth - 2 * gap)}px`;
    const left = Math.max(0, Math.min(anchor.left, window.innerWidth - popup.offsetWidth));
    popup.style.left = `${left}px`;
    popup.style.top = up ? "auto" : `${anchor.bottom}px`;
    popup.style.bottom = up ? `${window.innerHeight - anchor.top}px` : "auto";
    popup.style.maxHeight = `${Math.max(0, Math.min(up ? above : below, window.innerHeight * LIST_SHARE))}px`;
  };

  useLayoutEffect(() => {
    if (open) position();
  }, [open, visible]);

  // The active option stays in view as arrows move through a scrolling list.
  useLayoutEffect(() => {
    const popup = list.current;
    const row =
      safeActive >= 0 ? (popup?.children[safeActive] as HTMLElement | undefined) : undefined;
    if (!open || !popup || !row) return;
    if (row.offsetTop < popup.scrollTop) popup.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > popup.scrollTop + popup.clientHeight)
      popup.scrollTop = row.offsetTop + row.offsetHeight - popup.clientHeight;
  }, [open, safeActive]);

  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (
        !box.current?.contains(event.target as Node) &&
        !list.current?.contains(event.target as Node)
      )
        dismissRef.current();
    };
    const reposition = (event: Event) => {
      if (event.target !== list.current) position();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [open]);

  const onInputChange = (next: string) => {
    if (freeText) {
      onChange(next as T);
      const matches = rankOptions(options, next);
      setFiltering(true);
      setActive(0);
      if (next.trim() && matches.length > 0) {
        if (!open) onOpen?.();
        setOpen(true);
      } else if (next.trim() && matches.length === 0) {
        setOpen(false);
      }
      return;
    }
    setQuery(next);
    setActive(0);
    if (!open) {
      onOpen?.();
      setOpen(true);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (open) ownKeys(OPEN_KEYS)(event);
    else ownKeys(CLOSED_KEYS)(event);

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (open) move(event.key === "ArrowDown" ? 1 : -1);
      else reveal();
    } else if (open && event.key === "Home") {
      event.preventDefault();
      jump("first");
    } else if (open && event.key === "End") {
      event.preventDefault();
      jump("last");
    } else if (!open && !freeText && query === null && event.key === " ") {
      event.stopPropagation();
      event.preventDefault();
      reveal();
    } else if (open && event.key === "Enter") {
      event.preventDefault();
      if (safeActive >= 0) choose(visible[safeActive]);
    } else if (open && event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };

  const onMouseUp = (event: MouseEvent<HTMLInputElement>) => {
    if (!selectOnClick.current) return;
    selectOnClick.current = false;
    event.preventDefault();
    event.currentTarget.select();
  };

  const cols = contentSized
    ? Math.max(
        4,
        Math.min(
          28,
          options.reduce((max, option) => Math.max(max, option.label.length), 0),
        ),
      )
    : 1;
  const displayValue = freeText ? value : (query ?? selected?.label ?? "");

  return (
    <>
      <span
        ref={box}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && (box.current?.contains(next) || list.current?.contains(next))) return;
          dismiss();
        }}
        className={`flex max-w-full min-w-0 items-center gap-s ${FIELD_IN} ${className}`}
      >
        {failed && <Icon name="triangle-alert" className="shrink-0 text-danger" />}
        <input
          ref={field}
          id={id}
          role="combobox"
          size={cols}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open && safeActive >= 0 ? `${id}-${safeActive}` : undefined}
          aria-description={ariaDescription}
          aria-required={ariaRequired}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          title={title}
          value={displayValue}
          placeholder={placeholder}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          onFocus={(event) => {
            if (!freeText) {
              selectOnClick.current = true;
              event.currentTarget.select();
            }
          }}
          onMouseUp={onMouseUp}
          onClick={() => {
            if (!freeText && !open) reveal();
          }}
          onChange={(event) => onInputChange(event.target.value)}
          onKeyDown={onKeyDown}
          className={`min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted disabled:text-disabled ${!freeText && !open ? "caret-transparent" : ""} ${failed ? "text-danger" : "text-fg"}`}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label={listLabel ? `Show ${listLabel.toLowerCase()} choices` : "Show choices"}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            field.current?.focus();
            if (open) close();
            else reveal();
          }}
          className="flex shrink-0 text-muted enabled:hover:text-fg disabled:text-disabled"
        >
          <Icon name="chevron-down" />
        </button>
      </span>
      {open && (
        <ul
          ref={list}
          id={listId}
          role="listbox"
          aria-label={listLabel}
          data-cursor-region="popup"
          className="fixed z-10 my-xs list-none overflow-y-auto rounded-popup border border-line-strong bg-popup p-xs text-fg shadow-popup"
        >
          {visible.length === 0 ? (
            <li
              role="option"
              aria-selected={false}
              aria-disabled={true}
              className="rounded-control px-m py-s text-disabled"
            >
              No matches
            </li>
          ) : (
            visible.map((option, index) => (
              <li
                key={`${index}-${option.value}`}
                id={`${id}-${index}`}
                role="option"
                aria-selected={index === safeActive}
                aria-disabled={option.disabled}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => {
                  if (!option.disabled) setActive(index);
                }}
                onClick={() => choose(option)}
                className={`rounded-control px-m py-s whitespace-nowrap ${option.disabled ? "text-disabled" : "cursor-default"} ${index === safeActive && !option.disabled ? "bg-hover" : ""}`}
              >
                {option.label}
              </li>
            ))
          )}
        </ul>
      )}
    </>
  );
}
