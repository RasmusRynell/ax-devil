import { useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Icon } from "./Icon";
import type { IconName } from "./icons";
import { CONTROL, EDGE, PRIMARY, SQUARE } from "./look";
import { Menu, type MenuCommand, type MenuEntry } from "./Menu";
import { Popup } from "./Popup";

interface BaseProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  /** `small` is the compact action beside a field or in a row: small text at the same height. */
  size?: "small";
  /** Filled with the accent; defaults to `type === "submit"`. Pass `false` for inline sidebar forms that should stay outlined. */
  primary?: boolean;
}

type Props = BaseProps &
  (
    | { icon?: IconName; children: ReactNode; label?: never }
    | { icon: IconName; label: string; children?: never }
  );

/**
 * The action button, outlined; `type="submit"` is the Enter action, the primary one, filled with the accent unless
 * `primary={false}`. With `label` and no children it is icon-only: a square whose accessible name and tooltip are the label.
 */
export function Button({
  icon,
  label,
  size,
  primary,
  children,
  className = "",
  type = "button",
  ...rest
}: Props) {
  const look = (primary ?? type === "submit") ? PRIMARY : `${CONTROL} ${EDGE}`;
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={`${look} ${label === undefined ? "" : SQUARE} ${size === "small" ? "text-small" : ""} ${className}`}
      {...rest}
    >
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

const NOTHING_CHECKED: ReadonlySet<string> = new Set();

interface MenuButtonProps {
  /** The button's text, shown before the chevron; with `icon`, its accessible name. */
  label: string;
  /** Makes it an icon-only square, for a bar too narrow for text. */
  icon?: IconName;
  entries: readonly MenuEntry[];
  /** The ids of the `check` entries that are checked. */
  checked?: ReadonlySet<string>;
  onSelect: (command: MenuCommand) => void;
  disabled?: boolean;
  /** What the button does, on hover. */
  title?: string;
  /** The menu's right edge lines up with the button's, for a button at the right of its container. */
  alignEnd?: boolean;
}

/** A button that opens `entries` as a menu below it at once, closing on a choice or Escape and returning focus to it. */
export function MenuButton({
  label,
  icon,
  entries,
  checked = NOTHING_CHECKED,
  onSelect,
  disabled,
  title,
  alignEnd = false,
}: MenuButtonProps) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  return (
    <span ref={wrap} className="relative inline-block">
      <Button
        size="small"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={icon && label}
        title={title ?? (icon && label)}
        disabled={disabled}
        onClick={() => setOpen((now) => !now)}
        className={icon ? SQUARE : ""}
      >
        {icon ? (
          <Icon name={icon} />
        ) : (
          <>
            {label}
            <Icon name="chevron-down" />
          </>
        )}
      </Button>
      {open && (
        <Popup
          boundary={wrap}
          onClose={() => setOpen(false)}
          className={`absolute top-full z-10 min-w-max ${alignEnd ? "right-0" : "left-0"}`}
        >
          <Menu
            entries={entries}
            checked={checked}
            onSelect={(command) => {
              setOpen(false);
              wrap.current?.querySelector("button")?.focus();
              onSelect(command);
            }}
          />
        </Popup>
      )}
    </span>
  );
}

/** The square folder button after a path field; `what` names the thing chosen, as in "Choose video file". */
export function BrowseButton({ what, onBrowse }: { what: string; onBrowse: () => void }) {
  return <Button icon="folder" label={`Choose ${what}`} onClick={onBrowse} />;
}
