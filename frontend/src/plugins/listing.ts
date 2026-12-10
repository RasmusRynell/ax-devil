import { createContext, createElement, useContext, useMemo } from "react";
import type { ReactNode } from "react";
import { useAccess } from "../client/access";
import { useResource, type Resource } from "../client/resource";
import type { CommandInfo, Field, LaneReaderInfo, PluginsInfo } from "../generated/api";
import { usePluginRegistry, type RegisteredRuntimeCommand } from "./registry";

const SETTING_KINDS = new Set<Field["kind"]["kind"]>(["Text", "Choice", "Integer"]);

/** Whether a plugin setting field is a scalar value exposed to frontend plugins. */
export const isVisibleSetting = (field: Field): boolean => SETTING_KINDS.has(field.kind.kind);

/** Effective non-path settings for a plugin: declared scalar fields with manifest defaults filled in. */
export function visibleSettings(
  fields: readonly Field[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (!isVisibleSetting(field)) continue;
    const value = values[field.key];
    if (value !== undefined) out[field.key] = value;
    else if (field.default !== undefined) out[field.key] = field.default;
  }
  return out;
}

/** A loaded plugin that ships an in-process `"frontend"` ES module. */
export interface PluginFrontend {
  id: string;
  url: string;
  readers: readonly LaneReaderInfo[];
  commands: readonly CommandInfo[];
  settingFields: readonly Field[];
  settings: Record<string, unknown>;
}

/** A plugin command: either a manifest command running a lane reader/task, or a runtime command registered by a frontend plugin. */
export type PluginCommand = CommandInfo & {
  plugin: string;
  reader?: LaneReaderInfo;
  runtime?: RegisteredRuntimeCommand;
};

interface Listed {
  frontends: readonly PluginFrontend[];
  commands: readonly PluginCommand[];
  /** How many plugins failed to load. */
  failed: number;
}

/** The frontends and manifest commands of the plugins that loaded, and how many did not. */
const listedOf = (info: PluginsInfo | undefined): Listed => {
  const plugins = Array.isArray(info?.plugins) ? info.plugins : [];
  const loaded = plugins.flatMap(({ status }) => (status.state === "loaded" ? [status] : []));
  return {
    frontends: loaded.flatMap((status) =>
      status.frontend
        ? [
            {
              id: status.id,
              url: status.frontend,
              readers: status.readers,
              commands: status.commands,
              settingFields: status.settings,
              settings: visibleSettings(status.settings, status.values),
            },
          ]
        : [],
    ),
    commands: loaded.flatMap((status) =>
      status.commands.map((command) => ({
        ...command,
        plugin: status.id,
        reader: status.readers.find(({ id }) => id === command.runs),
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

function OwnerPluginListing({ children }: { children: ReactNode }) {
  const { value, error, apply, reload } = useResource("plugins", "GET /api/plugins");
  const listing = useMemo(
    () => ({ value, error, apply, reload, ...listedOf(value) }),
    [value, error, apply, reload],
  );
  return createElement(ListingContext, { value: listing }, children);
}

/**
 * Reads `/api/plugins` for Owner seats; Guests see no plugins because in-process frontend plugins run only for Owners.
 */
export function PluginViewsProvider({ children }: { children: ReactNode }) {
  const { owner } = useAccess();
  if (!owner) return createElement(ListingContext, { value: NOTHING }, children);
  return createElement(OwnerPluginListing, null, children);
}

/** Returns the current plugin listing resource. */
export function usePluginListing(): Listing {
  return useContext(ListingContext);
}

/** Returns all plugin commands: manifest commands plus runtime commands registered by active frontend plugins. */
export function usePluginCommands(): readonly PluginCommand[] {
  const { commands: manifestCommands } = usePluginListing();
  const { commands: runtimeCommands } = usePluginRegistry();
  return useMemo(() => {
    const runtime: PluginCommand[] = runtimeCommands.map((cmd) => ({
      id: cmd.fullId,
      title: cmd.title,
      runs: cmd.id,
      on: cmd.on ?? "app",
      plugin: cmd.plugin,
      runtime: cmd,
    }));
    return [...manifestCommands, ...runtime];
  }, [manifestCommands, runtimeCommands]);
}
