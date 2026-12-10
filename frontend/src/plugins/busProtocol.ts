import type {
  DerivedLaneWire,
  GrantInfo,
  GrantKind,
  GrantListing,
  LaneReaderInfo,
  TaskProgressInfo,
} from "../generated/api";
import type { BusEntity } from "../viewer/sceneSources";

export interface BusLane {
  slot: string;
  label: string;
  basis: string | null;
  complete: boolean;
}

/** A workspace media source (live stream or recorded video) visible to a plugin view, without paths or credentials. */
export interface BusSource {
  item: string;
  entry: string;
  label: string;
  kind: "live" | "video";
  open: boolean;
  lanes: readonly { slot: string; label: string }[];
}

/** A `(item, slot)` pair watched by a plugin view for live/current-frame entity updates. */
export interface SceneWatchTarget {
  item: string;
  slot: string;
}

/** A JPEG snapshot grabbed from a workspace media source. */
export interface SnapshotResult {
  bytes: ArrayBuffer;
  mime: string;
}

/** A stored picture for a single tracked entity. */
export interface EntitySnapshotResult {
  bytes: ArrayBuffer;
  mime: string;
  timestampUs: number;
}

/**
 * What a view is bound to: the viewer, with the item and entry it plays. Each is null while no viewer is bound. The bus
 * numbers the bindings: when the viewer, item or entry changes, a call made under the old number is refused.
 */
export interface Binding {
  viewer: number | null;
  item: string | null;
  entry: string | null;
  lanes: readonly BusLane[];
  selection: { slot: string; entity: string } | null;
  theme: "light" | "dark";
  /** The video rectangle the view covers, in CSS pixels of the page; absent for a sidebar view. */
  video?: { x: number; y: number; width: number; height: number };
  /** The workspace epoch; internal to the bus, bumps `epoch` when the workspace is replaced. */
  workspaceEpoch?: number;
  /** The plugin's effective non-path settings. */
  settings?: Record<string, unknown>;
  /** This plugin's persisted workspace view state. */
  state?: Record<string, unknown>;
  /** Whether this view runs in a read-only Guest session. */
  readonly?: boolean;
  /** Whether this seat may control viewer playback/selection (Owner or Explore-mode Guest). */
  canControlView?: boolean;
}

export interface Playhead {
  frame: number;
  timeUs: number | null;
  playing: boolean;
}

export interface ViewerSet {
  frame?: number;
  playing?: boolean;
  select?: { slot: string; entity: string } | null;
  capture?: boolean;
}

export interface TaskRun {
  handler: string;
  lanes: Record<string, string>;
  options: Record<string, unknown>;
  grants?: Record<string, string>;
}

export interface FilePickOptions {
  mode: GrantKind;
  title?: string;
  extensions?: readonly string[];
}

export interface FileReadOptions {
  grant: string;
  path?: string;
  offset?: number;
  length?: number;
  encoding: "bytes" | "utf8";
}

export type FileReadResult =
  | { bytes: ArrayBuffer; totalSize: number }
  | { text: string; totalSize: number };

/** What fulfils a call: the page's own routes and commands. The bus checks every call before it reaches one. */
export interface BusHost {
  /** Changes the bound viewer; false when it no longer shows `binding`'s item and entry. */
  viewerSet(binding: Binding, set: ViewerSet): boolean;
  /** The lane file text of up to `count` samples of the lane `slot` from sample `from`. */
  readScenes(
    binding: Binding,
    slot: string,
    from: number,
    count: number,
    signal: AbortSignal,
  ): Promise<string>;
  /** Sets (`null` removes) the derived lane `slot` of the item. */
  setLane(binding: Binding, slot: string, lane: DerivedLaneWire | null): Promise<void>;
  /** Runs a task until it is done, failed or aborted, returning any `result` carried by its `done` line. */
  runTask(
    binding: Binding,
    run: TaskRun,
    onProgress: (progress: TaskProgressInfo) => void,
    signal: AbortSignal,
  ): Promise<unknown>;
  /**
   * Runs the command the pressed `key` is bound to, if `allowed` accepts its id, for the viewer `binding` names:
   * a command that cannot reach that viewer is not run.
   */
  runKey(binding: Binding, key: string, allowed: (command: string) => boolean): void;
  /** Merges `values` (`null` deletes a key) into `plugin`'s persisted workspace view state. */
  setState(binding: Binding, plugin: string, values: Record<string, unknown>): Promise<void>;
  /** Merges non-path `values` (`null` resets to default) into `plugin`'s saved settings and returns the updated view settings. */
  setSettings(plugin: string, values: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Lets the Owner pick a file or folder and binds it to an opaque grant for `plugin`, or `null` when cancelled. */
  pickFile(
    plugin: string,
    options: FilePickOptions,
    signal: AbortSignal,
  ): Promise<GrantInfo | null>;
  /** Lists existing grants owned by `plugin`, ordered most-recently-used first. */
  listGrants(plugin: string, signal: AbortSignal): Promise<readonly GrantInfo[]>;
  /** Lists files and folders under a folder grant owned by `plugin`. */
  listGrant(
    plugin: string,
    grant: string,
    path: string | undefined,
    recursive: boolean,
    signal: AbortSignal,
  ): Promise<GrantListing>;
  /** Reads bytes or UTF-8 text from a file grant or a file inside a folder grant owned by `plugin`. */
  readGrant(plugin: string, options: FileReadOptions, signal: AbortSignal): Promise<FileReadResult>;
  /** Lists resolved workspace media sources (live cameras and videos) without paths or credentials. */
  listSources(): readonly BusSource[];
  /** Opens a workspace media source in a viewer (starting a live stream if closed, or focusing it if open). */
  startSource(item: string): Promise<void>;
  /** Opens the host's Add Live Stream dialog so the user can add a camera to the workspace. */
  addLiveSource(): void;
  /** Fetches a JPEG snapshot for a workspace media source (`item`, optional `entry`). */
  snapshotSource(
    item: string,
    entry: string | undefined,
    signal: AbortSignal,
  ): Promise<SnapshotResult>;
  /** Fetches the newest stored picture for one tracked entity on a workspace media source, or `null` when none exists. */
  entitySnapshot(
    item: string,
    entry: string | undefined,
    entity: string,
    slot: string | undefined,
    signal: AbortSignal,
  ): Promise<EntitySnapshotResult | null>;
  /**
   * Watches a set of `(item, slot)` sources and calls `onScene` with the current entities whenever a watched
   * open viewer presents a new frame. Optional `onSnapshots` fires when a watched live source indexes a new entity
   * snapshot. Returns a cleanup function that ends the watch.
   */
  watchScenes(
    targets: readonly SceneWatchTarget[],
    onScene: (item: string, slot: string, entities: readonly BusEntity[]) => void,
    onSnapshots?: (item: string, revision: number) => void,
  ): () => void;
}

/** The most a `lanes.set` carries in options: they are kept in the workspace. */
export const MOST_LANE_OPTIONS_BYTES = 256 << 10;
/** The most a `task.run` carries in options. */
export const MOST_TASK_OPTIONS_BYTES = 8 << 20;
/** The most one plugin's persisted view state may occupy in a workspace. */
export const MOST_VIEW_STATE_BYTES = 64 << 10;
/** The most a `settings.set` patch may carry. */
export const MOST_SETTINGS_BYTES = 16 << 10;
/** The most bytes one `files.read` call may request. */
export const MOST_GRANT_READ_BYTES = 64 << 20;
/** Valid key inside a plugin's persisted view state map. */
export const VALID_STATE_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
/** Valid extension filter item for `files.pick`. */
const VALID_EXTENSION = /^\.[A-Za-z0-9._-]{1,24}$/;

/** Why a call was refused; the view reads it as `error`. */
export type Refusal =
  | "stale"
  | "no_viewer"
  | "refused"
  | "not_found"
  | "too_large"
  | "invalid"
  | "unknown_slot"
  | "unknown_call"
  | "cancelled"
  | "failed";

/** Structured error thrown by the bus or host so the view receives the exact `Refusal` code. */
export class BusRefusal extends Error {
  constructor(
    readonly code: Refusal,
    reason: string,
  ) {
    super(reason);
  }
}

/** Throws a {@link BusRefusal} with `code` and `reason`. */
export const refuse = (code: Refusal, reason: string): never => {
  throw new BusRefusal(code, reason);
};

/** Whether `value` is a non-null plain object (not an array). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks that `value` is a non-empty string. */
export const text = (value: unknown, name: string): string =>
  typeof value === "string" && value !== "" ? value : refuse("invalid", `${name} is text`);

/** Checks that `value` is a non-negative integer. */
export const count = (value: unknown, name: string): number =>
  Number.isInteger(value) && (value as number) >= 0
    ? (value as number)
    : refuse("invalid", `${name} is a whole number`);

/** UTF-8 byte length of `value` serialized as JSON. */
export const sizeOf = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

/** The call's options, as an object, that no option of a `file` or `folder` kind is among, and at most `most` bytes. */
export function optionsOf(
  value: unknown,
  reader: LaneReaderInfo,
  most: number,
): Record<string, unknown> {
  const options = value === undefined ? {} : value;
  if (!isRecord(options)) return refuse("invalid", "options is an object");
  const paths = reader.options.filter(({ kind }) => kind.kind === "File" || kind.kind === "Folder");
  if (paths.some(({ key }) => key in options))
    refuse("refused", "A path option cannot be given by a view");
  if (sizeOf(options) > most) refuse("too_large", "options is too large");
  return options;
}

/** Validates a `lanes` map of input key to slot string. */
export function lanesOf(value: unknown): Record<string, string> {
  if (!isRecord(value)) return refuse("invalid", "lanes is an object");
  const lanes: Record<string, string> = {};
  for (const [key, slot] of Object.entries(value)) lanes[key] = text(slot, "a slot");
  return lanes;
}

/** Validates a `grants` map of file/folder option key to grant token. */
export function grantsOf(
  value: unknown,
  reader: LaneReaderInfo,
  options: Record<string, unknown>,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return refuse("invalid", "grants is an object");
  const pathKeys = new Set(
    reader.options
      .filter(({ kind }) => kind.kind === "File" || kind.kind === "Folder")
      .map(({ key }) => key),
  );
  const grants: Record<string, string> = {};
  for (const [key, token] of Object.entries(value)) {
    if (!pathKeys.has(key))
      refuse("refused", `Option ${key} is not a file or folder option of ${reader.id}`);
    if (key in options)
      refuse("invalid", `Option ${key} cannot be given as both a value and a grant`);
    grants[key] = text(token, `grants.${key}`);
  }
  return Object.keys(grants).length > 0 ? grants : undefined;
}

/** Validates `files.pick` call arguments. */
export function parsePickOptions(args: Record<string, unknown>): FilePickOptions {
  const mode =
    args.mode === "file" || args.mode === "folder"
      ? args.mode
      : refuse("invalid", "mode is 'file' or 'folder'");
  let title: string | undefined;
  if (args.title !== undefined) {
    title = text(args.title, "title");
    if (title.length > 120) refuse("invalid", "title is too long");
  }
  let extensions: string[] | undefined;
  if (args.extensions !== undefined) {
    const raw = args.extensions;
    if (!Array.isArray(raw) || raw.length > 32)
      return refuse("invalid", "extensions is an array of up to 32 items");
    extensions = raw.map((item) => {
      const ext = text(item, "extension");
      if (!VALID_EXTENSION.test(ext)) refuse("invalid", `Invalid extension ${ext}`);
      return ext.toLowerCase();
    });
  }
  return { mode, title, extensions };
}

/** Validates `files.read` call arguments. */
export function parseReadOptions(args: Record<string, unknown>): FileReadOptions {
  const grant = text(args.grant, "grant");
  const path = args.path === undefined ? undefined : text(args.path, "path");
  const offset = args.offset === undefined ? undefined : count(args.offset, "offset");
  const length = args.length === undefined ? undefined : count(args.length, "length");
  if (length !== undefined && length > MOST_GRANT_READ_BYTES)
    refuse("too_large", "Requested read is too large");
  const encoding =
    args.encoding === undefined || args.encoding === "bytes"
      ? "bytes"
      : args.encoding === "utf8"
        ? "utf8"
        : refuse("invalid", "encoding is 'bytes' or 'utf8'");
  return { grant, path, offset, length, encoding };
}

/** Validates `scenes.watch` call arguments. */
export function parseWatchTargets(args: Record<string, unknown>): SceneWatchTarget[] {
  const raw = args.sources;
  if (!Array.isArray(raw) || raw.length > 32)
    return refuse("invalid", "sources is an array of up to 32 {item, slot} entries");
  const seen = new Set<string>();
  const out: SceneWatchTarget[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) refuse("invalid", "each source is an object");
    const item = text(entry.item, "source.item");
    const slot = text(entry.slot, "source.slot");
    const key = `${item}\0${slot}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ item, slot });
  }
  return out;
}
