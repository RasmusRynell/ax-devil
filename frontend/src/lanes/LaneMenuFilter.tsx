import { useId, useState } from "react";
import {
  compileFilter,
  MEASURES,
  OPEN_RANGES,
  withRanges,
  type Diagnostic,
  type Measure,
  type MeasureRanges,
} from "../present";
import type { FilterOptionInfo } from "../generated/api";
import { Button } from "../kit/Button";
import { SearchField } from "../kit/Fields";
import { Form, FormCheck, FormRow } from "../kit/Form";
import { FIELD } from "../kit/look";
import { Refusal } from "../kit/Refusal";
import { useSettings } from "../client/settings";
import {
  DEFAULT_OBJECT_FILTER,
  sameFilter,
  savedFilter,
  type LaneSettings,
  type LaneState,
} from "./lanes";
import { Group, MakeDefault } from "./LaneMenuFields";

type Change = (change: Partial<LaneSettings>) => void;

/** The classes the lane's file calls for; none while the lane has no file status yet. */
function classOptions(lane: LaneState): readonly FilterOptionInfo[] {
  return lane.status === "plain" || lane.status.status !== "Ready" ? [] : lane.status.filter;
}

/** Whether a measure has a bound, which is when its range differs from the default. */
const bounded = (ranges: MeasureRanges, measure: Measure): boolean =>
  ranges[measure].min !== null || ranges[measure].max !== null;

/** How many controls differ from their defaults: switched classes, measures with a bound, and a non-empty expression. */
export function changedControls(lane: LaneState): number {
  const { filter, ranges, expression } = lane.settings;
  const classes = classOptions(lane).filter(
    (option) => (filter[option.id] ?? option.default_enabled) !== option.default_enabled,
  ).length;
  return (
    classes + MEASURES.filter((measure) => bounded(ranges, measure)).length + (expression ? 1 : 0)
  );
}

/** The filter with one class switched; a class back at its default is no override, and other ids are carried. */
function withClass(
  filter: LaneSettings["filter"],
  option: FilterOptionInfo,
  on: boolean,
): LaneSettings["filter"] {
  const rest = Object.fromEntries(Object.entries(filter).filter(([id]) => id !== option.id));
  return on === option.default_enabled ? rest : { ...rest, [option.id]: on };
}

/** Minimum class count before a search box is shown above the class checkboxes. */
const SEARCHABLE_CLASSES = 7;

/** The classes the lane's file calls for, with the buttons that switch them all on or all off. */
function Classes({
  options,
  filter,
  onChange,
}: {
  options: readonly FilterOptionInfo[];
  filter: LaneSettings["filter"];
  onChange: Change;
}) {
  const [query, setQuery] = useState("");
  if (!options.length) return null;
  const isOn = (option: FilterOptionInfo) => filter[option.id] ?? option.default_enabled;
  const setAll = (on: boolean) =>
    onChange({ filter: options.reduce((next, option) => withClass(next, option, on), filter) });
  const needle = query.trim().toLowerCase();
  const visible =
    options.length >= SEARCHABLE_CLASSES && needle
      ? options.filter(
          (option) =>
            option.label.toLowerCase().includes(needle) || option.id.toLowerCase().includes(needle),
        )
      : options;
  return (
    <Group label="Classes">
      <div className="col-span-full flex items-center justify-between gap-xl">
        <span>Classes</span>
        <div className="flex gap-s">
          <Button disabled={options.every(isOn)} onClick={() => setAll(true)}>
            Show all
          </Button>
          <Button disabled={!options.some(isOn)} onClick={() => setAll(false)}>
            None
          </Button>
        </div>
      </div>
      {options.length >= SEARCHABLE_CLASSES && (
        <SearchField
          placeholder="Filter classes"
          query={{ value: query, onChange: setQuery }}
          className="col-span-full"
        />
      )}
      {visible.length === 0 ? (
        <p className="col-span-full text-small text-muted">No matching classes.</p>
      ) : (
        visible.map((option) => (
          <FormCheck
            key={option.id}
            label={option.label}
            checked={isOn(option)}
            onChange={(on) => onChange({ filter: withClass(filter, option, on) })}
          />
        ))
      )}
    </Group>
  );
}

/**
 * What is wrong with the lane's filter once the authored `expression` and the `ranges` are one expression: the
 * expression's own problems, else those of the whole (which has a length limit). None when it compiles.
 */
function problems(expression: string, ranges: MeasureRanges): readonly Diagnostic[] {
  const own = compileFilter(expression);
  if (!own.ok) return own.diagnostics;
  const whole = compileFilter(withRanges(expression, ranges));
  return whole.ok ? [] : whole.diagnostics;
}

/** One refusal each, announced as an alert. */
function Alerts({ found }: { found: readonly Diagnostic[] }) {
  return found.length > 0 ? (
    <div className="col-span-full flex flex-col gap-s">
      {found.map((diagnostic, at) => (
        <Refusal key={at} reason={diagnostic.message} />
      ))}
    </div>
  ) : null;
}

/** The bound typed as text, `null` when empty, `undefined` when it is not a finite number. A comma is a decimal point. */
function parseBound(text: string): number | null | undefined {
  const trimmed = text.trim().replaceAll(",", ".");
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

const ENDS = ["min", "max"] as const;

const NAMES: Record<Measure, string> = { score: "Score", confidence: "Confidence" };

/** What was typed in a range field, and the applied bound it was typed against: it shows only while that still holds. */
interface Draft {
  text: string;
  base: number | null;
}

/**
 * The smallest and largest score and confidence to keep; an empty end is open. Each keystroke is applied when it is a
 * number (unfinished input opens the bound) and the lane's filter still compiles with it; otherwise the previous bound stays. An expression that does not compile on its own is the expression field's problem: it neither marks nor
 * refuses a bound.
 */
function Ranges({
  expression,
  ranges,
  onChange,
}: {
  expression: string;
  ranges: MeasureRanges;
  onChange: Change;
}) {
  const [drafts, setDrafts] = useState<Readonly<Record<string, Draft>>>({});
  const sound = compileFilter(expression).ok;
  const wrong = (next: MeasureRanges) => (sound ? problems(expression, next) : []);
  const field = (measure: Measure, end: (typeof ENDS)[number]) => {
    const name = `${measure}.${end}`;
    const current = ranges[measure][end];
    const draft = drafts[name];
    const text = draft?.base === current ? draft.text : current === null ? "" : String(current);
    const next = (value: number | null): MeasureRanges => ({
      ...ranges,
      [measure]: { ...ranges[measure], [end]: value },
    });
    const value = parseBound(text);
    const found = value === undefined ? [] : wrong(next(value));
    const edit = (typed: string) => {
      const bound = parseBound(typed) ?? null;
      const fits = wrong(next(bound)).length === 0;
      if (fits && bound !== current) onChange({ ranges: next(bound) });
      setDrafts({ ...drafts, [name]: { text: typed, base: fits ? bound : current } });
    };
    // A draft that differs from the applied bound was refused, and stays invalid even if it would fit later.
    const unapplied = value !== undefined && value !== current;
    return {
      name,
      text,
      invalid: value === undefined || unapplied || found.length > 0,
      found,
      edit,
    };
  };
  const fields = MEASURES.map((measure) => ({
    measure,
    ends: ENDS.map((end) => field(measure, end)),
  }));
  return (
    <Group label="Ranges">
      {fields.map(({ measure, ends }) => (
        <FormRow key={measure} label={NAMES[measure]}>
          {ends.map(({ name, text, invalid, edit }, at) => (
            <input
              key={name}
              type="text"
              inputMode="decimal"
              value={text}
              placeholder={ENDS[at] === "min" ? "min (0.0)" : "max (1.0)"}
              aria-label={`${NAMES[measure]} ${ENDS[at]}`}
              aria-invalid={invalid}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => edit(event.target.value)}
              className={`${FIELD} min-w-0 flex-1 tabular-nums`}
            />
          ))}
        </FormRow>
      ))}
      <Alerts found={fields.flatMap(({ ends }) => ends.flatMap(({ found }) => found))} />
    </Group>
  );
}

const EXPRESSION_EXAMPLES = [
  "score >= 0.5",
  'class == "person"',
  'class == "vehicle" && score >= 0.6',
] as const;

/**
 * The expression that keeps an object when it is true, such as `score >= 0.4`. It is checked at every keystroke and
 * applied on Enter or when the field is left, and only if it compiles together with the ranges: a lane never runs
 * an expression that does not.
 */
function Expression({
  expression,
  ranges,
  onChange,
}: {
  expression: string;
  ranges: MeasureRanges;
  onChange: Change;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const text = draft ?? expression;
  const found = problems(text, ranges);
  const apply = (next?: string) => {
    const candidate = next ?? draft;
    if (candidate === null) return;
    if (problems(candidate, ranges).length > 0) return;
    setDraft(null);
    if (candidate !== expression) onChange({ expression: candidate });
  };
  const id = useId();
  const hintId = useId();
  return (
    <Group label="Filter expression">
      <FormRow label="Filter expression" id={id}>
        <input
          id={id}
          type="text"
          value={text}
          placeholder='e.g. score >= 0.5 && class == "person"'
          aria-describedby={showHelp ? hintId : undefined}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={found.length > 0}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => apply()}
          onKeyDown={(event) => event.key === "Enter" && apply()}
          className={`${FIELD} min-w-0 flex-1 font-mono`}
        />
      </FormRow>
      <div className="col-span-full flex items-center justify-between">
        <button
          type="button"
          aria-expanded={showHelp}
          onClick={() => setShowHelp((open) => !open)}
          className="cursor-pointer rounded-control border-0 bg-transparent p-0 text-small text-muted hover:text-fg focus-ring"
        >
          {showHelp ? "Hide syntax & examples" : "Syntax & examples"}
        </button>
      </div>
      {showHelp && (
        <>
          <p id={hintId} className="col-span-full m-0 text-small text-muted">
            Fields: <code className="font-mono">score</code>,{" "}
            <code className="font-mono">confidence</code>, <code className="font-mono">class</code>,{" "}
            <code className="font-mono">id</code>, <code className="font-mono">box.w</code>,{" "}
            <code className="font-mono">attr.&lt;name&gt;</code> · Ops:{" "}
            <code className="font-mono">== != &gt;= &lt;= &amp;&amp; || !</code>
          </p>
          <div className="col-span-full flex flex-wrap items-center gap-xs">
            <span className="text-small text-muted">Examples:</span>
            {EXPRESSION_EXAMPLES.map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => apply(sample)}
                className="cursor-pointer rounded-control border border-line bg-control px-s py-0.5 font-mono text-small text-fg hover:bg-hover focus-ring"
              >
                {sample}
              </button>
            ))}
          </div>
        </>
      )}
      <Alerts found={found} />
    </Group>
  );
}

/** Which objects the lane shows: by class, by score and confidence range, and by an expression over their fields. */
export function LaneMenuFilter({ lane, onChange }: { lane: LaneState; onChange: Change }) {
  const { filter, ranges, expression } = lane.settings;
  // Anything stored can be cleared, including a class override the lane's file has no class for.
  const stored =
    Object.keys(filter).length > 0 ||
    MEASURES.some((measure) => bounded(ranges, measure)) ||
    !!expression;
  // Resetting remounts the fields, which drops what was typed and not applied.
  const [round, setRound] = useState(0);
  const { values } = useSettings();
  return (
    <Form>
      <Ranges key={`ranges${round}`} expression={expression} ranges={ranges} onChange={onChange} />
      <Expression
        key={`expression${round}`}
        expression={expression}
        ranges={ranges}
        onChange={onChange}
      />
      <Classes options={classOptions(lane)} filter={filter} onChange={onChange} />
      <div className="sticky -bottom-m z-10 col-span-full mt-s flex items-start justify-between gap-s border-t border-line bg-popup py-s">
        <MakeDefault
          setting={DEFAULT_OBJECT_FILTER}
          value={{ filter, ranges, expression }}
          isDefault={sameFilter(lane.settings, savedFilter(values))}
        />
        <Button
          disabled={!stored}
          onClick={() => {
            setRound(round + 1);
            onChange({ filter: {}, ranges: OPEN_RANGES, expression: "" });
          }}
        >
          Reset
        </Button>
      </div>
    </Form>
  );
}
