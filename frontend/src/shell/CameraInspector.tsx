import { useEffect, useState } from "react";
import { CameraEvents } from "./CameraEvents";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import type { LiveConnection, LiveLens } from "../generated/api";
import { LensControls } from "./LensControls";
import { Button } from "../kit/Button";
import { Dialog, DialogBody } from "../kit/Dialog";
import { useDiscovery } from "../live/discovery";

/** Inspects the connection as entered without adding a stream or saving edits. */
export function CameraInspector({
  connection,
  onClose,
}: {
  connection: LiveConnection;
  onClose: () => void;
}) {
  const [events, setEvents] = useState(false);
  if (events)
    return (
      <CameraEvents connection={connection} onClose={onClose} onOptics={() => setEvents(false)} />
    );
  return (
    <CameraOptics connection={connection} onClose={onClose} onEvents={() => setEvents(true)} />
  );
}

function CameraOptics({
  connection,
  onClose,
  onEvents,
}: {
  connection: LiveConnection;
  onClose: () => void;
  onEvents: () => void;
}) {
  const { state, reload } = useDiscovery(
    (signal) => ask("POST /api/live/optics", { request: connection, signal }),
    JSON.stringify(connection),
    0,
  );
  const lenses = state.phase === "ready" ? state.value.lenses : [];
  const [selected, setSelected] = useState<LiveLens | null>(null);
  const moving = lenses.some((lens) => lens.zoom_moving || lens.focus_moving);
  useEffect(() => {
    if (!moving) return;
    const timer = setTimeout(reload, 1000);
    return () => clearTimeout(timer);
  }, [moving, reload]);
  if (selected)
    return (
      <LensControls
        lens={selected}
        connection={connection}
        onClose={() => {
          setSelected(null);
          reload();
        }}
      />
    );
  return (
    <Dialog
      title="Camera optics"
      okLabel="Back"
      onOk={onClose}
      footer={<Button onClick={onEvents}>Events</Button>}
      footerStart={
        <Button onClick={reload} disabled={state.phase === "loading"}>
          Refresh
        </Button>
      }
    >
      <DialogBody>
        <div className="flex w-form max-w-full min-w-0 flex-col gap-m wrap-anywhere">
          {state.phase === "loading" && "Reading optics…"}
          {state.phase === "failed" && <p role="alert">{state.text}</p>}
          {state.phase === "invalid" && <p role="alert">{reasonOf(state.error)}</p>}
          {state.phase === "ready" && !lenses.length && "No optics available"}
          {lenses.map((lens) => (
            <section key={lens.id}>
              <div className="flex items-center justify-between gap-s">
                <h3 className="font-semibold">Lens {lens.id}</h3>
                {(lens.capabilities.includes("focus") ||
                  (lens.capabilities.includes("zoom") && lens.max_magnification !== null)) && (
                  <Button disabled={moving} onClick={() => setSelected(lens)}>
                    Adjust lens
                  </Button>
                )}
              </div>
              <p>{lens.capabilities.join(", ")}</p>
              <p>
                Optical zoom: {lens.magnification ?? "Unknown"}
                {lens.max_magnification !== null && ` / ${lens.max_magnification}`}
                {lens.zoom_moving && " (moving)"}
              </p>
              <p>
                Focus: {lens.focus_position ?? "Unknown"}
                {lens.focus_moving && " (moving)"}
              </p>
            </section>
          ))}
        </div>
      </DialogBody>
    </Dialog>
  );
}
