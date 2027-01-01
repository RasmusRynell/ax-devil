import { useContext, useState } from "react";
import { command, scopeOf } from "../client/commands";
import { SearchField } from "../kit/Fields";
import { Icon } from "../kit/Icon";
import { Menu, type MenuEntry } from "../kit/Menu";
import { Popover } from "../kit/Popover";
import { RunCommandContext } from "../plugins/RunDialog";
import { useHandlers } from "../resolvers/useHandlers";
import { useAllowed, useOwnerSeat } from "../session/session";
import { AddPlaylistDialog } from "./AddPlaylistDialog";

const RESOLVER = "resolver:";
const EMPTY: ReadonlySet<string> = new Set();

function PlaylistChoices({
  entries,
  onChoose,
}: {
  entries: MenuEntry[];
  onChoose: (id: string) => void;
}) {
  const { handlers } = useHandlers();
  const resolvers = handlers?.resolvers ?? [];
  const allowed = useAllowed();
  const items = resolvers.map(({ id, display_name, description, plugin }): MenuEntry => ({
    kind: "action",
    id: `${RESOLVER}${id}`,
    label: display_name,
    tip: [description.split(/\s+/).filter(Boolean).join(" "), plugin && `From ${plugin}.`]
      .filter(Boolean)
      .join("\n"),
    disabled: !allowed[scopeOf("add-playlist")],
  }));
  const choices = [...entries];
  if (items.length) choices.splice(2, 0, { kind: "submenu", label: "Playlist Resolvers", items });
  return <Menu entries={choices} checked={EMPTY} onSelect={({ id }) => onChoose(id)} />;
}

/** Commands that add to this document. Resolver discovery runs only while its menu is open. */
function AddSource({ addLive }: { addLive?: () => void }) {
  const owner = useOwnerSeat();
  const allowed = useAllowed();
  const run = useContext(RunCommandContext);
  const [resolver, setResolver] = useState<string | null>(null);
  const ids = addLive ? (["add-live-stream"] as const) : (["add-video", "add-playlist"] as const);
  const entries: MenuEntry[] = ids.map((id) => ({
    kind: "action",
    id,
    label: command(id).label,
    disabled: !allowed[scopeOf(id)],
  }));
  if (owner)
    entries.push({ kind: "separator" }, { kind: "action", id: "favorites", label: "Favorites" });
  return (
    <div data-cursor-id="sources:add">
      <Popover
        label="Add source"
        trigger={<Icon name="plus" />}
        className="square-row justify-center rounded-control"
      >
        {(close) => {
          const choose = (id: string) => {
            close();
            if (id.startsWith(RESOLVER)) setResolver(id.slice(RESOLVER.length));
            else if (id === "add-live-stream") addLive?.();
            else run(id);
          };
          return addLive ? (
            <Menu entries={entries} checked={EMPTY} onSelect={({ id }) => choose(id)} />
          ) : (
            <PlaylistChoices entries={entries} onChoose={choose} />
          );
        }}
      </Popover>
      {resolver !== null && (
        <AddPlaylistDialog initial={{ resolver }} onClose={() => setResolver(null)} />
      )}
    </div>
  );
}

/** The same toolbar in either mode. A mark identifies a non-default sort or filter even with the menu closed. */
export function SourceToolbar<T extends string>({
  addLive,
  placeholder = "Search",
  query,
  onQuery,
  orders,
  order,
  onOrder,
  filters,
  checked,
  filtered,
  onFilter,
}: {
  addLive?: () => void;
  placeholder?: string;
  query: string;
  onQuery: (value: string) => void;
  orders: readonly (readonly [T, string])[];
  order: T;
  onOrder: (id: T) => void;
  filters: MenuEntry[];
  checked: readonly string[];
  filtered: boolean;
  onFilter: (id: string) => void;
}) {
  const active = filtered || order !== orders[0]?.[0];
  const entries: MenuEntry[] = [
    { kind: "heading", label: "Sort by" },
    ...orders.map(([id, label]): MenuEntry => ({ kind: "check", id, label })),
    ...(filters.length ? [{ kind: "separator" } as const, ...filters] : []),
  ];
  return (
    <div className="flex shrink-0 items-center gap-s">
      <SearchField
        placeholder={placeholder}
        query={{ value: query, onChange: onQuery }}
        className="min-w-0 flex-1"
      />
      <div className="relative" data-cursor-id="sources:filters">
        <Popover
          label="Sort and filter"
          trigger={<Icon name="sliders-horizontal" />}
          className="square-row justify-center rounded-control"
        >
          {(close) => (
            <Menu
              entries={entries}
              checked={new Set([order, ...checked])}
              onSelect={({ id }) => {
                const sort = orders.find(([key]) => key === id);
                if (sort) onOrder(sort[0]);
                else onFilter(id);
                close();
              }}
            />
          )}
        </Popover>
        {active && (
          <span
            role="img"
            aria-label="Custom sort or filters"
            className="pointer-events-none absolute top-xs right-xs size-s rounded-full bg-accent"
          />
        )}
      </div>
      <AddSource addLive={addLive} />
    </div>
  );
}
