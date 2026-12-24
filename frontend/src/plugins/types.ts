import type {
  DerivedLaneWire,
  GrantEntry,
  GrantInfo,
  GrantKind,
  GrantListing,
  On,
  TaskProgressInfo,
} from "../generated/api";
import type { BoundViewer } from "../viewer/bound";
import type { BusEntity } from "../viewer/sceneSources";

/** Refusal codes returned by plugin host APIs. */
export type Refusal = "not_found" | "too_large" | "invalid" | "refused" | "failed";

/** A typed error thrown by host operations when a request cannot be fulfilled. */
export class PluginRefusal extends Error {
  readonly code: Refusal;

  constructor(code: Refusal, message: string) {
    super(message);
    this.name = "PluginRefusal";
    this.code = code;
  }
}

/** A workspace media source (live camera or video) visible to a plugin. */
export interface PluginSource {
  item: string;
  entry: string;
  label: string;
  kind: "live" | "video";
  open: boolean;
  lanes: readonly { slot: string; label: string }[];
}

/** A JPEG/image snapshot of a workspace source. */
export interface SnapshotResult {
  bytes: ArrayBuffer;
  mime: string;
}

/** A stored snapshot for a tracked entity. */
export interface EntitySnapshotResult {
  bytes: ArrayBuffer;
  mime: string;
  timestampUs: number;
}

/** A `(item, slot)` pair to watch for live or playback scene entities. */
export interface SceneWatchTarget {
  item: string;
  slot: string;
}

/** Parameters for running a plugin task through the backend. */
export interface TaskRun {
  handler: string;
  lanes: Record<string, string>;
  options: Record<string, unknown>;
  grants?: Record<string, string>;
}

/** Options for picking a file or folder through the host file picker. */
export interface PickFileOptions {
  mode: GrantKind;
  title?: string;
  extensions?: readonly string[];
}

/** Options for reading bytes or UTF-8 text from a granted file or folder. */
export interface ReadGrantOptions {
  grant: string;
  path?: string;
  offset?: number;
  length?: number;
  encoding?: "utf8" | "bytes";
}

/** Result of reading from a granted file or folder. */
export type ReadGrantResult =
  | { text: string; totalSize: number }
  | { bytes: ArrayBuffer; totalSize: number };

/** Context where a plugin command was invoked. */
export interface RunAt {
  item?: string;
  entry?: string;
  slot?: string;
}

/** Context passed to a mounted sidebar or main UI pane. */
export interface MountContext {
  signal: AbortSignal;
}

/** Playhead snapshot of the front-most active viewer. */
export interface PlayheadState {
  frame: number;
  timeUs: number | null;
  playing: boolean;
}

/** Full picture bounds relative to the mount in CSS pixels, including offscreen portions when zoomed. */
export interface PictureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Context passed to a mounted video-pane overlay. */
export interface VideoMountContext {
  signal: AbortSignal;
  item: string;
  entry: string;
  slot: string;
  live: boolean;
  viewer: OverlayViewer;
  pictureRect: {
    get: () => PictureRect;
    onChange: (fn: (rect: PictureRect) => void) => () => void;
  };
  setCapture: (enabled: boolean) => void;
  /** Live video has no seekable timeline. */
  seek?: (frame: number) => void;
}

/** A live overlay gets only the shared viewer operations, not playback transport controls. */
export type OverlayViewer = Pick<BoundViewer, "item" | "entry" | "viewer"> & {
  stream: Pick<BoundViewer["stream"], "getSnapshot" | "shown" | "subscribe" | "seek">;
};

/** A sidebar panel contributed by a frontend plugin. */
export interface SidebarMount {
  id: string;
  title: string;
  icon?: string;
  render: (container: HTMLElement, ctx: MountContext) => void | (() => void);
}

/** A main-area panel contributed by a frontend plugin. */
export interface MainMount {
  id: string;
  title: string;
  icon?: string;
  render: (container: HTMLElement, ctx: MountContext) => void | (() => void);
}

/** A video-pane overlay contributed by a frontend plugin. */
export interface VideoMount {
  id: string;
  title: string;
  /** Opt in only if the overlay can run without playback controls. */
  live?: boolean;
  /** Start enabled on each lane. Users can still switch individual lanes off. */
  defaultOn?: boolean;
  render: (container: HTMLElement, ctx: VideoMountContext) => void | (() => void);
}

/** A full-viewport ambient overlay contributed by a frontend plugin. */
export interface AmbientMount {
  id: string;
  render: (container: HTMLElement, ctx: MountContext) => void | (() => void);
  pointerEvents?: boolean;
}

/** Definition of a runtime command registered by a frontend plugin. */
export interface RuntimeCommandDef {
  id: string;
  title: string;
  on?: On;
  run: (at?: RunAt) => void | Promise<void>;
}

/** The API passed to a frontend plugin's `activate(ctx)` entry point. */
export interface PluginContext {
  readonly pluginId: string;
  /** True when running in a shared Guest seat: mutating and Owner-only operations are refused. */
  readonly readOnly: boolean;
  readonly signal: AbortSignal;
  assetUrl: (relativePath: string) => string;
  onDispose: (fn: () => void) => void;
  readonly styles: {
    addSheet: (css: string) => () => void;
    setTokens: (tokens: Record<string, string | null>) => () => void;
  };
  readonly ui: {
    mount(slot: "sidebar", def: SidebarMount): () => void;
    mount(slot: "main", def: MainMount): () => void;
    mount(slot: "video", def: VideoMount): () => void;
    mount(slot: "ambient", def: AmbientMount): () => void;
  };
  readonly commands: {
    register: (def: RuntimeCommandDef) => () => void;
    run: (id: string, at?: RunAt) => void;
  };
  readonly settings: {
    get: () => Record<string, unknown>;
    set: (patch: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onChange: (fn: (values: Record<string, unknown>) => void) => () => void;
  };
  readonly state: {
    get: () => Record<string, unknown>;
    set: (values: Record<string, unknown>) => Promise<void>;
    onChange: (fn: (values: Record<string, unknown>) => void) => () => void;
  };
  readonly theme: {
    get: () => "dark" | "light";
    onChange: (fn: (theme: "dark" | "light") => void) => () => void;
  };
  readonly workspace: {
    get: () => { epoch: number; sources: PluginSource[] };
    listSources: () => PluginSource[];
    startSource: (itemId: string) => Promise<void>;
    addLiveSource: () => void;
    snapshotSource: (itemId: string, entry?: string) => Promise<SnapshotResult>;
    entitySnapshot: (
      itemId: string,
      entity: string,
      options?: { entry?: string; slot?: string },
    ) => Promise<EntitySnapshotResult | null>;
    watchScenes: (
      targets: readonly SceneWatchTarget[],
      onScene: (item: string, slot: string, entities: readonly BusEntity[]) => void,
      onSnapshots?: (item: string, revision: number) => void,
    ) => () => void;
    onChange: (fn: () => void) => () => void;
    onPlayhead: (fn: (playhead: PlayheadState) => void) => () => void;
  };
  readonly viewer: {
    front: () => BoundViewer | undefined;
    readScenes: (
      target: { item: string; entry: string },
      slot: string,
      from: number,
      count: number,
    ) => Promise<string>;
    setLane: (item: string, slot: string, lane: DerivedLaneWire | null) => Promise<void>;
  };
  readonly tasks: {
    run: (
      task: TaskRun,
      options?: {
        item?: string | null;
        entry?: string | null;
        onProgress?: (progress: TaskProgressInfo) => void;
        signal?: AbortSignal;
      },
    ) => Promise<unknown>;
  };
  readonly files: {
    pick: (options: PickFileOptions) => Promise<GrantInfo | null>;
    listGrants: () => Promise<GrantInfo[]>;
    list: (grant: string, path?: string, recursive?: boolean) => Promise<GrantListing>;
    read: (options: ReadGrantOptions) => Promise<ReadGrantResult>;
  };
}

/** The module interface a plugin's `"frontend"` ES module exports. */
export interface PluginModule {
  activate?: (ctx: PluginContext) => void | (() => void) | Promise<void | (() => void)>;
}

export type { GrantEntry, GrantInfo, GrantListing };
