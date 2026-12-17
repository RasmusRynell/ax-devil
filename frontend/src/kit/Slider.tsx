import { useId, useRef, type PointerEvent } from "react";

/** Rounds `value` to the precision of `step` and clamps it to `[min, max]`. */
function snap(value: number, min: number, max: number, step: number): number {
  const decimals = (String(step).split(".")[1] ?? "").length;
  const stepped = Math.round((value - min) / step) * step + min;
  return Number(Math.min(max, Math.max(min, stepped)).toFixed(decimals));
}

/** Fraction of `[min, max]` where `value` sits, clamped to `[0, 1]`. */
function ratioOf(value: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

/** CSS offset matching the center of a 14px native range thumb at `ratio` along its track. */
const thumbCenter = (ratio: number) => `calc(7px + (100% - 14px) * ${ratio})`;

/**
 * A single-thumb slider over `[min, max]` with a filled track and a tabular readout beside it.
 * Uses a native `<input type="range">` for keyboard, pointer, and assistive-technology fidelity.
 */
export function Slider({
  id,
  label,
  help,
  value,
  min,
  max,
  step,
  disabled = false,
  format = (v) => String(v),
  onChange,
}: {
  id?: string;
  label: string;
  help?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  /** Formats the numeric value for the readout and `aria-valuetext`. */
  format?: (value: number) => string;
  onChange: (value: number) => void;
}) {
  const fallbackId = useId();
  const inputId = id ?? fallbackId;
  const clamped = Math.min(max, Math.max(min, value));
  const fill = ratioOf(clamped, min, max);
  const text = format(clamped);
  return (
    <div className="flex min-h-row min-w-0 flex-1 items-center gap-m">
      <div className="relative flex h-5 min-w-0 flex-1 items-center">
        <div
          aria-hidden="true"
          className="pointer-events-none h-1.5 w-full overflow-hidden rounded-full bg-line-strong/45"
        >
          <div
            className={`h-full rounded-full ${disabled ? "bg-line-strong" : "bg-accent"}`}
            style={{ width: fill === 0 ? "0px" : thumbCenter(fill) }}
          />
        </div>
        <input
          id={inputId}
          type="range"
          min={min}
          max={max}
          step={step}
          value={clamped}
          disabled={disabled}
          aria-label={id ? undefined : label}
          aria-valuetext={text}
          aria-description={help}
          title={help}
          onChange={(event) => onChange(snap(Number(event.target.value), min, max, step))}
          className="range-input absolute inset-0 m-0 h-full w-full cursor-pointer disabled:cursor-default"
        />
      </div>
      <span
        aria-hidden="true"
        className={`min-w-[4.5ch] shrink-0 text-right text-small tabular-nums ${disabled ? "text-disabled" : "font-medium text-fg"}`}
      >
        {text}
      </span>
    </div>
  );
}

/**
 * A dual-thumb range slider over `[min, max]` where an end at the boundary represents an open bound (`null`).
 * Clicking anywhere on the track moves the nearest thumb; thumbs clamp against each other so `low <= high`.
 */
export function RangeSlider({
  label,
  min,
  max,
  step,
  value,
  invalid = false,
  disabled = false,
  format = (v) => v.toFixed(2),
  onChange,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: { readonly min: number | null; readonly max: number | null };
  invalid?: boolean;
  disabled?: boolean;
  /** Formats a bound value for the readout and `aria-valuetext`. */
  format?: (value: number) => string;
  onChange: (next: { readonly min: number | null; readonly max: number | null }) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const low = value.min === null ? min : Math.min(max, Math.max(min, value.min));
  const high = value.max === null ? max : Math.min(max, Math.max(low, value.max));
  const lowRatio = ratioOf(low, min, max);
  const highRatio = ratioOf(high, min, max);
  const isBounded = value.min !== null || value.max !== null;

  const commitLow = (raw: number) => {
    const next = Math.min(snap(raw, min, max, step), high);
    onChange({ min: next <= min ? null : next, max: value.max });
  };
  const commitHigh = (raw: number) => {
    const next = Math.max(snap(raw, min, max, step), low);
    onChange({ min: value.min, max: next >= max ? null : next });
  };

  const onTrackPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0 || (event.target as HTMLElement).tagName === "INPUT") return;
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const clicked = min + ratio * (max - min);
    const distLow = Math.abs(clicked - low);
    const distHigh = Math.abs(clicked - high);
    if (distLow < distHigh || (distLow === distHigh && clicked < low)) commitLow(clicked);
    else commitHigh(clicked);
  };

  const readout =
    value.min === null && value.max === null
      ? "Any"
      : value.min !== null && value.max === null
        ? `≥ ${format(value.min)}`
        : value.min === null && value.max !== null
          ? `≤ ${format(value.max)}`
          : `${format(value.min as number)}–${format(value.max as number)}`;

  // Keep the min thumb reachable when both thumbs meet near the upper end.
  const lowOnTop = low > (min + max) / 2;

  return (
    <div className="flex min-h-row min-w-0 flex-1 items-center gap-s">
      <span
        aria-hidden="true"
        className={`shrink-0 text-small tabular-nums ${disabled ? "text-disabled" : "text-muted"}`}
      >
        {min}
      </span>
      <div
        ref={trackRef}
        onPointerDown={onTrackPointerDown}
        className={`relative flex h-5 min-w-0 flex-1 items-center ${disabled ? "cursor-default" : "cursor-pointer"}`}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none relative h-1.5 w-full rounded-full bg-line-strong/45"
        >
          <div
            className={`absolute top-0 bottom-0 rounded-full ${
              disabled
                ? "bg-line-strong"
                : invalid
                  ? "bg-danger"
                  : isBounded
                    ? "bg-accent"
                    : "bg-accent/70"
            }`}
            style={{
              left: thumbCenter(lowRatio),
              right: thumbCenter(1 - highRatio),
            }}
          />
        </div>
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={low}
          disabled={disabled}
          aria-label={`${label} min`}
          aria-valuetext={value.min === null ? `${format(min)} (no minimum)` : format(low)}
          aria-invalid={invalid}
          onChange={(event) => commitLow(Number(event.target.value))}
          className={`range-input range-input-dual pointer-events-none absolute inset-0 m-0 h-full w-full ${lowOnTop ? "z-20" : "z-10"}`}
        />
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={high}
          disabled={disabled}
          aria-label={`${label} max`}
          aria-valuetext={value.max === null ? `${format(max)} (no maximum)` : format(high)}
          aria-invalid={invalid}
          onChange={(event) => commitHigh(Number(event.target.value))}
          className={`range-input range-input-dual pointer-events-none absolute inset-0 m-0 h-full w-full ${lowOnTop ? "z-10" : "z-20"}`}
        />
      </div>
      <span
        aria-hidden="true"
        className={`shrink-0 text-small tabular-nums ${disabled ? "text-disabled" : "text-muted"}`}
      >
        {max}
      </span>
      <span
        aria-hidden="true"
        className={`min-w-[8.5ch] shrink-0 text-right text-small tabular-nums ${
          disabled
            ? "text-disabled"
            : invalid
              ? "font-medium text-danger"
              : isBounded
                ? "font-medium text-accent"
                : "text-muted"
        }`}
      >
        {readout}
      </span>
    </div>
  );
}
