import type { Favorite, FavoriteChange, FavoriteLaunch, ItemRecipe } from "../generated/api";
import { PluginFavoriteDialog } from "../plugins/PluginFavoriteDialog";
import { AddLiveStreamDialog } from "./AddLiveStreamDialog";
import { AddPlaylistDialog } from "./AddPlaylistDialog";
import { AddVideoDialog } from "./AddVideoDialog";

export const NEW_FAVORITE = [
  { kind: "action", id: "Video", label: "Video and overlays" },
  { kind: "action", id: "Live", label: "Live camera" },
  { kind: "action", id: "Playlist", label: "Playlist or comparison" },
  { kind: "action", id: "plugin", label: "Plugin action" },
] as const;

export type FavoriteDraft =
  | { kind: (typeof NEW_FAVORITE)[number]["id"] }
  | { kind: "edit" | "duplicate"; favorite: Favorite };

/** The normal source editor, saving a named launch instead of adding an item. */
export function FavoriteEditor({
  draft,
  change,
  onClose,
}: {
  draft: FavoriteDraft;
  change: (request: FavoriteChange) => Promise<void>;
  onClose: () => void;
}) {
  const original = "favorite" in draft ? draft.favorite : undefined;
  const name = draft.kind === "duplicate" ? `${draft.favorite.name} (copy)` : original?.name;
  const save = (name: string, launch: FavoriteLaunch) =>
    change(
      draft.kind === "edit"
        ? { type: "edit", id: draft.favorite.id, name, launch }
        : { type: "create", name, launch },
    );
  const launch = original?.launch;
  if (draft.kind === "plugin" || launch?.type === "plugin") {
    return (
      <PluginFavoriteDialog
        initial={launch?.type === "plugin" && name ? { name, launch } : undefined}
        saveFavorite={save}
        onClose={onClose}
      />
    );
  }
  const recipe = launch?.recipe;
  const saveFavorite = (recipe: ItemRecipe) => {
    if (!recipe.label) throw new Error("Enter a favorite name.");
    return save(recipe.label, { type: "item", recipe });
  };
  const props = { saveFavorite, onClose };
  if (draft.kind === "Live" || recipe?.type === "Live")
    return (
      <AddLiveStreamDialog
        initial={recipe?.type === "Live" ? { ...recipe, label: name } : undefined}
        {...props}
      />
    );
  if (draft.kind === "Playlist" || recipe?.type === "Playlist")
    return (
      <AddPlaylistDialog
        initial={recipe?.type === "Playlist" ? { ...recipe, label: name } : undefined}
        {...props}
      />
    );
  return (
    <AddVideoDialog
      initial={recipe?.type === "Video" ? { ...recipe, label: name } : undefined}
      {...props}
    />
  );
}
