import type { FrameRequest } from "../client/windowBridge";
import {
  frameObjects,
  frameReview,
  objectHistory,
  type FrameReview,
} from "../playback/frameReview";
import { differencePosition, type DifferenceRun } from "../playback/differenceScan";
import { nextPaint, type LocatedStep } from "./agentInput";
import { visible } from "./agentGeometry";
import type { agentPointer } from "./agentPointer";

type Pointer = ReturnType<typeof agentPointer>;
type Act = (step: LocatedStep) => Promise<object>;
type Run = (step: LocatedStep) => Promise<string | undefined>;

const changed = "The recording or comparison changed. Check the current view before continuing.";
const pausedOn = ({ recording }: FrameReview, frame: number) => {
  const view = recording.getSnapshot();
  return !view.playing && view.playhead === frame && view.shown?.sequenceId === frame;
};
const rangeLabel = ({ start, end }: DifferenceRun) =>
  end === start + 1 ? `Frame ${start}` : `Frames ${start}–${end - 1}`;

function playerFor(pane?: string) {
  const players = [...document.querySelectorAll<HTMLElement>("[data-chrome-idle]")].filter(
    (node) =>
      frameReview(node) &&
      visible(node) &&
      (!pane || node.closest<HTMLElement>("[data-cursor-pane]")?.dataset.cursorPane === pane),
  );
  if (players.length === 1) return players[0];
  return {
    error: players.length
      ? "Choose one recording using a pane from observe."
      : "Show a seekable recording in the active window first.",
  };
}

async function enableDifferences(root: HTMLElement, run: Run) {
  if (frameReview(root)?.status) return;
  // Only the active overlay has settings. Its shared header can be in the pane title.
  const pane = root.closest("[data-cursor-pane]") ?? root;
  const settings = [
    ...pane.querySelectorAll<HTMLButtonElement>(
      '[data-lane-header] button[aria-haspopup=dialog][aria-label$=": settings"]',
    ),
  ].filter((button) => visible(button));
  if (settings.length !== 1 || root.querySelectorAll("[data-lane]").length !== 2)
    return "Show exactly two overlay lanes, or select a pair in the lane’s Diff tab first.";
  const trigger = settings[0];
  const panel = () => document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  const find = (selector: string, label: string) =>
    [...(panel()?.querySelectorAll<HTMLElement>(selector) ?? [])].find(
      (item) => item.innerText.trim() === label,
    ) ?? null;
  if (!panel()) {
    const error = await run({
      action: "activate",
      locate: () => trigger,
      caption: "Open the selected lane’s settings",
    });
    if (error) return error;
  }
  const tab = () => find("[role=tab]", "Diff");
  if (tab()?.ariaSelected !== "true") {
    const error = await run({ action: "activate", locate: tab, caption: "Choose Diff" });
    if (error) return error;
  }
  const checkbox = () => find("label", "Differences only");
  if (!checkbox()?.querySelector("input")?.checked) {
    const error = await run({
      action: "activate",
      locate: () => (!frameReview(root)?.status ? checkbox() : null),
      caption: "Differences only hides matching detections",
    });
    if (error) return error;
  }
  return run({
    action: "activate",
    caption: "Close lane settings",
    locate: () => panel()?.querySelector<HTMLButtonElement>('button[aria-label="Close"]') ?? null,
  });
}

async function scan(root: HTMLElement, run: Run, signal: AbortSignal) {
  const error = await enableDifferences(root, run);
  if (error) return { error };
  const pair = frameReview(root)?.comparison;
  if (!pair) return { error: "Select two available lanes in Diff." };
  const end = performance.now() + 15000;
  for (;;) {
    signal.throwIfAborted();
    const view = frameReview(root);
    if (!view || view.comparison !== pair) return { error: changed };
    if (view.failed || performance.now() >= end)
      return { error: view.status ?? "Comparison not ready." };
    if (view.runs) return { runs: view.runs, pair };
    await nextPaint();
  }
}

async function selectedHistory(
  root: HTMLElement,
  initial: FrameReview,
  run: Run,
  signal: AbortSignal,
) {
  const { selection } = initial.recording.getSnapshot();
  if (!selection || !initial.objectDetails)
    return {
      error: "No selection available. Ask the user to select the object in a paused picture first.",
    };
  const stillSelected = () => {
    const now = initial.recording.getSnapshot().selection;
    return (
      now?.entity === selection.entity &&
      now.lane === selection.lane &&
      now.source === selection.source
    );
  };
  if (!initial.inspector) {
    const error = await run({
      action: "activate",
      caption: "Inspect this object's history",
      locate: () =>
        stillSelected()
          ? root.querySelector<HTMLElement>(
              '[data-cursor-id="transport:media-tools"][aria-pressed=false]',
            )
          : null,
    });
    if (error) return { error };
  }
  const end = performance.now() + 3000;
  while (performance.now() < end) {
    signal.throwIfAborted();
    const view = frameReview(root);
    if (!view?.inspector || view.recording !== initial.recording || !stillSelected())
      return { error: changed };
    const history = objectHistory(view);
    if (history) {
      if (history.appearance.truncated) return { error: "This object's history is incomplete." };
      return {
        history,
        runs: history.appearance.spans.map(([start, last]) => ({ start, end: last + 1 })),
      };
    }
    await nextPaint();
  }
  return { error: "No object history available for this selection." };
}

async function bookmark(
  runs: readonly DifferenceRun[],
  current: () => FrameReview | undefined,
  control: (name: string) => HTMLElement | null,
  run: Run,
  signal: AbortSignal,
) {
  if (!current()?.bookmarks) return { error: "Bookmarking is not available in this view." };
  const existing: number[] = [];
  const added: number[] = [];
  const needed = runs.reduce((n, r) => n + r.end - r.start, 0);
  const error = await run({
    action: "highlight",
    locate: () => control("bookmark"),
    caption: `Bookmark ${needed} matching frame${needed === 1 ? "" : "s"} · keep existing marks`,
  });
  if (error) return { error };
  // Stay below the session's 16 KiB frame limit even for long frame numbers and timestamps.
  // Recheck the active entry between batches and bound the detail sent back to the chat.
  let addedCount = 0;
  let existingCount = 0;
  const report = () => ({
    added,
    existing,
    addedCount,
    existingCount,
    bookmarksTruncated: addedCount > added.length || existingCount > existing.length || undefined,
  });
  const marks = current()?.bookmarks;
  if (!marks) return { error: changed };
  const marked = new Set(marks.frames);
  const batch: number[] = [];
  let remaining = needed;
  for (const range of runs) {
    for (let frame = range.start; frame < range.end; frame++) {
      if (marked.has(frame)) {
        if (existing.length < 500) existing.push(frame);
        existingCount++;
      } else batch.push(frame);
      remaining--;
      if (!batch.length || (batch.length < 256 && remaining > 0)) continue;
      signal.throwIfAborted();
      const target = current()?.bookmarks;
      if (!target) return { error: changed, ...report() };
      try {
        await target.add(batch);
      } catch {
        return {
          error: `Could not confirm bookmarks from frame ${batch[0]}. Check existing marks before retrying.`,
          ...report(),
        };
      }
      addedCount += batch.length;
      added.push(...batch.slice(0, 500 - added.length));
      batch.length = 0;
    }
  }
  return report();
}

/** Follow real controls, retaining the recording and scan identity through every user pause. */
export async function reviewFrames(
  request: FrameRequest,
  act: Act,
  pointer: Pointer,
  signal: AbortSignal,
) {
  const root = playerFor(request.pane);
  if ("error" in root) return root;
  const initial = frameReview(root);
  if (!initial) return { error: changed };
  const { recording } = initial;
  const { frameCount } = recording.getSnapshot();
  let pinned: readonly DifferenceRun[] | undefined;
  let selected: ReturnType<typeof objectHistory>;
  const current = () => {
    const view = frameReview(root);
    if (!view || view.recording !== recording || (pinned && view.runs !== pinned) || !visible(root))
      return;
    if (selected && objectHistory(view)?.appearance !== selected.appearance) return;
    return view;
  };
  const completed: object[] = [];
  const run: Run = async (step) => {
    signal.throwIfAborted();
    if (!current()) return changed;
    const result = await act({ ...step, locate: () => (current() ? step.locate() : null) });
    if ("error" in result) return String(result.error);
    if (completed.length < 24) completed.push(result);
    if ("pendingFrame" in result && result.pendingFrame !== undefined)
      return "The requested frame was not displayed.";
  };
  const control = (name: string) =>
    root.querySelector<HTMLElement>(`[data-cursor-id="transport:${name}"]`);
  if (
    request.name === "review_frames" &&
    request.frames !== "selected" &&
    (!request.frames.length ||
      request.frames.length > 500 ||
      request.frames.some((f) => !Number.isInteger(f) || f < 0 || f >= frameCount))
  )
    return { error: `Choose 1–500 frame numbers between 0 and ${frameCount - 1}.` };
  if (recording.getSnapshot().playing && request.mode !== "bookmark") {
    const error = await run({
      action: "activate",
      locate: () => (recording.getSnapshot().playing ? control("play") : null),
      caption: "Pause the recording",
    });
    if (error) return { error, completed };
  }
  const result =
    request.name === "compare"
      ? await scan(root, run, signal)
      : request.frames === "selected"
        ? await selectedHistory(root, initial, run, signal)
        : { runs: [...new Set(request.frames)].map((start) => ({ start, end: start + 1 })) };
  if ("error" in result) return { ...result, completed };
  const runs: readonly DifferenceRun[] = result.runs;
  const pair = "pair" in result ? result.pair : undefined;
  if (pair) pinned = runs;
  if ("history" in result) selected = result.history;
  const { lanes } = recording.getSnapshot();
  const report = {
    completed,
    object: selected && { lane: lanes[selected.lane].label, entity: selected.appearance.entity },
    comparison: pair && {
      lanes: [lanes[pair.a].label, lanes[pair.b].label],
      options: pair.options,
      navigation: ["previous-difference", "next-difference"].map((id) => {
        const node = control(id);
        return { name: node?.ariaLabel, shortcut: node?.dataset.agentShortcut };
      }),
    },
    ranges: runs.slice(0, 500).map(({ start, end }) => ({ first: start, last: end - 1 })),
    truncated: runs.length > 500 || undefined,
    instances: runs.length,
    frameCount: runs.reduce((n, r) => n + r.end - r.start, 0),
  };
  if (!runs.length) {
    pointer.say(
      selected
        ? "No appearances for this object"
        : "No differences with the current comparison settings",
    );
    return report;
  }
  if (request.mode === "bookmark") {
    const outcome = await bookmark(runs, current, control, run, signal);
    if (!("error" in outcome))
      pointer.say(
        outcome.addedCount
          ? `Added ${outcome.addedCount} bookmark${outcome.addedCount === 1 ? "" : "s"} · ${outcome.existingCount} already marked`
          : "All matching frames already have bookmarks",
      );
    return { ...report, ...outcome };
  }

  const shown = [];
  const review = request.mode === "review" || request.name === "review_frames";
  for (const [index, range] of runs.entries()) {
    const { start } = range;
    const view = current();
    if (!view) return { ...report, shown, error: changed };
    const frame = recording.getSnapshot().playhead;
    if (!pausedOn(view, start)) {
      const atOrigin = (name: string) => {
        const { playing, playhead } = recording.getSnapshot();
        return !playing && playhead === frame ? control(name) : null;
      };
      const jump = pair && differencePosition(runs, frame).next === start;
      const error = await run(
        jump
          ? {
              action: "activate",
              locate: () => atOrigin("next-difference"),
              caption: `Next difference · ${rangeLabel(range)}`,
            }
          : {
              action: "set_value",
              locate: () => atOrigin("frame"),
              value: String(start),
              caption: rangeLabel(range),
            },
      );
      if (error) return { ...report, shown, error };
    }
    const here = () => {
      const latest = current();
      return latest && pausedOn(latest, start) ? latest : undefined;
    };
    if (!here()) return { ...report, shown, error: changed };
    const indices = pair ? [pair.a, pair.b] : selected ? [selected.lane] : [];
    const objects = indices.length
      ? await visibleObjects(here, signal, indices, selected?.appearance.entity)
      : undefined;
    const picture = (index: number) =>
      root.querySelector<HTMLElement>(`[data-cursor-id^="frame:"][data-cursor-id$=":${index}"]`);
    const first = objects?.find(({ region, laneIndex }) => {
      const node = picture(laneIndex);
      return region && node && visible(node, region);
    });
    const caption = [
      review && `${index + 1} of ${runs.length}`,
      rangeLabel(range),
      first && `${first.lane} · ${first.label}`.slice(0, 76),
    ]
      .filter(Boolean)
      .join(" · ");
    const locate = () => {
      if (!here()) return null;
      return first ? picture(first.laneIndex) : control("frame");
    };
    const error = await run({ action: "highlight", locate, region: first?.region, caption });
    if (error) return { ...report, shown, error };
    shown.push({ frame: start, objects: index < 12 ? objects : undefined });
    if (!review) break;
    const confirmed = await pointer.wait(caption, index + 1 === runs.length);
    if (!confirmed)
      return {
        ...report,
        shown,
        stopped: true,
        reason: "The user ended the review. Do not resume.",
      };
    if (!here()) return { ...report, shown, error: changed };
  }
  return { ...report, shown };
}

async function visibleObjects(
  here: () => FrameReview | undefined,
  signal: AbortSignal,
  indices: number[],
  entity?: string,
) {
  const end = performance.now() + 2500;
  while (performance.now() < end) {
    const view = here();
    if (!view) return;
    const objects = frameObjects(view, indices, entity);
    if (objects) return objects;
    await nextPaint();
    signal.throwIfAborted();
  }
}
