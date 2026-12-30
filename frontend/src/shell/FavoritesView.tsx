import { useEffect, useId, useRef, useState } from "react";
import { casefold } from "../casefold";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import { refusalOf, useResource } from "../client/resource";
import type { Favorite, FavoriteChange, FavoriteLaunch } from "../generated/api";
import { MenuButton } from "../kit/Button";
import { ChoiceDialog } from "../kit/ChoiceDialog";
import { SearchField } from "../kit/Fields";
import { KIND } from "../kit/look";
import { Refusal } from "../kit/Refusal";
import { useLaunchPluginFavorite } from "../plugins/PluginFavoriteDialog";
import { resolvePlaylists } from "../resolvers/resolve";
import { useCan, useCommand, useSessionId } from "../session/session";
import { FavoriteEditor, NEW_FAVORITE, type FavoriteDraft } from "./FavoriteEditor";
import { TreeList, type Placed, type RowLook } from "./tree/TreeList";
import { useTreeMenu } from "./tree/useTreeMenu";
import { checkFiles } from "./useFileProblems";

function describe(launch: FavoriteLaunch): Pick<RowLook, "mark" | "detail"> {
  if (launch.type === "plugin")
    return {
      mark: { icon: "plug", className: "text-muted" },
      detail: `Plugin · ${launch.command}`,
    };
  const { recipe } = launch;
  switch (recipe.type) {
    case "Live":
      return {
        mark: { icon: "video", className: KIND.live },
        detail: recipe.host ? `Live · ${recipe.host}` : "Live",
      };
    case "Playlist":
      return {
        mark: { icon: "list-video", className: KIND.playlist },
        detail: `Playlist · ${recipe.resolver}`,
      };
    case "Video":
      return {
        mark: { icon: "square-play", className: KIND.video },
        detail: `Video · ${recipe.overlays.length} ${recipe.overlays.length === 1 ? "overlay" : "overlays"}`,
      };
  }
}

function place(row: Favorite, index: number, all: Favorite[]): Placed<Favorite> {
  return {
    row,
    key: row.id,
    parent: null,
    expanded: null,
    level: 1,
    position: index + 1,
    siblings: all.length,
    can: { edit: true, remove: true, menu: true, info: false },
    look: {
      ...describe(row.launch),
      label: row.name,
      title: `Launch ${row.name}`,
      dim: false,
      open: false,
      buttons: [
        { id: "edit", icon: "sliders-horizontal", label: "Edit", plain: true, disabled: false },
        {
          id: "duplicate",
          icon: "copy",
          label: "Duplicate",
          plain: true,
          disabled: false,
          faint: true,
        },
        {
          id: "remove",
          icon: "trash-2",
          label: "Delete",
          plain: true,
          disabled: false,
          faint: true,
        },
      ],
    },
  };
}

/** The Owner's named launches, independent of the current workspace. */
export function FavoritesView({ onLaunch }: { onLaunch?: () => void } = {}) {
  const { value, error, apply } = useResource("recents", "GET /api/favorites");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<FavoriteDraft | null>(null);
  const [removing, setRemoving] = useState<Favorite | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const prefix = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const command = useCommand();
  const canLaunch = useCan("content");
  const session = useSessionId();
  const runPlugin = useLaunchPluginFavorite();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [session]);
  const needle = casefold(query.trim());
  const rows = (value ?? [])
    .filter(
      ({ name, launch }) =>
        !needle ||
        casefold(name).includes(needle) ||
        casefold(describe(launch).detail).includes(needle),
    )
    .map(place);

  const change = async (request: FavoriteChange) => {
    const result = await ask("POST /api/favorites", { request });
    if (!result.ok) throw new Error(reasonOf(result.error));
    apply(result.value);
    setProblem(null);
    if (request.type !== "remove") setQuery("");
  };
  const launch = async ({ launch, name }: Favorite, signal: AbortSignal) => {
    if (!canLaunch) throw new Error("Connect as an Owner to launch favorites.");
    if (launch.type === "plugin") return runPlugin(launch);
    const { recipe } = launch;
    if (!session) throw new Error("Connect to a session first.");
    if (recipe.type === "Playlist") {
      const answer = await resolvePlaylists(recipe.resolver, recipe.settings, session, signal);
      if (signal.aborted) return;
      if (!answer.ok) throw new Error(reasonOf(answer.error));
      await command({
        type: "content",
        command: { type: "addResolved", item: answer.value.item, label: name },
      });
      return;
    }
    if (recipe.type === "Video") {
      const problems = await checkFiles(
        [recipe.path, ...recipe.overlays.map((o) => o.path)],
        signal,
      );
      if (signal.aborted) return;
      if (problems.size)
        throw new Error([...problems].map(([path, why]) => `${path}: ${why}`).join("; "));
    }
    await command({
      type: "content",
      command: { type: "addItems", items: [{ ...recipe, label: name }], open: true },
    });
  };
  const run = async (favorite: Favorite, remove = false) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(favorite.id);
    setProblem(null);
    try {
      if (remove) await change({ type: "remove", id: favorite.id });
      else {
        await launch(favorite, controller.signal);
        if (!controller.signal.aborted) onLaunch?.();
      }
    } catch (error) {
      if (!controller.signal.aborted) setProblem(reasonOf(refusalOf(error)));
    } finally {
      pending.current = null;
      setBusy(null);
    }
  };
  const act = (favorite: Favorite, id: string) => {
    if (busy) return;
    if (id === "open") void run(favorite);
    else if (id === "remove") setRemoving(favorite);
    else if (id === "edit" || id === "duplicate") setDraft({ kind: id, favorite });
  };
  const menu = useTreeMenu(
    (key) => rows.find((row) => row.key === key)?.row,
    () => [
      { kind: "action", id: "open", label: "Launch" },
      { kind: "action", id: "edit", label: "Edit" },
      { kind: "action", id: "duplicate", label: "Duplicate" },
      { kind: "action", id: "remove", label: "Delete" },
    ],
    act,
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-s p-s">
      <div className="flex items-center gap-s">
        <SearchField
          placeholder="Search favorites"
          query={{ value: query, onChange: setQuery }}
          className="min-w-0 flex-1"
        />
        <MenuButton
          label="New"
          alignEnd
          entries={NEW_FAVORITE}
          disabled={busy !== null}
          onSelect={({ id }) => {
            const entry = NEW_FAVORITE.find((item) => item.id === id);
            if (entry) setDraft({ kind: entry.id });
          }}
        />
      </div>
      {error != null && <Refusal reason={reasonOf(refusalOf(error))} />}
      {problem && <Refusal reason={problem} />}
      {busy && (
        <span role="status" className="text-muted">
          Working…
        </span>
      )}
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        {value && !rows.length && (
          <p className="m-0 px-m text-muted">{needle ? "No matches" : "No favorites yet"}</p>
        )}
        {rows.length > 0 && (
          <TreeList
            label="Favorites"
            prefix={prefix}
            rows={rows}
            scroller={scroller}
            current={current}
            chords={false}
            singleClick
            onCurrent={setCurrent}
            onMove={(to) => {
              const at = to === "first" ? 0 : to === "last" ? rows.length - 1 : to;
              setCurrent(rows[Math.max(0, Math.min(rows.length - 1, at))].key);
            }}
            onFold={() => {}}
            onCommand={({ row }, id) => act(row, id)}
            onButton={({ row }, id) => act(row, id)}
            onMenu={({ key }, x, y, tree) => menu.open(key, x, y, tree)}
          />
        )}
      </div>
      {menu.popup}
      {draft && <FavoriteEditor draft={draft} change={change} onClose={() => setDraft(null)} />}
      {removing && (
        <ChoiceDialog
          title="Delete favorite"
          message={`Delete “${removing.name}”?`}
          choices={[
            { id: "delete", label: "Delete" },
            { id: "cancel", label: "Cancel" },
          ]}
          defaultId="cancel"
          onChoose={(id) => {
            setRemoving(null);
            if (id === "delete") void run(removing, true);
          }}
        />
      )}
    </div>
  );
}
