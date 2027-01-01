import type { LiveConnection } from "../generated/api";
import { Chip } from "../kit/Chips";
import { Form, FormRow, FormSection } from "../kit/Form";
import type { Tone } from "../kit/look";
import { useCameraEvents } from "../live/cameraEvents";

/** How a reported flag reads: set, clear, or reported without a valid value. */
function Flag({ on, set, clear }: { on: boolean | null; set: string; clear: string }) {
  const [tone, text]: [Tone, string] =
    on === null ? ["neutral", "Unknown"] : on ? ["caution", set] : ["success", clear];
  return <Chip tone={tone}>{text}</Chip>;
}

const NOT_REPORTED = <p className="col-span-full m-0 text-muted">Not reported</p>;

/**
 * The camera's Image Health and sound pressure properties, followed while shown. Only reported conditions are listed;
 * silence never means the camera is healthy.
 */
export function CameraEvents({ connection }: { connection: LiveConnection }) {
  const { status, health, sound } = useCameraEvents(connection);
  if (status)
    return (
      <p role="status" className="m-0 text-muted">
        {status}
      </p>
    );
  return (
    <Form>
      <FormSection heading="Image health">
        {!health.size && NOT_REPORTED}
        {[...health].map(([condition, active]) => (
          <FormRow key={condition} label={condition}>
            <Flag on={active} set="Active" clear="Clear" />
          </FormRow>
        ))}
      </FormSection>
      <FormSection heading="Sound pressure">
        {!sound.size && NOT_REPORTED}
        {[...sound.values()].map(({ input, detected, level }) => (
          <FormRow key={input} label={input}>
            <Flag on={detected} set="Above threshold" clear="Below threshold" />
            {detected !== null && level !== null && (
              <span className="text-muted tabular-nums">
                {detected ? "Threshold" : "Peak"} {level.toFixed(1)} dBA
              </span>
            )}
          </FormRow>
        ))}
      </FormSection>
    </Form>
  );
}
