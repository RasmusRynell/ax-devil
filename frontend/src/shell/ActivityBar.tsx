import { scopeOf } from "../client/commands";
import type { CommandId } from "../generated/settings";
import { Icon } from "../kit/Icon";
import { IconButton } from "../kit/IconButton";
import { usePluginListing } from "../plugins/listing";
import { usePluginRegistry } from "../plugins/registry";
import { useAllowed, useOwnerSeat } from "../session/session";
import { useSettings } from "../client/settings";
import { ACTIVITY, pluginItem, type ActivityItem } from "./views";

interface Props {
  /** The view shown in the open sidebar, or null while it is hidden. */
  active: string | null;
  /** The plugin views open in the main split area. */
  activeMain?: ReadonlySet<string>;
  onSelect: (item: ActivityItem) => void;
}

/**
 * The left-edge icon strip: views at the top, plugins' after them, other windows at the bottom. A view that needs attention carries a
 * warning mark on its icon and says why in its tooltip: Plugins, while any plugin failed to load.
 */
export function ActivityBar({ active, activeMain, onSelect }: Props) {
  const allowed = useAllowed();
  const owner = useOwnerSeat();
  const { failed } = usePluginListing();
  const { sidebar, main, errors } = usePluginRegistry();
  const plugins = [
    ...sidebar.map((mount) => pluginItem(mount, "view")),
    ...main.map((mount) => pluginItem(mount, "main")),
  ];
  const { shortcuts } = useSettings();
  const totalFailed = failed + errors.size;
  const warnings: Record<string, string> =
    totalFailed > 0 ? { plugins: `${totalFailed} failed to load` } : {};
  const button = (item: ActivityItem) => {
    if (item.id === "favorites" && !owner) return null;
    const warning = warnings[item.id];
    const pressed =
      item.opens === "view"
        ? active === item.id
        : item.opens === "main"
          ? Boolean(activeMain?.has(item.id))
          : undefined;
    return (
      <span key={item.id} className="relative flex">
        <IconButton
          icon={item.icon}
          data-cursor-id={`activity:${item.id}`}
          label={warning ? `${item.label}: ${warning}` : item.label}
          shortcut={item.opens === "command" ? shortcuts[item.id as CommandId] : null}
          disabled={!allowed[item.opens === "command" ? scopeOf(item.id) : "view"]}
          className="size-activity border-transparent aria-pressed:border-accent max-sm:border-b-edge sm:border-l-edge"
          aria-pressed={pressed}
          onClick={() => onSelect(item)}
        />
        {warning && (
          <Icon
            name="triangle-alert"
            className="pointer-events-none absolute right-xs bottom-xs scale-60 text-caution"
          />
        )}
      </span>
    );
  };
  return (
    <nav
      aria-label="Activity"
      data-cursor-region="activityBar"
      className="flex shrink-0 justify-between border-b border-line bg-panel sm:flex-col sm:border-r sm:border-b-0"
    >
      <div className="flex sm:flex-col">
        {ACTIVITY.top.map(button)}
        {plugins.length > 0 && (
          <span aria-hidden="true" className="m-m rounded-full border border-line-strong" />
        )}
        {plugins.map(button)}
      </div>
      <div className="flex sm:flex-col">{ACTIVITY.bottom.map(button)}</div>
    </nav>
  );
}
