import { Icon } from "../kit/Icon";
import { QUIET } from "../kit/look";

/** The same fold control for Open, recordings and cameras. Counts can wrap below long labels. */
export function SourceHeading({
  cursor,
  label,
  count,
  note,
  lit,
  expanded,
  onToggle,
}: {
  cursor: string;
  label: string;
  count: string | number;
  note?: string;
  /** A stream inside is live: a dot says so while the rows that show it are folded away. */
  lit?: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <h2 className="m-0 flex min-w-0" aria-label={`${label}, ${count}${note ? `, ${note}` : ""}`}>
      <button
        type="button"
        data-cursor-id={cursor}
        className={`${QUIET} w-full flex-wrap justify-start gap-x-s! gap-y-0! px-xs! text-aside font-semibold`}
        aria-expanded={expanded}
        aria-label={label}
        onClick={onToggle}
      >
        <span className="flex min-w-0 items-center gap-s">
          <Icon name={expanded ? "chevron-down" : "chevron-right"} className="text-muted" />
          {label}
          {lit && !expanded && (
            <span aria-hidden className="size-s shrink-0 rounded-pill bg-kind-live" />
          )}
        </span>
        <span className="ml-auto pr-xs text-small font-normal text-muted tabular-nums">
          {count}
          {note && ` · ${note}`}
        </span>
      </button>
    </h2>
  );
}
