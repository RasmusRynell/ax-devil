import type { ItemRecipe, NewOverlayWire } from "../generated/api";

/** Display names only: the original lane label still identifies a lane, even when a sibling is hidden.
 * Only the host's projection has the video recipe. Never put these names in shared view state. */
export function comparisonNames(recipe?: ItemRecipe): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  if (recipe?.type !== "Video" || recipe.overlays.length < 2) return names;

  const files = new Map<string, NewOverlayWire[]>();
  for (const overlay of recipe.overlays) {
    const file = overlay.path.split(/[\\/]/).at(-1) ?? "";
    const group = files.get(file) ?? [];
    group.push(overlay);
    files.set(file, group);
  }
  for (const group of files.values()) {
    if (group.length < 2) continue;
    const paths = group.map(({ path }) => path.split(/[\\/]/).slice(0, -1).reverse());
    for (const [at, { label, path, handler }] of group.entries()) {
      if (!label) continue;
      // Skip shared subfolders. Include another parent only while a run is still ambiguous.
      let others = paths.filter((_, index) => group[index].path !== path);
      const hints: string[] = [];
      for (const [depth, folder] of paths[at].entries()) {
        if (!others.length) break;
        const same = others.filter((other) => other[depth] === folder);
        if (same.length < others.length && folder) hints.unshift(folder);
        others = same;
      }
      if (handler && group.some((other) => other.path === path && other.handler !== handler))
        hints.push(handler);
      if (hints.length) names.set(label, [label, ...hints].join(" · "));
    }
  }
  return names;
}
