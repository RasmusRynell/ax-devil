import { useId, useMemo, useState, type RefObject } from "react";
import { casefold } from "../casefold";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import { refusalOf, useResource } from "../client/resource";
import type { OfflineChange, OfflineSetup } from "../generated/api";
import { useKept } from "../kit/keptState";
import { KIND } from "../kit/look";
import { Refusal } from "../kit/Refusal";
import { SectionCaption } from "../kit/SectionCaption";
import { useOwnerSeat } from "../session/session";
import { OfflinePreview } from "./OfflinePreview";
import { TreeList, type Placed } from "./tree/TreeList";

/** The backend's offline setups that match the Offline view's search, never requested by a Guest. */
export function useOfflineLibrary(offline: boolean, query: string) {
  const owner = useOwnerSeat();
  const enabled = offline && owner;
  const { value, error, apply } = useResource("recents", enabled ? "GET /api/offline" : null);
  const needle = casefold(query.trim());
  const matches = useMemo(
    () =>
      (value ?? []).filter(
        ({ name, recipe }) =>
          !needle ||
          casefold(name).includes(needle) ||
          casefold(JSON.stringify(recipe)).includes(needle),
      ),
    [needle, value],
  );
  const change = async (request: OfflineChange) => {
    const result = await ask("POST /api/offline", { request });
    if (!result.ok) throw new Error(reasonOf(result.error));
    apply(result.value);
  };
  return { enabled, matches, error, change, needle };
}

function summary({ recipe }: OfflineSetup) {
  if (recipe.type === "Video") {
    const folder = recipe.path.split(/[\\/]/).at(-2);
    const count = recipe.overlays.length;
    return [folder, count ? `${count} ${count === 1 ? "overlay" : "overlays"}` : null]
      .filter(Boolean)
      .join(" · ");
  }
  if (recipe.type !== "Playlist") return "";
  const parts = Object.values(recipe.settings).flatMap((value) => {
    if (typeof value === "string") return [value.split(/[\\/]/).filter(Boolean).at(-1)];
    if (Array.isArray(value))
      return value.map((entry) => (typeof entry === "string" ? entry.split("/").at(-1) : null));
    return [];
  });
  return parts.filter(Boolean).join(" · ") || recipe.resolver;
}

function place(setup: OfflineSetup, index: number, all: OfflineSetup[]): Placed<OfflineSetup> {
  const { recipe, favorite, name, id } = setup;
  const detail = summary(setup);
  return {
    row: setup,
    key: `setup:${id}`,
    parent: null,
    expanded: null,
    level: 1,
    position: index + 1,
    siblings: all.length,
    can: { edit: false, remove: false, info: true, menu: false },
    look: {
      label: name,
      detail,
      title: `${name}\n${recipe.type === "Video" ? recipe.path : detail}`,
      mark:
        recipe.type === "Video"
          ? { icon: "square-play", className: KIND.video }
          : { icon: "list-video", className: KIND.playlist },
      dim: false,
      open: false,
      buttons: [
        {
          id: "favorite",
          icon: favorite ? "star-filled" : "star",
          label: favorite ? "Remove from favorites" : "Add to favorites",
          plain: true,
          disabled: false,
        },
      ],
    },
  };
}

interface GroupProps {
  heading: string;
  needle: string;
  setups: OfflineSetup[];
  scroller: RefObject<HTMLElement | null>;
  preview: (setup: OfflineSetup) => void;
  toggle: (setup: OfflineSetup) => void;
}

function Group({ heading, setups, scroller, preview, toggle, needle }: GroupProps) {
  const prefix = useId();
  const [expanded, setExpanded] = useKept(`offline:${heading}`, true);
  const [closedFor, setClosedFor] = useState<string | null>(null);
  const open = needle ? closedFor !== needle : expanded;
  const [current, setCurrent] = useState<string | null>(null);
  if (!setups.length) return null;
  const rows = setups.map(place);
  return (
    <section aria-label={heading}>
      <SectionCaption
        heading={heading}
        count={rows.length}
        fold={{
          open,
          onToggle: () => (needle ? setClosedFor(open ? needle : null) : setExpanded(!open)),
        }}
      />
      {open && (
        <TreeList
          label={heading}
          prefix={prefix}
          rows={rows}
          scroller={scroller}
          current={current}
          chords={false}
          onCurrent={setCurrent}
          onMove={(to) => {
            const at = to === "first" ? 0 : to === "last" ? rows.length - 1 : to;
            setCurrent(rows[Math.max(0, Math.min(rows.length - 1, at))].key);
          }}
          onFold={() => {}}
          onMenu={() => {}}
          onCommand={({ row }) => preview(row)}
          onButton={({ row }) => toggle(row)}
        />
      )}
    </section>
  );
}

/** Reusable setups below the workspace rows, sharing their scroll area but not their item counts. */
export function OfflineLibrary({
  library,
  scroller,
}: {
  library: ReturnType<typeof useOfflineLibrary>;
  scroller: GroupProps["scroller"];
}) {
  const [selected, select] = useState<OfflineSetup | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const toggle = (setup: OfflineSetup) => {
    setProblem(null);
    void library
      .change({ type: "favorite", id: setup.id, favorite: !setup.favorite })
      .catch((error: unknown) => setProblem(reasonOf(refusalOf(error))));
  };
  const failure = problem ?? (library.error ? reasonOf(refusalOf(library.error)) : null);
  return (
    <>
      {failure && <Refusal reason={failure} />}
      {["Favorites", "Recent"].map((heading) => (
        <Group
          key={heading}
          heading={heading}
          needle={library.needle}
          scroller={scroller}
          preview={select}
          toggle={toggle}
          setups={library.matches.filter((setup) => setup.favorite === (heading === "Favorites"))}
        />
      ))}
      {selected && (
        <OfflinePreview setup={selected} change={library.change} close={() => select(null)} />
      )}
    </>
  );
}
