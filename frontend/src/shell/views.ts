import type { SidebarView } from "../generated/api";

/** A sidebar destination provided by the app. */
export type BuiltinView = Exclude<SidebarView, { plugin: unknown }>;

/** The shared cursor scope for this sidebar, including plugin mounts. */
export const viewId = (view: SidebarView): string =>
  typeof view === "string" ? view : view.plugin.view;
