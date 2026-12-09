import { createContext, createElement, useContext, useMemo } from "react";
import type { ReactNode } from "react";
import { useAccess } from "../client/access";
import { useResource, type Resource } from "../client/resource";
import type { CommandInfo, Field, LaneReaderInfo, PluginsInfo, ViewInfo } from "../generated/api";
import { useDoc } from "../session/session";

const VIEW_SETTING_KINDS = new Set<Field["kind"]["kind"]>(["Text", "Choice", "Integer"]);

/** Whether a plugin setting field may be shown to and edited by a sandboxed plugin view. */
export const isViewSetting = (field: Field): boolean => VIEW_SETTING_KINDS.has(field.kind.kind);

/** Effective non-path settings for a plugin view: declared scalar fields with manifest defaults filled in. */
export function visibleSettings(
  fields: readonly Field[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (!isViewSetting(field)) continue;
    const value = values[field.key];
    if (value !== undefined) out[field.key] = value;
    else if (field.default !== undefined) out[field.key] = field.default;
  }
  return out;
}

/** A plugin view with what its bus may reach: the plugin's own lane readers, commands, and non-path settings. */
export interface PluginView {
  plugin: string;
  view: ViewInfo;
  readers: readonly LaneReaderInfo[];
  commands: readonly CommandInfo[];
  settingFields: readonly Field[];
  settings: Record<string, unknown>;
}

/** What a plugin view is called across the app: `<plugin id>.<view id>`, which is also its `SidebarView::Plugin` id. */
export const viewName = ({ plugin, view }: { plugin: string; view: { id: string } }): string =>
  `${plugin}.${view.id}`;

/** A plugin command with the plugin it belongs to and what it runs: a lane reader, or a view. */
export type PluginCommand = CommandInfo & {
  plugin: string;
  reader?: LaneReaderInfo;
  view?: ViewInfo;
};

interface Listed {
  views: readonly PluginView[];
  commands: readonly PluginCommand[];
  /** How many plugins failed to load. */
  failed: number;
}

/** The views and commands of the plugins that loaded, and how many did not; an answer that is no listing has none. */
const listedOf = (info: PluginsInfo | undefined): Listed => {
  const plugins = Array.isArray(info?.plugins) ? info.plugins : [];
  const loaded = plugins.flatMap(({ status }) => (status.state === "loaded" ? [status] : []));
  return {
    views: loaded.flatMap((status) => {
      const settings = visibleSettings(status.settings, status.values);
      return status.views.map((view) => ({
        plugin: status.id,
        view,
        readers: status.readers,
        commands: status.commands,
        settingFields: status.settings,
        settings,
      }));
    }),
    commands: loaded.flatMap((status) =>
      status.commands.map((command) => ({
        ...command,
        plugin: status.id,
        reader: status.readers.find(({ id }) => id === command.runs),
        view: status.views.find(({ id }) => id === command.runs),
      })),
    ),
    failed: plugins.length - loaded.length,
  };
};

/** The one reading of `/api/plugins`: the listing as sent, with `apply` and `reload` for what changes it, and what it offers. */
export type Listing = Resource<PluginsInfo> & Listed;

const NOTHING: Listing = {
  ...listedOf(undefined),
  value: undefined,
  error: undefined,
  apply: () => {},
  reload: () => {},
};
const ListingContext = createContext<Listing>(NOTHING);

function OwnerPluginViews({ children }: { children: ReactNode }) {
  const { value, error, apply, reload } = useResource("plugins", "GET /api/plugins");
  const listing = useMemo(
    () => ({ value, error, apply, reload, ...listedOf(value) }),
    [value, error, apply, reload],
  );
  return createElement(ListingContext, { value: listing }, children);
}

function GuestPluginViews({ children }: { children: ReactNode }) {
  const doc = useDoc();
  const guestViews = doc?.pluginViews;
  const listing = useMemo<Listing>(
    () => ({
      value: undefined,
      error: undefined,
      apply: () => {},
      reload: () => {},
      views: (guestViews ?? []).map(({ plugin, view, settings }) => ({
        plugin,
        view,
        readers: [],
        commands: [],
        settingFields: [],
        settings,
      })),
      commands: [],
      failed: 0,
    }),
    [guestViews],
  );
  return createElement(ListingContext, { value: listing }, children);
}

/**
 * Reads the plugin listing for what is below it: an Owner reads `/api/plugins`, while a Guest projects the read-only
 * `pluginViews` carried in its Session Doc; a page without this provider has none.
 */
export function PluginViewsProvider({ children }: { children: ReactNode }) {
  const { owner } = useAccess();
  return createElement(owner ? OwnerPluginViews : GuestPluginViews, null, children);
}

export function usePluginListing(): Listing {
  return useContext(ListingContext);
}

export function usePluginViews(place: ViewInfo["place"]): readonly PluginView[] {
  const { views } = usePluginListing();
  return useMemo(() => views.filter(({ view }) => view.place === place), [views, place]);
}

export function usePluginCommands(): readonly PluginCommand[] {
  return usePluginListing().commands;
}
