import { useEffect, useRef, useState } from "react";
import { menusFor } from "../client/commands";
import { Icon } from "../kit/Icon";
import { QUIET } from "../kit/look";
import { Menu, type MenuCommand } from "../kit/Menu";
import { usePluginRegistry } from "../plugins/registry";
import { usePluginCommands, usePluginListing } from "../plugins/listing";
import { useAllowed, useView } from "../session/session";
import { useSettings } from "../client/settings";
import { useRecents } from "../client/recents";

interface Props {
  checked: ReadonlySet<string>;
  activeMain: ReadonlySet<string>;
  onMain: (id: string) => void;
  wired: ReadonlySet<string>;
  onSelect: (command: MenuCommand) => void;
}

const FIRST_ITEM = '[role="menu"] [role^="menuitem"]:not(:disabled)';

/**
 * The in-page menu bar. Alt focuses it, Left and Right move between menus, Down opens one, Escape closes it, and
 * hovering another menu while one is open switches to it.
 */
export function MenuBar({ checked, activeMain, onMain, wired, onSelect }: Props) {
  const [open, setOpen] = useState<number | null>(null);
  const recents = useRecents(open !== null);
  const [sidebar, setSidebar] = useView("sidebar");
  const registry = usePluginRegistry();
  const failed = usePluginListing().failed + registry.errors.size;
  const allowed = useAllowed();
  // Mounts and commands may share a plugin-local name. Keep their actions distinct.
  const views = [
    ...registry.sidebar.map(({ fullId, title }) => ({
      id: `sidebar:${fullId}`,
      plugin: fullId,
      label: title,
      active:
        sidebar.open && typeof sidebar.view !== "string" && sidebar.view.plugin.view === fullId,
      show: () => setSidebar({ view: { plugin: { view: fullId } }, open: true }),
    })),
    ...registry.main.map(({ fullId, title }) => ({
      id: `main:${fullId}`,
      plugin: fullId,
      label: title,
      active: activeMain.has(fullId),
      show: () => onMain(fullId),
    })),
  ];
  const marks = new Set([
    ...checked,
    ...views.filter((view) => view.active).map((view) => view.id),
  ]);
  const menus = menusFor(
    allowed,
    wired,
    useSettings().shortcuts,
    recents,
    usePluginCommands(),
    views.map(({ id, label, plugin }) => ({
      kind: "check",
      id,
      label,
      plugin,
      disabled: !allowed.view,
    })),
  );
  // Only one menu button is a Tab stop, so Tab leaves the bar instead of walking through it.
  const [tabStop, setTabStop] = useState(0);
  const bar = useRef<HTMLDivElement>(null);
  const focusItem = useRef(false);
  const tops = () => [...(bar.current?.querySelectorAll<HTMLElement>("[data-top]") ?? [])];

  useEffect(() => {
    if (open !== null && focusItem.current)
      bar.current?.querySelector<HTMLElement>(FIRST_ITEM)?.focus();
    focusItem.current = false;
  }, [open]);

  useEffect(() => {
    let altAlone = false;
    const down = (event: KeyboardEvent) => {
      altAlone = event.key === "Alt" && !event.repeat;
    };
    const up = (event: KeyboardEvent) => {
      if (event.key === "Alt" && altAlone) tops()[0]?.focus();
      altAlone = false;
    };
    const outside = (event: PointerEvent) => {
      if (!bar.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener("keydown", down);
    document.addEventListener("keyup", up);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", down);
      document.removeEventListener("keyup", up);
      document.removeEventListener("pointerdown", outside);
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent) => {
    const buttons = tops();
    const focused = (event.target as HTMLElement).closest<HTMLElement>("[data-top]");
    const current = open ?? (focused ? buttons.indexOf(focused) : -1);
    if (event.key === "Escape" && open !== null) {
      setOpen(null);
      buttons[open]?.focus();
    } else if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && current >= 0) {
      const next =
        (current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
      if (open !== null) setOpen(next);
      buttons[next]?.focus();
    } else if (event.key === "ArrowDown" && focused) {
      const index = buttons.indexOf(focused);
      if (open === index) bar.current?.querySelector<HTMLElement>(FIRST_ITEM)?.focus();
      else {
        focusItem.current = true;
        setOpen(index);
      }
    } else return;
    event.preventDefault();
  };

  return (
    <div
      ref={bar}
      role="menubar"
      aria-label="Menu"
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        if (!bar.current?.contains(event.relatedTarget)) setOpen(null);
      }}
      className="flex h-full items-center gap-xs px-s max-sm:px-0 [-webkit-app-region:no-drag]"
    >
      {menus.map((menu, index) => (
        <div key={menu.label} className="relative">
          <button
            type="button"
            role="menuitem"
            data-top
            data-cursor-id={`menu:${menu.label}`}
            aria-haspopup="menu"
            aria-expanded={open === index}
            tabIndex={tabStop === index ? 0 : -1}
            onFocus={() => setTabStop(index)}
            onClick={() => setOpen(open === index ? null : index)}
            onMouseEnter={() => open !== null && setOpen(index)}
            className={`${QUIET} whitespace-nowrap max-sm:px-s aria-expanded:bg-hover`}
          >
            {menu.label}
            {menu.label === "Plugins" && failed > 0 && (
              <span
                role="img"
                aria-label={`${failed} failed to load`}
                title={`${failed} failed to load`}
              >
                <Icon name="triangle-alert" className="text-caution" />
              </span>
            )}
          </button>
          {open === index && (
            <div
              data-cursor-region="popup"
              className="absolute top-full left-0 z-10 max-h-[calc(100vh-var(--spacing-bar))] min-w-max overflow-y-auto rounded-popup border border-line-strong bg-popup p-xs shadow-popup"
            >
              <Menu
                entries={menu.entries}
                checked={marks}
                onSelect={(command) => {
                  setOpen(null);
                  const mount = views.find(({ id }) => id === command.id);
                  if (mount) mount.show();
                  else onSelect(command);
                }}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
