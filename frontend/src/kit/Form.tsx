import { useId, type ReactNode } from "react";
import { BrowseButton } from "./Button";
import { Dropdown, type DropdownOption } from "./Dropdown";
import { Checkbox, useSelectOnOpen } from "./Fields";
import { FIELD } from "./look";
import { Refusal } from "./Refusal";
import { SectionCaption } from "./SectionCaption";

/** Rows of a label and its control: one label column as wide as the longest label, up to `spacing-label`, the controls filling the rest. */
const GRID =
  "grid min-w-0 grid-cols-[fit-content(var(--spacing-label))_minmax(0,1fr)] gap-x-l gap-y-s @max-sm:grid-cols-[minmax(0,1fr)]";

/**
 * A form of labelled rows. The labels sit in one column left of the controls; in a container too narrow for both,
 * each label sits over its control. Rows are `FormInput`, `FormPath`, `FormSelect`, `FormCombo`, `FormRow` around any
 * other control, `FormCheck`, with `FormSection` captions between them. Text boxes, drop-downs and paths fill the
 * control column; a segmented control keeps its own width at its left. `paged` is for a form that is one `FormStack`:
 * it gives way to the flex column around it, and each page scrolls by itself.
 */
export function Form({ paged = false, children }: { paged?: boolean; children: ReactNode }) {
  return (
    <div
      data-paged={paged || undefined}
      className={`group/form @container min-w-0 ${paged ? "flex min-h-0 flex-1 flex-col" : ""}`}
    >
      <div className={`${GRID} ${paged ? "min-h-0 flex-1 grid-rows-[minmax(0,1fr)]" : ""}`}>
        {children}
      </div>
    </div>
  );
}

/**
 * A caption across the whole form, flush with the labels, that names the group of rows after it. With `children`
 * the rows are inside it, a group that shares the form's columns and is named by the caption; `action` sits at the
 * caption's right edge.
 */
export function FormSection({
  heading,
  action,
  children,
}: {
  heading: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const grouped = children !== undefined;
  const caption = (
    <div className={`col-span-full -ml-m ${grouped ? "" : "mt-m first:mt-0"}`}>
      <SectionCaption heading={heading} action={action} plain />
    </div>
  );
  return grouped ? (
    <div
      role="group"
      aria-label={heading}
      className="col-span-full mt-m grid grid-cols-subgrid gap-y-s first:mt-0"
    >
      {caption}
      {children}
    </div>
  ) : (
    caption
  );
}

/**
 * Pages of rows that share the form's columns, so their labels line up with the rows around them. Only the `current`
 * page shows, and the stack is as tall as its tallest page, so the form keeps its size from page to page. Put it in
 * a box that scrolls when the window cannot hold that height, or in a `paged` form where each page scrolls, so a short
 * page never scrolls into the room a taller one needs. With a `panelId` the pages are the panels of tabs: the current
 * one is the tab panel with that id.
 */
export function FormStack({
  current,
  pages,
  panelId,
}: {
  current: string;
  pages: Record<string, ReactNode>;
  panelId?: string;
}) {
  return (
    <div className="col-span-full grid min-h-0 grid-cols-subgrid grid-rows-[minmax(0,1fr)]">
      {Object.entries(pages).map(([name, rows]) => {
        const shown = name === current;
        return (
          <div
            key={name}
            id={panelId && shown ? panelId : undefined}
            role={panelId && shown ? "tabpanel" : undefined}
            aria-label={panelId && shown ? name : undefined}
            inert={!shown}
            aria-hidden={shown ? undefined : true}
            // Positioned, so the hidden radios of a toggle further down stay in their page.
            className={`relative col-span-full row-start-1 grid grid-cols-subgrid content-start gap-y-s group-data-paged/form:overflow-y-auto group-data-paged/form:[scrollbar-gutter:stable] ${shown ? "" : "invisible"}`}
          >
            {rows}
          </div>
        );
      })}
    </div>
  );
}

interface RowProps {
  label: string;
  /** What sits after the label, such as a mark. */
  marker?: ReactNode;
  /** Shows a subtle required asterisk beside the label so required fields are scannable before submission. */
  required?: boolean;
  /** The id of the control, which the label names. */
  id?: string;
  /** The control, then anything that sits after it in the row. */
  children: ReactNode;
  /** A line under the control, such as a question about it. */
  note?: ReactNode;
  /** Why the value is refused, under the note; the control with this `id` is then invalid and described by it. */
  error?: string;
  /** The id of the control its error describes, when it is not the one the label names. */
  errorFor?: string;
}

/** The id of the refusal in the row whose control has `id`. */
const errorId = (id: string) => `${id}-error`;

/** What a control says about itself: whether its row needs a value, and the refusal that describes it. */
export function controlAria(
  id: string,
  { required, error, describedBy }: { required?: boolean; error?: string; describedBy?: string },
) {
  return {
    "aria-required": required || undefined,
    "aria-invalid": error ? true : undefined,
    "aria-describedby":
      [describedBy, error ? errorId(id) : undefined].filter(Boolean).join(" ") || undefined,
  };
}

/**
 * The vertical rhythm of a row whose label stacks over its control: a gap above it, tighter in a short window, none
 * for the first. A row that is not a `FormRow` but sits among them follows it.
 */
export const STACKED_GAP =
  "@max-sm:mt-m [@media(max-height:20rem)]:@max-sm:mt-s @max-sm:first:mt-0";

/**
 * A label and any control: the row the other `Form` rows are made of. `id` is the control's, when it can be named. The
 * refusal sits under the control beside its label, and on the label's own line when the label stacks over the control,
 * so an error adds no height there.
 */
export function FormRow({
  label,
  marker,
  required,
  id,
  children,
  note,
  error,
  errorFor,
}: RowProps) {
  return (
    <div
      className={`col-span-full grid grid-cols-subgrid gap-y-xs @max-sm:grid-cols-[auto_minmax(0,1fr)] @max-sm:gap-y-s ${STACKED_GAP}`}
    >
      <label
        htmlFor={id}
        className="col-start-1 row-start-1 flex min-h-row min-w-0 items-center gap-s self-start [overflow-wrap:anywhere]"
      >
        <span
          className={required ? "after:ml-xs after:text-danger after:content-['*']" : undefined}
        >
          {label}
        </span>
        {marker}
      </label>
      <div className="col-start-2 row-start-1 flex min-w-0 flex-col gap-xs @max-sm:col-span-2 @max-sm:col-start-1 @max-sm:row-start-2">
        <div className="flex min-w-0 items-center gap-s">{children}</div>
        {note}
      </div>
      {error && (
        <div className="col-start-2 row-start-2 min-w-0 @max-sm:row-start-1 @max-sm:justify-self-end">
          <Refusal id={(errorFor ?? id) && errorId((errorFor ?? id)!)} reason={error} />
        </div>
      )}
    </div>
  );
}

/** A box to tick across the whole row, its label after it, so a long label never widens the label column. */
export function FormCheck({
  label,
  marker,
  checked,
  onChange,
  disabled,
  title,
  note,
}: {
  label: string;
  marker?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title?: string;
  note?: ReactNode;
}) {
  return (
    <div className="col-span-full flex min-w-0 flex-col gap-xs">
      <Checkbox
        leading
        label={
          <span className="flex items-center gap-s [overflow-wrap:anywhere]">
            {label}
            {marker}
          </span>
        }
        checked={checked}
        onChange={onChange}
        disabled={disabled}
        title={title}
        className="min-h-row"
      />
      {note && (
        <div className="flex gap-m">
          <span aria-hidden className="w-icon shrink-0" />
          {note}
        </div>
      )}
    </div>
  );
}

interface Common {
  label: string;
  marker?: ReactNode;
  /** Sits after the control. */
  extra?: ReactNode;
  note?: ReactNode;
  /** The value is needed: the control says so to assistive technology. */
  required?: boolean;
  /** Why the value is refused; shown under the control, which is then invalid. */
  error?: string;
  disabled?: boolean;
  /** Shown as a tooltip on the control. */
  title?: string;
}

/**
 * A labelled text box that fills its row; `masked` hides what is typed, `suggestions` are offered to pick from, each
 * as `[value, name]`, while any text stays allowed, and `describedBy` names a note about it.
 */
export function FormInput({
  label,
  marker,
  value,
  onChange,
  placeholder,
  masked = false,
  selectOnOpen = false,
  suggestions,
  describedBy,
  extra,
  note,
  required,
  error,
  disabled,
  title,
}: Common & {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  masked?: boolean;
  /** Takes the focus with its text selected once it is on screen, as an edit of this value starts. */
  selectOnOpen?: boolean;
  suggestions?: readonly (readonly [string, string])[];
  describedBy?: string;
}) {
  const id = useId();
  const list = `${id}-suggestions`;
  const input = useSelectOnOpen(selectOnOpen);
  return (
    <FormRow label={label} marker={marker} required={required} id={id} note={note} error={error}>
      <input
        ref={input}
        id={id}
        type={masked ? "password" : "text"}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        title={title}
        autoComplete="off"
        spellCheck={false}
        list={suggestions?.length ? list : undefined}
        {...controlAria(id, { required, error, describedBy })}
        onChange={(event) => onChange(event.target.value)}
        className={`${FIELD} min-w-0 flex-1`}
      />
      {suggestions?.length ? (
        <datalist id={list}>
          {suggestions.map(([suggestion, name]) => (
            <option key={suggestion} value={suggestion} label={name} />
          ))}
        </datalist>
      ) : null}
      {extra}
    </FormRow>
  );
}

/** A `FormInput` for a path, with the folder button after it where `browse` says how to choose one. */
export function FormPath({
  what,
  browse,
  ...input
}: Parameters<typeof FormInput>[0] & {
  /** What the button chooses, as in "Choose folder". */
  what: string;
  /** Runs the choice; without it there is no button. */
  browse?: () => void;
}) {
  return <FormInput {...input} extra={browse && <BrowseButton what={what} onBrowse={browse} />} />;
}

/** A labelled searchable drop-down over a closed set; `failed` marks the chosen status line as an error. */
export function FormSelect<T extends string>({
  label,
  marker,
  value,
  options,
  onChange,
  failed = false,
  help,
  extra,
  note,
  required,
  error,
  disabled,
  title,
}: Common & {
  value: T;
  /** Each choice as `[value, label]`. */
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
  failed?: boolean;
  /** Help announced when the drop-down receives focus, and its tooltip. */
  help?: string;
}) {
  const id = useId();
  const aria = controlAria(id, { required, error });
  return (
    <FormRow label={label} marker={marker} required={required} id={id} note={note} error={error}>
      <Dropdown
        id={id}
        listLabel={label}
        value={value}
        options={options.map(([option, name]) => ({ value: option, label: name }))}
        onChange={onChange}
        disabled={disabled}
        failed={failed}
        title={help ?? title}
        ariaDescription={help}
        ariaRequired={aria["aria-required"]}
        ariaInvalid={aria["aria-invalid"]}
        ariaDescribedBy={aria["aria-describedby"]}
        className="flex-1"
      />
      {extra}
    </FormRow>
  );
}

/** One line of a `FormCombo` list; a disabled one is a status, not a choice. */
export type ComboOption = DropdownOption<string>;

/**
 * A labelled text box that also lists choices: any text stays allowed, and typing filters and highlights the best
 * match while picking a line puts its value in the box. `onOpen` runs as the list opens, so the caller can look again
 * for what it lists.
 */
export function FormCombo({
  label,
  marker,
  value,
  onChange,
  placeholder,
  options,
  onOpen,
  note,
  required,
  error,
  disabled,
}: Common & {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  options: readonly ComboOption[];
  onOpen?: () => void;
}) {
  const id = useId();
  const aria = controlAria(id, { required, error });
  return (
    <FormRow label={label} marker={marker} required={required} id={id} note={note} error={error}>
      <Dropdown
        id={id}
        listLabel={label}
        value={value}
        options={options}
        onChange={onChange}
        freeText
        placeholder={placeholder}
        disabled={disabled}
        ariaRequired={aria["aria-required"]}
        ariaInvalid={aria["aria-invalid"]}
        ariaDescribedBy={aria["aria-describedby"]}
        onOpen={onOpen}
        className="flex-1"
      />
    </FormRow>
  );
}
