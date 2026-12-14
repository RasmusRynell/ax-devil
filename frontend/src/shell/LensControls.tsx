import { useState, type KeyboardEvent } from "react";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import type { LensAction, LiveConnection, LiveLens } from "../generated/api";
import { Button } from "../kit/Button";
import { Icon } from "../kit/Icon";
import { FormInput } from "../kit/Form";
import { TONE } from "../kit/look";
import { Refusal } from "../kit/Refusal";
import { reasonText } from "../live/words";

/**
 * The rows of one lens while the user adjusts it. Lens movement is opt-in: only a Set button, Enter in its field,
 * Autofocus or Reset focus moves the lens, never editing a field or opening a stream. `busy` holds them while a motor runs.
 */
export function LensControls({
  lens,
  connection,
  busy,
  onMoved,
}: {
  lens: LiveLens;
  connection: LiveConnection;
  busy: boolean;
  /** A lens action was accepted: read the optics again. */
  onMoved: () => void;
}) {
  const [zoom, setZoom] = useState(String(lens.magnification ?? ""));
  const [focus, setFocus] = useState(String(lens.focus_position ?? ""));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const held = busy || sending;
  const adjust = async (action: LensAction) => {
    if (held) return;
    setSending(true);
    setError(null);
    const result = await ask("POST /api/live/optics/adjust", {
      request: { connection, id: lens.id, action },
    });
    setSending(false);
    if (result.ok) return onMoved();
    const reason = result.error.params.camera;
    setError(reason ? reasonText(reason) : reasonOf(result.error));
  };
  const max = lens.max_magnification;
  const zoomTo = Number(zoom);
  const focusTo = Number(focus);
  const zoomValid = max !== null && zoom.trim() !== "" && zoomTo >= 1 && zoomTo <= max;
  const focusValid = focus.trim() !== "" && focusTo >= 0 && focusTo <= 1;
  // Enter sets the value of the field it is pressed in instead of closing the dialog.
  const enter = (valid: boolean, action: LensAction) => (pressed: KeyboardEvent) => {
    if (pressed.key !== "Enter" || !(pressed.target instanceof HTMLInputElement)) return;
    pressed.preventDefault();
    if (valid) void adjust(action);
  };
  return (
    <>
      <p className={`col-span-full m-0 flex items-center gap-s ${TONE.caution.text}`}>
        <Icon name="triangle-alert" />
        <span className="min-w-0">
          {held ? "Adjusting lens…" : "Changes the camera view for everyone"}
        </span>
      </p>
      {lens.capabilities.includes("zoom") && max !== null && (
        <div className="contents" onKeyDown={enter(zoomValid, { kind: "zoom", value: zoomTo })}>
          <FormInput
            label={`Zoom (1–${max})`}
            value={zoom}
            onChange={setZoom}
            disabled={sending}
            extra={
              <Button
                disabled={held || !zoomValid}
                onClick={() => void adjust({ kind: "zoom", value: zoomTo })}
              >
                Set zoom
              </Button>
            }
          />
        </div>
      )}
      {lens.capabilities.includes("focus") && (
        <div className="contents" onKeyDown={enter(focusValid, { kind: "focus", value: focusTo })}>
          <FormInput
            label="Focus (0–1)"
            value={focus}
            onChange={setFocus}
            disabled={sending}
            extra={
              <Button
                disabled={held || !focusValid}
                onClick={() => void adjust({ kind: "focus", value: focusTo })}
              >
                Set focus
              </Button>
            }
            note={
              <div className="flex flex-wrap gap-s">
                <Button disabled={held} onClick={() => void adjust({ kind: "autofocus" })}>
                  Autofocus
                </Button>
                <Button disabled={held} onClick={() => void adjust({ kind: "reset_focus" })}>
                  Reset focus
                </Button>
              </div>
            }
          />
        </div>
      )}
      {error && (
        <div className="col-span-full">
          <Refusal reason={error} />
        </div>
      )}
    </>
  );
}
