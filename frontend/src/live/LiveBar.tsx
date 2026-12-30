import type { CSSProperties } from "react";
import type { LiveFeedStatus } from "../generated/api";
import { Chip } from "../kit/Chips";
import { IconButton } from "../kit/IconButton";
import type { Tone } from "../kit/look";
import { TransportBar, type TransportTools } from "../playback/Transport";
import {
  describe,
  headline,
  needsRetry,
  placeholderLines,
  problemLine,
  toneOf,
  utcTime,
  warningText,
} from "./words";
import type { LiveView } from "./view";

/** What the bar asks of the session. */
export interface LiveControls {
  pause(): void;
  resume(): void;
  retry(): void;
}

/** One feed's tag on the video scrim: its name and state, with the full meaning in the tooltip. */
function FeedChip({
  name,
  status,
  behind = false,
  waiting = false,
}: {
  name: string;
  status: LiveFeedStatus;
  behind?: boolean;
  waiting?: boolean;
}) {
  // A decoder that is behind is an error whatever the connection says, until its queue drains.
  const [text, tone, title]: [string, Tone, string] =
    behind && status.status !== "Failed"
      ? ["Behind", "danger", "Behind"]
      : waiting
        ? ["Waiting for data…", "neutral", "Waiting for data…"]
        : [headline(status), toneOf(status), describe(status)];
  return (
    <Chip onCanvas tone={tone} title={`${name}: ${text}. ${title}`}>
      {`${name}: ${text}`}
    </Chip>
  );
}

/**
 * The live viewer's docked controls, with dimensions and UTC time from the frame on screen.
 */
export function LiveBar({
  view,
  controls,
  disabled,
  tools,
}: {
  view: LiveView;
  controls: LiveControls;
  disabled: boolean;
  tools: TransportTools;
}) {
  const { shown, paused, video, overlay, behind, waiting, liveWarnings } = view;
  const problems = [
    problemLine("Video", video),
    overlay && problemLine("Overlay", overlay, view.alternatives),
    overlay && behind && overlay.status !== "Failed" ? "Overlay: Behind" : null,
    ...liveWarnings.map(warningText),
  ].filter((line): line is string => line !== null);
  const retry = (needsRetry(video) ||
    needsRetry(overlay) ||
    liveWarnings.includes("ExtraOverlayFailed")) && (
    <IconButton
      onCanvas
      icon="refresh-cw"
      label="Retry"
      data-cursor-id="transport:retry"
      disabled={disabled}
      onClick={() => controls.retry()}
    />
  );
  return (
    <TransportBar
      label="Live"
      alert={
        problems.length > 0 && (
          <div className="min-w-0 flex-1 text-small select-text" title={problems.join("\n")}>
            {problems.map((line) => (
              <p key={line} className="m-0 truncate" title={line}>
                {line}
              </p>
            ))}
          </div>
        )
      }
      alertAction={retry}
      play={{
        playing: !paused,
        disabled,
        onToggle: () => (paused ? controls.resume() : controls.pause()),
      }}
      left={
        <>
          {paused && (
            <Chip onCanvas tone="danger">
              PAUSED
            </Chip>
          )}
          <FeedChip name="Video" status={video} />
          {overlay && (
            <FeedChip name="Overlay" status={overlay} behind={behind} waiting={waiting} />
          )}
        </>
      }
      right={
        <div className="flex max-w-full flex-wrap items-center justify-end gap-x-s">
          {shown && (
            <output
              aria-label="Video resolution"
              title="Decoded video resolution"
              className="px-xs font-mono text-on-canvas-muted tabular-nums"
            >
              {`${view.width}×${view.height}`}
            </output>
          )}
          <output
            aria-label="Frame"
            title="Live frame number"
            className="border border-transparent px-xs text-right font-mono text-on-canvas tabular-nums"
          >
            {shown ? `#${shown.sequenceId}` : "…"}
          </output>
          <output
            aria-label="Time"
            style={{ "--chars": "15" } as CSSProperties}
            className="chars-wide border border-transparent px-xs text-right font-mono text-on-canvas-muted tabular-nums"
          >
            {shown ? utcTime(shown.timestampUs) : "…"}
          </output>
        </div>
      }
      tools={tools}
    />
  );
}

/** What fills the pane until the first picture: the video's state and why, centred and out of the way of the pointer. */
export function NoPicture({ video }: { video: LiveFeedStatus }) {
  const [state, why] = placeholderLines(video);
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-m p-xl text-center text-on-canvas-muted">
      <p className="m-0">{state}</p>
      <p className="m-0">{why}</p>
    </div>
  );
}
