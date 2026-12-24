import type { DifferenceOptionsWire } from "../generated/api";
import type { FileScope } from "../inspect/fileScope";
import { whyUnavailable } from "../tools/listStatus";

export type Comparison = { a: number; b: number; options: DifferenceOptionsWire };
/** Start inclusive, end exclusive. */
export type DifferenceRun = { start: number; end: number };
export type ScanResult =
  | { runs: readonly DifferenceRun[] }
  | { status: string }
  | { progress: number };

/** Join consecutive backend pages into navigable runs, including runs split at a page boundary. */
export function scanDifferences(
  files: FileScope,
  { a, b, options }: Comparison,
  count: number,
  report: (result: ScanResult) => void,
) {
  const requests = files.differences;
  const runs: DifferenceRun[] = [];
  let start = 0;
  const ask = () => requests.want(a, { peer: b, options, start });
  const stop = () => {
    unsubscribe();
    requests.release(a);
  };
  const unsubscribe = files.subscribe(() => {
    const { page, pending, unavailable } = requests.view(a);
    if (pending) return;
    if (unavailable) {
      // During an authority handoff the backend answers the same request again.
      if (unavailable.state === "Following") return;
      stop();
      report({ status: whyUnavailable(unavailable, "Missing overlay") });
      return;
    }
    if (!page || page.start !== start) return;
    if (page.end <= start || page.end > count) {
      stop();
      report({ status: "Invalid comparison page" });
      return;
    }
    for (const [first, end] of page.runs) {
      const last = runs.at(-1);
      if (last?.end === first) last.end = end;
      else runs.push({ start: first, end });
    }
    start = page.end;
    if (start === count) {
      stop();
      report({ runs });
    } else {
      report({ progress: Math.floor((start * 100) / count) });
      ask();
    }
  });
  ask();
  return stop;
}

/** The run on screen and the neighbouring jump targets, wrapping within this video. */
export function differencePosition(runs: readonly DifferenceRun[], frame: number) {
  let low = 0,
    high = runs.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (runs[mid].start <= frame) low = mid + 1;
    else high = mid;
  }
  const before = runs[low - 1];
  const current = before && frame < before.end ? low : null;
  return {
    current,
    next: (runs[low] ?? runs[0])?.start,
    previous: (runs[low - (current ? 2 : 1)] ?? runs.at(-1))?.start,
  };
}
