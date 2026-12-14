import type { LiveConnection } from "../generated/api";
import { Button } from "../kit/Button";
import { Dialog, DialogBody } from "../kit/Dialog";
import { useCameraEvents } from "../live/cameraEvents";

/** Show only reported conditions; silence never means the camera is healthy. */
export function CameraEvents({
  connection,
  onClose,
  onOptics,
}: {
  connection: LiveConnection;
  onClose: () => void;
  onOptics: () => void;
}) {
  const { status, health, sound } = useCameraEvents(connection);
  return (
    <Dialog
      title="Camera events"
      okLabel="Back"
      onOk={onClose}
      footerStart={<Button onClick={onOptics}>Optics</Button>}
    >
      <DialogBody>
        <div className="w-form max-w-full min-w-0 wrap-anywhere">
          {status && <p role="status">{status}</p>}
          {!status && (
            <>
              <h3 className="font-semibold">Image health</h3>
              <div className="flex flex-wrap gap-x-m">
                {!health.size && "Not reported"}
                {[...health].map(([condition, active]) => (
                  <span key={condition}>
                    {condition}: {active === null ? "Unknown" : active ? "Active" : "Clear"}
                  </span>
                ))}
              </div>
              <h3 className="font-semibold">Sound pressure</h3>
              {!sound.size && "Not reported"}
              {[...sound.values()].map(({ input, detected, level }) => (
                <p key={input}>
                  {input}:{" "}
                  {detected === null ? "Unknown" : detected ? "Above threshold" : "Below threshold"}
                  {detected !== null &&
                    level !== null &&
                    ` (${detected ? "threshold" : "peak"} ${level.toFixed(1)} dBA)`}
                </p>
              ))}
            </>
          )}
        </div>
      </DialogBody>
    </Dialog>
  );
}
