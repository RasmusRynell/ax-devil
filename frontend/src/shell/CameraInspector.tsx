import { useEffect, useId, useState } from "react";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import type { LiveConnection, LiveLens, LiveOptics } from "../generated/api";
import { Button } from "../kit/Button";
import { Chip } from "../kit/Chips";
import { Dialog, DialogBody } from "../kit/Dialog";
import { Form, FormRow, FormSection } from "../kit/Form";
import { IconButton } from "../kit/IconButton";
import { Refusal } from "../kit/Refusal";
import { Tabs } from "../kit/Tabs";
import { useDiscovery, type Asked } from "../live/discovery";
import { CameraEvents } from "./CameraEvents";
import { LensControls } from "./LensControls";

type Page = "Optics" | "Events";
const PAGES: readonly Page[] = ["Optics", "Events"];

/**
 * One camera's optics and event properties, on a tab each, asked only while their tab shows. Nothing here changes
 * the camera except a lens action the user takes after choosing Adjust.
 */
export function CameraInspector({
  name,
  connection,
  onClose,
}: {
  /** The camera as the user knows it: its name in the sidebar or the host typed in the form. */
  name: string;
  connection: LiveConnection;
  onClose: () => void;
}) {
  const [page, setPage] = useState<Page>("Optics");
  const panel = useId();
  const optics = useDiscovery(
    page === "Optics"
      ? (signal) => ask("POST /api/live/optics", { request: connection, signal })
      : null,
    JSON.stringify(connection),
    0,
  );
  return (
    <Dialog title={name} okLabel="Close" onOk={onClose}>
      {/* The tabs stay in view while a page too tall for the window scrolls under them. */}
      <div className="flex min-h-0 w-form max-w-full min-w-0 flex-1 flex-col gap-m">
        <Tabs
          label="Camera"
          tabs={PAGES}
          value={page}
          onChange={setPage}
          panelId={panel}
          trailing={
            page === "Optics" && (
              <IconButton
                icon="refresh-cw"
                label="Refresh"
                disabled={optics.state.phase === "loading"}
                onClick={optics.reload}
              />
            )
          }
        />
        <DialogBody>
          <div id={panel} role="tabpanel" aria-label={page} className="min-w-0 wrap-anywhere">
            {page === "Optics" ? (
              <Optics connection={connection} {...optics} />
            ) : (
              <CameraEvents connection={connection} />
            )}
          </div>
        </DialogBody>
      </div>
    </Dialog>
  );
}

const number = (value: number) => String(Math.round(value * 100) / 100);

/** A reading with a Moving chip while its motor runs. */
function Reading({ text, moving }: { text: string; moving: boolean }) {
  return (
    <>
      <span className="flex min-h-row items-center tabular-nums">{text}</span>
      {moving && <Chip tone="caution">Moving</Chip>}
    </>
  );
}

function Optics({ connection, state, reload }: { connection: LiveConnection } & Asked<LiveOptics>) {
  // A refresh keeps the last reading on screen, so polling a moving lens neither flickers nor drops an open Adjust.
  const [lenses, setLenses] = useState<LiveLens[] | null>(null);
  if (state.phase === "ready" && state.value.lenses !== lenses) setLenses(state.value.lenses);
  const [adjusting, setAdjusting] = useState<string | null>(null);
  const moving = !!lenses?.some((lens) => lens.zoom_moving || lens.focus_moving);
  useEffect(() => {
    if (!moving || state.phase !== "ready") return;
    const timer = setTimeout(reload, 1000);
    return () => clearTimeout(timer);
  }, [moving, state.phase, reload]);
  if (state.phase === "failed") return <Refusal reason={state.text} />;
  if (state.phase === "invalid") return <Refusal reason={reasonOf(state.error)} />;
  if (!lenses) return <p className="m-0 text-muted">Reading optics…</p>;
  if (!lenses.length) return <p className="m-0 text-muted">No optics</p>;
  return (
    <Form>
      {lenses.map((lens) => {
        const zoom = lens.capabilities.includes("zoom") || lens.magnification !== null;
        const focus = lens.capabilities.includes("focus") || lens.focus_position !== null;
        const adjustable =
          lens.capabilities.includes("focus") ||
          (lens.capabilities.includes("zoom") && lens.max_magnification !== null);
        const open = adjusting === lens.id;
        return (
          <FormSection
            key={lens.id}
            heading={`Lens ${lens.id}`}
            action={
              adjustable && (
                <Button
                  size="small"
                  aria-expanded={open}
                  onClick={() => setAdjusting(open ? null : lens.id)}
                >
                  {open ? "Done" : "Adjust"}
                </Button>
              )
            }
          >
            {open ? (
              <LensControls
                key={`${lens.magnification}/${lens.focus_position}`}
                lens={lens}
                connection={connection}
                busy={moving}
                onMoved={reload}
              />
            ) : (
              <>
                {zoom && (
                  <FormRow label="Zoom">
                    <Reading
                      text={`${lens.magnification === null ? "Unknown" : `${number(lens.magnification)}×`}${lens.max_magnification === null ? "" : ` of ${number(lens.max_magnification)}×`}`}
                      moving={lens.zoom_moving}
                    />
                  </FormRow>
                )}
                {focus && (
                  <FormRow label="Focus">
                    <Reading
                      text={lens.focus_position === null ? "Unknown" : number(lens.focus_position)}
                      moving={lens.focus_moving}
                    />
                  </FormRow>
                )}
                {!zoom && !focus && (
                  <p className="col-span-full m-0 text-muted">{lens.capabilities.join(", ")}</p>
                )}
              </>
            )}
          </FormSection>
        );
      })}
    </Form>
  );
}
