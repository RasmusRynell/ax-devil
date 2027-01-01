import type { DifferencePage, FileScope } from "../inspect/fileScope";
import type { LaneFrame } from "../lanes/contract";
import { whyUnavailable } from "../tools/listStatus";
import type { Comparison } from "./differenceScan";

type Frames = readonly (LaneFrame | undefined)[];
export type DifferenceFilter = (frames: Frames) => Frames;

/** Don't briefly paint unchanged rows on a seek. A lone sample needs no mask. */
export function awaitingMasks({ a, b }: Comparison): DifferenceFilter {
  return (frames) => {
    if (!frames[a] || !frames[b]) return frames;
    const result = frames.slice();
    result[a] = result[b] = undefined;
    return result;
  };
}

/** Apply the backend's row masks only to the two samples and revisions they describe. */
export function maskWindow(
  a: number,
  b: number,
  { start, end, data, peer_data, masks }: DifferencePage,
) {
  const pairs = new Map(
    masks.map(([x, y, left, right]) => [
      `${x}:${y}`,
      { left: new Uint8Array(left), right: new Uint8Array(right) },
    ]),
  );
  return {
    contains: (frame: number) => start <= frame && frame < end,
    end,
    filter(frames: Frames): Frames {
      const x = frames[a],
        y = frames[b];
      if (x?.dataRevision !== data || y?.dataRevision !== peer_data) return frames;
      const pair = pairs.get(`${x.sample}:${y.sample}`);
      if (!pair) return frames;
      const result = frames.slice();
      result[a] = { ...x, unchanged: pair.left };
      result[b] = { ...y, unchanged: pair.right };
      return result;
    },
  };
}

/** Keep nearby mask windows for playback. Sample pairs, not playhead positions, identify the rows on the canvas. */
export function watchMasks(
  files: FileScope,
  { a, b, options }: Comparison,
  count: number,
  publish: (filter: DifferenceFilter | string) => void,
) {
  const requests = files.masks;
  const waiting = awaitingMasks({ a, b, options });
  let windows: ReturnType<typeof maskWindow>[] = [];
  let frame = 0;
  let accepted = requests.view(a);
  const show = (shown: number) => {
    frame = shown;
    const current = windows.find((window) => window.contains(frame));
    const start = current?.end ?? frame;
    if (start >= count || start - frame > 32 || windows.some((window) => window.contains(start)))
      return;
    const wanted = requests.wanted(a);
    if (
      wanted &&
      (wanted.start === start ||
        (requests.view(a).pending && start > wanted.start && start < wanted.start + 128))
    )
      return;
    requests.want(a, { peer: b, options, start });
  };
  const unsubscribe = files.subscribe(() => {
    const view = requests.view(a);
    if (view.pending || view === accepted) return;
    accepted = view;
    const { page, unavailable } = view;
    if (unavailable) {
      windows = [];
      publish(whyUnavailable(unavailable, "Missing overlay"));
      return;
    }
    if (!page || page.end <= page.start || page.end > count) {
      windows = [];
      publish("Invalid comparison page");
      return;
    }
    windows = [maskWindow(a, b, page), ...windows.slice(0, 2)];
    const cached = windows;
    publish((frames) => {
      for (const window of cached) {
        const result = window.filter(frames);
        if (result !== frames) return result;
      }
      return waiting(frames);
    });
    show(frame);
  });
  return {
    show,
    stop() {
      unsubscribe();
      requests.release(a);
    },
  };
}
