import type { ReactNode } from "react";

/** A labelled on/off switch. The whole row toggles the setting. */
export function Switch({
  label,
  help,
  checked,
  disabled,
  onChange,
}: {
  label: ReactNode;
  /** Help announced when the switch receives focus. */
  help?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-target cursor-pointer items-center justify-between gap-m has-disabled:cursor-default has-disabled:text-disabled">
      {label}
      <input
        type="checkbox"
        role="switch"
        title={help}
        aria-description={help}
        aria-label={typeof label === "string" ? label : undefined}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="relative h-switch w-switch-track shrink-0 cursor-pointer appearance-none rounded-full border border-line-strong bg-control checked:border-accent checked:bg-accent focus-ring before:absolute before:top-1/2 before:left-xs before:size-(--text-body) before:-translate-y-1/2 before:rounded-full before:bg-muted before:transition-transform checked:before:translate-x-switch-thumb checked:before:bg-popup disabled:cursor-default disabled:border-line disabled:before:bg-disabled motion-reduce:before:transition-none"
      />
    </label>
  );
}
