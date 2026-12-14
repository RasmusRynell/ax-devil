import { useState } from "react";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import type { LensAction, LiveConnection, LiveLens } from "../generated/api";
import { Button } from "../kit/Button";
import { Dialog, DialogBody } from "../kit/Dialog";
import { Form, FormInput } from "../kit/Form";
import { reasonText } from "../live/words";

/** Lens movement is opt-in and never a side effect of editing a field or opening a stream. */
export function LensControls({
  lens,
  connection,
  onClose,
}: {
  lens: LiveLens;
  connection: LiveConnection;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState(String(lens.magnification ?? ""));
  const [focus, setFocus] = useState(String(lens.focus_position ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const adjust = async (action: LensAction) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await ask("POST /api/live/optics/adjust", {
      request: { connection, id: lens.id, action },
    });
    if (result.ok) {
      onClose();
      return;
    }
    const reason = result.error.params.camera;
    setError(reason ? reasonText(reason) : reasonOf(result.error));
    setBusy(false);
  };
  const canFocus = lens.capabilities.includes("focus");
  const max = lens.max_magnification;
  return (
    <Dialog
      title={`Physical lens ${lens.id}`}
      okLabel="Back"
      onOk={onClose}
      busy={busy}
      error={error}
    >
      <DialogBody>
        <fieldset disabled={busy} className="flex min-w-0 w-form max-w-full flex-col gap-s">
          <p>{busy ? "Adjusting lens…" : "Changes the camera view for everyone."}</p>
          <Form>
            {lens.capabilities.includes("zoom") && max !== null && (
              <FormInput
                label={`Zoom (1–${max})`}
                value={zoom}
                onChange={setZoom}
                extra={
                  <Button
                    disabled={!(Number(zoom) >= 1 && Number(zoom) <= max)}
                    onClick={() => void adjust({ kind: "zoom", value: Number(zoom) })}
                  >
                    Set zoom
                  </Button>
                }
              />
            )}
            {canFocus && (
              <FormInput
                label="Focus (0–1)"
                value={focus}
                onChange={setFocus}
                extra={
                  <Button
                    disabled={!focus.trim() || !(Number(focus) >= 0 && Number(focus) <= 1)}
                    onClick={() => void adjust({ kind: "focus", value: Number(focus) })}
                  >
                    Set focus
                  </Button>
                }
              />
            )}
          </Form>
          {canFocus && (
            <div className="flex flex-wrap gap-s">
              <Button onClick={() => void adjust({ kind: "autofocus" })}>Autofocus</Button>
              <Button onClick={() => void adjust({ kind: "reset_focus" })}>Reset focus</Button>
            </div>
          )}
        </fieldset>
      </DialogBody>
    </Dialog>
  );
}
