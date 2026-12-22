import type { FileScope } from "../inspect/fileScope";
import {
  readSample,
  SampleFormatError,
  unchangedRows,
  type DifferenceOptions,
  type SampleView,
} from "../present";
import { whyUnavailable } from "../tools/listStatus";

export type Comparison = { a: number; b: number; options: DifferenceOptions };
/** Start inclusive, end exclusive. */
export type DifferenceRun = { start: number; end: number };
export type ScanResult =
  | { runs: readonly DifferenceRun[] }
  | { status: string }
  | { progress: number };

function decode(item: string | null) {
  if (item === null) return null;
  const raw = atob(item);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return readSample(bytes);
}

function differs(a: SampleView | null, b: SampleView | null, options: DifferenceOptions) {
  if ((a?.rows ?? 0) !== (b?.rows ?? 0)) return true;
  return !!a && !!b && a.rows > 0 && unchangedRows(a, b, options).left.includes(0);
}

/** A cursor keeps the unused tail when the other lane's page ends first. */
function cursor(lane: number, files: FileScope) {
  let end = 0;
  let run = 0;
  let sample: SampleView | null = null;
  return {
    get end() {
      return end;
    },
    get sample() {
      return sample;
    },
    advance(frame: number) {
      if (frame < end) return true;
      const { page, pending, unavailable } = files.samples.view(lane);
      // A temporary authority handoff keeps the request alive under the same id.
      if (pending || unavailable?.state === "Following") return false;
      if (unavailable) return whyUnavailable(unavailable, "Missing overlay");
      if (!page || run === page.runs.length) {
        if (page && !run) return "Overlay scan ended early";
        run = 0;
        files.samples.want(lane, frame);
        return false;
      }
      const [length, item] = page.runs[run++];
      if (length <= 0) return "Invalid overlay run";
      sample = decode(item);
      end = frame + length;
      return true;
    },
  };
}

/** Compare matched samples, never video frames. Keep one page per lane and the changed runs. */
export function scanDifferences(
  files: FileScope,
  { a, b, options }: Comparison,
  count: number,
  report: (result: ScanResult) => void,
) {
  const left = cursor(a, files),
    right = cursor(b, files);
  let frame = 0;
  const runs: DifferenceRun[] = [];
  let progress = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (timer === undefined) timer = setTimeout(step, 0);
  };
  const unsubscribe = files.subscribe(schedule);
  const stop = () => {
    unsubscribe();
    clearTimeout(timer);
    files.samples.release(a);
    files.samples.release(b);
  };
  const finish = (result: ScanResult) => {
    stop();
    report(result);
  };
  function step() {
    timer = undefined;
    const deadline = performance.now() + 6;
    try {
      while (frame < count) {
        const x = left.advance(frame),
          y = right.advance(frame);
        if (typeof x === "string") return finish({ status: x });
        if (typeof y === "string") return finish({ status: y });
        if (!x || !y) break;
        const end = Math.min(left.end, right.end);
        if (differs(left.sample, right.sample, options)) {
          const last = runs.at(-1);
          if (last?.end === frame) last.end = end;
          else runs.push({ start: frame, end });
        }
        frame = end;
        if (performance.now() >= deadline) {
          schedule();
          break;
        }
      }
      if (frame >= count) return finish({ runs });
      const percent = Math.floor((frame * 100) / count);
      if (percent !== progress) {
        progress = percent;
        report({ progress });
      }
    } catch (error) {
      if (!(error instanceof SampleFormatError || error instanceof DOMException)) throw error;
      finish({ status: `Cannot read overlay: ${error.message}` });
    }
  }
  schedule();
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
