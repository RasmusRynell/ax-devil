import type { LaneFrame } from "../lanes/contract";
import type { Recording } from "./DifferenceNavigation";
import type { Comparison, DifferenceRun } from "./differenceScan";
import type { DifferenceFilter } from "./differenceMasks";
import { describeRow } from "./laneLayouts";
import { filterRows } from "../present";

export interface FrameBookmarks {
  frames: readonly number[];
  add(frames: number[]): Promise<void>;
}

/** Only an open seekable viewer offers its own results, timing and permitted bookmark action. */
export interface FrameReview {
  recording: Recording;
  bookmarks?: FrameBookmarks;
  objectDetails: boolean;
  inspector: boolean;
  comparison: Comparison | null;
  runs: readonly DifferenceRun[] | null;
  status: string | null;
  failed: boolean;
  filter?: DifferenceFilter;
}

const reviews = new WeakMap<Element, FrameReview>();

/** Scope the scan and its controls to the same mounted playback pane. */
export function bindReview(element: Element, value: FrameReview) {
  reviews.set(element, value);
  return () => {
    reviews.delete(element);
  };
}

/** A previously visible pane may no longer be allowed to drive the recording. */
export function frameReview(element: Element) {
  return reviews.get(element);
}

/** Describe the open recording once per pane, even when several lanes share its video. */
export function recordingDetails(pane: Element) {
  const root = pane.querySelector("[data-chrome-idle]");
  const view = root && frameReview(root)?.recording.getSnapshot();
  if (!view) return;
  return { details: view.details, sourceCodec: view.sourceCodec, frameCount: view.frameCount };
}

/** The same history the open object inspector obtained for this recording and selection. */
export function objectHistory(view: FrameReview) {
  const { recording, inspector } = view;
  const selection = recording.getSnapshot().selection;
  if (!selection || !inspector) return;
  const { lane, entity } = selection;
  const appearance = recording.files.appearances.view(lane);
  if (appearance?.entity === entity) return { lane, appearance };
}

/** Return only rows the viewer draws, including the comparison masks. No video readback. */
export function frameObjects(view: FrameReview, indices: number[], entity?: string) {
  const { recording, comparison, filter, objectDetails } = view;
  if (!objectDetails) return [];
  const { lanes } = recording.getSnapshot();
  const samples: (LaneFrame | undefined)[] = [];
  for (const index of indices) samples[index] = recording.shown(index);
  let filtered: readonly (LaneFrame | undefined)[] = samples;
  if (comparison && view.status) {
    if (!filter) return;
    const { a, b } = comparison;
    samples[a] ??= recording.shown(a);
    samples[b] ??= recording.shown(b);
    filtered = filter(samples);
    // A pair's masks can arrive one paint after the video. A lone sample is all differences.
    if (samples[a] && samples[b] && (!filtered[a]?.unchanged || !filtered[b]?.unchanged)) return;
  }
  const objects = [];
  for (const index of indices) {
    const frame = filtered[index];
    if (!frame) continue;
    const { columns, unchanged } = frame;
    const { rows, count } = filterRows(
      columns,
      frame.filter,
      frame.classMask,
      undefined,
      unchanged,
    );
    let kept = 0;
    for (let i = 0; i < count && kept < 12; i++) {
      const row = rows[i];
      if (entity && columns.strings.string(columns.entityId[row]) !== entity) continue;
      const item = describeRow(columns, row);
      const [x, y, right, bottom] = [0, 1, 2, 3].map((n) =>
        Math.max(0, Math.min(1, columns.box[row * 4 + n])),
      );
      const region =
        right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined;
      objects.push({
        lane: lanes[index].label,
        laneIndex: index,
        entity: item.entity,
        label: item.label,
        region,
      });
      kept++;
    }
  }
  return objects;
}

/** Limit the observation to a paused picture and the active inspector. */
export function pictureDetails(node: Element) {
  const root = node.closest("[data-chrome-idle]");
  const lane = Number(node.getAttribute("data-cursor-id")?.match(/^frame:.*:(\d+)$/)?.[1]);
  const view = root && frameReview(root);
  if (!view?.objectDetails || !Number.isInteger(lane)) return;
  const { playing, selection, lanes } = view.recording.getSnapshot();
  if (playing || !lanes[lane]) return;
  return {
    selectedObject: selection?.lane === lane ? selection.entity : undefined,
    detections: frameObjects(view, [lane])?.map(({ entity, label, region }) => ({
      entity,
      label,
      region,
    })),
  };
}
