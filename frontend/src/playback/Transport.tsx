import { type CSSProperties, type ReactNode, useState } from "react";
import type { Shortcuts } from "../client/commands";
import { TextField } from "../kit/Fields";
import { Icon } from "../kit/Icon";
import { IconButton } from "../kit/IconButton";
import { ownKeys } from "../kit/keys";
import { Menu, type MenuEntry } from "../kit/Menu";
import { Popover } from "../kit/Popover";
import { useScrub } from "./scrub";
import { seekBand } from "./seekBand";
import type { PlaybackStream } from "./stream";
import { timecode } from "./timecode";
import type { PlaybackView } from "./view";

/** What the transport asks of the stream. */
export type Controls = Pick<
  PlaybackStream,
  "togglePlay" | "step" | "seek" | "setSpeed" | "frameTime"
>;

/** The current shortcut bindings and Media tools, which remain available to a view-only seat. */
export interface TransportTools {
  warnings?: ReactNode;
  open: boolean;
  selected?: boolean;
  shortcuts: Shortcuts;
  onToggle: () => void;
  /** Current picture zoom factor (> 1 when zoomed in) and one-click reset to fit. */
  zoom?: { factor: number; onReset?: () => void };
}

const BUTTON = "size-row rounded-control";
const TRANSPORT_FIELD =
  "border border-canvas-line enabled:hover:border-on-canvas-muted enabled:hover:bg-canvas-hover";
// Space and Enter activate the focused button, not the shell's play-pause.
const BUTTON_KEYS = ownKeys(new Set([" ", "Enter"]));

/** One docked row shared by live and recorded viewers, with feed alerts above it. */
export function TransportBar({
  alert,
  alertAction,
  rail,
  play,
  left,
  right,
  tools,
  label,
}: {
  /** Error or warning content shown in an alert box above the controls. */
  alert?: ReactNode;
  /** Action button rendered beside `alert` inside the alert box. */
  alertAction?: ReactNode;
  /** Optional rail between the actions and the readouts. */
  rail?: ReactNode;
  /** Play/pause action on the left edge. */
  play: { playing: boolean; disabled: boolean; onToggle: () => void };
  /** Controls placed after Play/Pause. */
  left?: ReactNode;
  /** Readouts and controls placed before Media tools. */
  right?: ReactNode;
  tools?: TransportTools;
  /** Accessible name of the toolbar. */
  label: string;
}) {
  const zoomed = tools?.zoom && tools.zoom.factor > 1.005 ? tools.zoom : null;
  return (
    <div
      data-transport-bar=""
      className="@container video-dock shrink-0 border-t border-canvas-line bg-video-field text-on-canvas"
    >
      {alert && (
        <div className="w-full px-s">
          <div
            role="alert"
            data-keeps-chrome="alert"
            className="flex min-w-0 items-center gap-s text-small text-on-canvas-danger"
          >
            {alert}
            {alertAction}
          </div>
        </div>
      )}
      <div
        role="toolbar"
        aria-label={label}
        data-keeps-chrome="transport"
        className="flex min-w-0 flex-wrap items-center px-xs @transport-wide:gap-x-xs @transport-wide:px-s @deck:gap-s @deck:px-m @deck:py-xs"
      >
        <div className="flex max-w-full flex-wrap items-center gap-xs">
          <IconButton
            onCanvas
            icon={play.playing ? "pause" : "play"}
            label={play.playing ? "Pause" : "Play"}
            data-cursor-id="transport:play"
            shortcut={tools?.shortcuts["play-pause"]}
            disabled={play.disabled}
            onClick={play.onToggle}
            className={BUTTON}
          />
          {left}
        </div>
        {rail && (
          <div className="order-first min-w-0 basis-full @hub:order-none @hub:mx-s @hub:min-w-title-least @hub:basis-0 @hub:flex-1">
            {rail}
          </div>
        )}
        <div
          aria-hidden="true"
          className={rail ? "min-w-0 flex-1 @hub:hidden" : "min-w-0 flex-1"}
        />
        {right}
        {tools?.warnings}
        {zoomed && (
          <IconButton
            onCanvas
            icon="rotate-ccw"
            label="Reset zoom"
            caption={
              <span className="font-mono text-aside tabular-nums">
                {Math.round(zoomed.factor * 100)}%
              </span>
            }
            shortcut={tools?.shortcuts["zoom-reset"]}
            data-cursor-id="transport:zoom-reset"
            disabled={!zoomed.onReset}
            onClick={zoomed.onReset}
            onKeyDown={BUTTON_KEYS}
            onKeyUp={BUTTON_KEYS}
            className="w-auto gap-xs rounded-control bg-canvas-accent/35 px-s"
          />
        )}
        {tools && (
          <IconButton
            onCanvas
            icon="layout-list"
            label="Media tools"
            caption={
              <span className="hidden whitespace-nowrap text-aside @deck:inline">
                {tools.selected && !tools.open ? "Inspect" : "Media tools"}
              </span>
            }
            shortcut={tools.shortcuts["media-tools"]}
            data-cursor-id="transport:media-tools"
            aria-pressed={tools.open}
            onClick={tools.onToggle}
            onKeyDown={BUTTON_KEYS}
            onKeyUp={BUTTON_KEYS}
            aria-description={tools.selected && !tools.open ? "Inspect selected object" : undefined}
            className={`ml-auto rounded-control aria-pressed:bg-canvas-hover @deck:w-auto @deck:gap-s @deck:px-s ${tools.selected && !tools.open ? "bg-canvas-accent/50" : ""}`}
          />
        )}
      </div>
    </div>
  );
}

const PRESETS = [0.25, 0.5, 1, 1.5, 2, 4];
const PRESET_ENTRIES: readonly MenuEntry[] = PRESETS.map((speed) => ({
  kind: "check",
  id: String(speed),
  label: `${speed}×`,
}));

/** A speed of any value, for the one the presets lack; Enter sets it, and the stream keeps it within its range. */
function CustomSpeed({ speed, onSet }: { speed: number; onSet: (speed: number) => void }) {
  const [text, setText] = useState(String(speed));
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const typed = Number(text);
        if (text.trim() !== "" && Number.isFinite(typed)) onSet(typed);
        else setText(String(speed));
      }}
    >
      <TextField label="Custom" value={text} onChange={setText} />
    </form>
  );
}

/** The speed button, which opens the presets with the current one checked and a field for any other speed. */
function SpeedPicker({
  speed,
  disabled,
  onChange,
}: {
  speed: number;
  disabled: boolean;
  onChange: (speed: number) => void;
}) {
  const shown = <span className="truncate tabular-nums">{speed}×</span>;
  return (
    <span
      data-cursor-id="transport:speed"
      className="flex min-w-0 max-w-field @max-deck:text-small"
    >
      {disabled ? (
        <span className="flex h-row items-center text-on-canvas-muted">{shown}</span>
      ) : (
        <Popover
          onCanvas
          label="Speed"
          trigger={
            <>
              {shown}
              <Icon name="chevron-down" />
            </>
          }
          className={`${TRANSPORT_FIELD} justify-center gap-xs px-s @max-compact:px-xs`}
        >
          {(close) => (
            <div className="flex flex-col gap-s">
              <Menu
                entries={PRESET_ENTRIES}
                checked={new Set([String(speed)])}
                onSelect={(preset) => {
                  onChange(Number(preset.id));
                  close();
                }}
              />
              <CustomSpeed
                speed={speed}
                onSet={(typed) => {
                  onChange(typed);
                  close();
                }}
              />
            </div>
          )}
        </Popover>
      )}
    </span>
  );
}

/** The frame on screen as a field: Enter or leaving it goes to the frame typed, within the video (below 0 is 0); Escape and text that is no frame put back the frame on screen. */
function FrameField({
  shown,
  last,
  playhead,
  disabled,
  onSeek,
}: {
  shown: number | undefined;
  last: number;
  playhead: number;
  disabled: boolean;
  onSeek: (frame: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const typed = draft?.trim();
    setDraft(null);
    if (typed === undefined || !/^-?\d+$/.test(typed)) return;
    const frame = Math.max(0, Math.min(last, Number(typed)));
    if (frame !== playhead) onSeek(frame);
  };
  return (
    <input
      type="text"
      inputMode="numeric"
      aria-label="Frame"
      data-cursor-id="transport:frame"
      autoComplete="off"
      spellCheck={false}
      disabled={disabled}
      value={draft ?? String(shown ?? "")}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        else if (event.key === "Escape") setDraft(null);
      }}
      style={{ "--chars": Math.max(3, String(last).length) } as CSSProperties}
      className={`${TRANSPORT_FIELD} chars-wide h-row w-0 rounded-control bg-transparent px-xs text-right font-mono text-on-canvas tabular-nums focus-ring-inset disabled:border-transparent`}
    />
  );
}

interface Props {
  controls: Controls;
  view: PlaybackView;
  /** For a seat that may not change what the window shows: the controls report the video and do nothing. */
  disabled?: boolean;
  tools?: TransportTools;
  /** Saves a bookmark at the current frame; omitted when bookmarks cannot be added. */
  onBookmark?: () => void;
  /** Frames of this entry that currently hold a bookmark, marked along the seek bar. */
  bookmarkedFrames?: readonly number[];
}

/**
 * The playback controls below the video: seek bar, play and step buttons, the frame and time of the
 * frame on screen, quick bookmark button, and the speed. The frame count and time describe the frame shown, or the
 * frame picked while the seek bar is held; the seek bar the position asked for. A frame that failed to decode says why.
 */
export function Transport({
  controls,
  view,
  disabled = false,
  tools,
  onBookmark,
  bookmarkedFrames = [],
}: Props) {
  const last = Math.max(0, view.frameCount - 1);
  const { shown, playing, frameError } = view;
  const scrub = useScrub(controls, view);
  // While the bar is held the readouts follow the frame picked, not the one on screen.
  const frame = scrub.picked ?? shown?.sequenceId;
  const timeUs = scrub.picked === null ? shown?.timestampUs : controls.frameTime(scrub.picked);
  const position = scrub.picked ?? view.playhead;
  // Any seek made here ends a pick that still waits for its own.
  const seekTo = (frame: number) => {
    scrub.clear();
    controls.seek(frame);
  };
  const stepBy = (delta: number) => {
    scrub.clear();
    controls.step(delta);
  };
  const bookmarked = frame !== undefined && bookmarkedFrames.includes(frame);
  return (
    <TransportBar
      label="Transport"
      alert={
        frameError && (
          <p className="m-0 truncate" title={frameError.reason}>
            Frame {frameError.sequenceId} cannot be shown: {frameError.reason}
          </p>
        )
      }
      rail={
        <div className="relative h-row w-full">
          <div className="absolute inset-x-0 top-1/2 h-s -translate-y-1/2 overflow-hidden rounded-pill bg-canvas-hover">
            {view.cached.map(([first, final]) => {
              const { from, span } = seekBand(first, final, view.frameCount);
              return (
                <span
                  key={first}
                  style={{ "--from": from, "--span": span } as CSSProperties}
                  className="seek-band"
                />
              );
            })}
            {last > 0 &&
              bookmarkedFrames.map((mark) => (
                <span
                  key={mark}
                  aria-hidden="true"
                  style={{ left: `${(Math.min(Math.max(mark, 0), last) / last) * 100}%` }}
                  className="pointer-events-none absolute inset-y-0 w-xs -translate-x-1/2 rounded-pill bg-on-canvas-caution"
                />
              ))}
          </div>
          <input
            type="range"
            aria-label="Timeline"
            data-cursor-id="transport:seek"
            data-shown-frame={shown?.sequenceId}
            data-paused-frame={playing ? undefined : view.playhead}
            data-failed-frame={frameError?.sequenceId}
            aria-valuetext={`Frame ${position} of ${last}`}
            min={0}
            max={last}
            step={1}
            disabled={disabled}
            value={position}
            onChange={(event) => scrub.change(event.target.valueAsNumber)}
            onPointerDown={(event) =>
              event.button === 0 && scrub.press(view.playhead, event.pointerId)
            }
            onBlur={scrub.release}
            style={{ "--seek-fill": last > 0 ? position / last : 0 } as CSSProperties}
            className="seek-bar relative m-0 h-row w-full min-w-0"
          />
        </div>
      }
      play={{ playing, disabled, onToggle: () => controls.togglePlay() }}
      left={
        <>
          <IconButton
            onCanvas
            icon="step-back"
            label="Back 1 frame"
            data-cursor-id="transport:step-back"
            shortcut={tools?.shortcuts["step-back"]}
            disabled={disabled}
            onClick={() => stepBy(-1)}
            className={BUTTON}
          />
          <IconButton
            onCanvas
            icon="step-forward"
            label="Forward 1 frame"
            data-cursor-id="transport:step-forward"
            shortcut={tools?.shortcuts["step-forward"]}
            disabled={disabled}
            onClick={() => stepBy(1)}
            className={BUTTON}
          />
        </>
      }
      right={
        <>
          <span className="inline-flex min-w-0 items-center gap-s whitespace-nowrap @max-compact:text-small">
            <FrameField
              shown={frame}
              last={last}
              playhead={view.playhead}
              disabled={disabled}
              onSeek={seekTo}
            />
            <span
              className="truncate font-mono text-on-canvas-muted tabular-nums @max-transport-wide:hidden"
              title={`Last frame: ${last}`}
            >
              / {last}
            </span>
          </span>
          <output
            aria-label="Time"
            style={{ "--chars": timecode(view.durationUs).length } as CSSProperties}
            className="chars-wide border border-transparent px-xs text-right font-mono text-on-canvas-muted tabular-nums @transport-wide:mx-s @max-deck:text-small"
          >
            {timeUs === undefined ? "…" : timecode(timeUs)}
          </output>
          <SpeedPicker
            speed={view.speed}
            disabled={disabled}
            onChange={(speed) => controls.setSpeed(speed)}
          />
          {onBookmark && (
            <IconButton
              onCanvas
              icon={bookmarked ? "bookmark-filled" : "bookmark"}
              label="Add bookmark"
              shortcut={tools?.shortcuts["add-bookmark"]}
              data-cursor-id="transport:bookmark"
              aria-pressed={bookmarked || undefined}
              disabled={disabled}
              onClick={onBookmark}
              onKeyDown={BUTTON_KEYS}
              onKeyUp={BUTTON_KEYS}
              className={`${BUTTON} ${bookmarked ? "bg-canvas-accent/30 text-on-canvas-caution" : ""}`}
            />
          )}
        </>
      }
      tools={tools}
    />
  );
}
