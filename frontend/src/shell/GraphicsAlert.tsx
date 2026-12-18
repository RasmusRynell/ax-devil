import { Banner } from "../kit/Banner";
import { Button } from "../kit/Button";
import { Dialog, DialogBody } from "../kit/Dialog";
import { Icon } from "../kit/Icon";
import { TONE } from "../kit/look";

/** Persistent top-of-window alert shown while WebGL2 is unavailable, with a button to reopen the full explanation. */
export function GraphicsBanner({ onDetails }: { onDetails: () => void }) {
  return (
    <Banner
      role="alert"
      actions={
        <Button size="small" onClick={onDetails}>
          Details
        </Button>
      }
    >
      <strong className={`font-semibold ${TONE.danger.text}`}>Graphics unavailable:</strong> Video
      cannot be drawn without WebGL2.
    </Banner>
  );
}

/** Modal alert shown on top of the window when WebGL2 is unavailable, explaining what to fix. */
export function GraphicsDialog({ reason, onClose }: { reason: string; onClose: () => void }) {
  return (
    <Dialog
      title={
        <span className="flex items-center gap-m">
          <Icon name="triangle-alert" className={TONE.danger.text} />
          <span>Graphics driver or GPU unavailable</span>
        </span>
      }
      okLabel="OK"
      focusOk
      onOk={onClose}
    >
      <DialogBody>
        <p role="alert" className="m-0 max-w-prose whitespace-pre-line select-text">
          {reason}
        </p>
      </DialogBody>
    </Dialog>
  );
}
