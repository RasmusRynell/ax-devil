import { reasonOf } from "../client/errors";
import { useEffect, useState } from "react";
import { SETTINGS } from "../generated/settings";
import { SegmentedControl, TileChoice } from "../kit/Chips";
import { Dialog, DialogBody } from "../kit/Dialog";
import { Select } from "../kit/Fields";
import { Icon } from "../kit/Icon";
import { KeyChips } from "../kit/KeyChips";
import { Switch } from "../kit/Switch";
import logo from "../../../assets/icon.png";
import highway from "../../../assets/highway-drive.webp";
import { deviceStore } from "../client/deviceSettings";
import { isEmpty, settingsPatch, useAppearance, useSettings } from "../client/settings";
import { textOf, type Row } from "./SettingField";
import { useRepairIntent } from "./useRepairIntent";
import { useSaveDialog } from "./useSaveDialog";

const setup = SETTINGS.filter((row) => row.initial_setup);
const choices: readonly Row[] = setup.filter((row) => row.kind.type === "choice");
const permissions = setup.filter((row) => row.kind.type === "bool");

/** Another device may already have completed this server's setup. */
export function needsAgentChoice() {
  return Boolean(
    window.axDevilWindow?.agent && deviceStore.readSaved()["ui.agent_access"] === undefined,
  );
}

/** The classes of a miniature window's parts in each theme, whatever theme the app itself shows. */
const WINDOW = {
  light: {
    box: "border-line-strong-light bg-surface-light",
    panel: "bg-panel-light",
    line: "bg-muted-light",
    accent: "bg-accent-light",
  },
  dark: {
    box: "border-line-strong-dark bg-surface-dark",
    panel: "bg-panel-dark",
    line: "bg-muted-dark",
    accent: "bg-accent-dark",
  },
};

/** A miniature app window in one theme's colours. */
function MiniWindow({ theme, className = "" }: { theme: keyof typeof WINDOW; className?: string }) {
  const look = WINDOW[theme];
  return (
    <span
      className={`${look.box} ${className} absolute inset-0 flex flex-col overflow-hidden rounded-control border`}
    >
      <span className={`flex h-1/5 items-center gap-s px-s ${look.panel}`}>
        <span className={`size-s rounded-mark ${look.accent}`} />
        <span className={`h-xs w-1/5 rounded-pill ${look.line}`} />
      </span>
      <span className="flex min-h-0 flex-1 gap-s p-s">
        <span className="flex w-1/4 flex-col gap-s">
          <span className={`h-xs rounded-mark ${look.line}`} />
          <span className={`h-xs w-2/3 rounded-mark ${look.accent}`} />
          <span className={`h-xs rounded-mark ${look.line}`} />
        </span>
        <span className={`relative flex-1 rounded-mark ${look.panel}`}>
          <span className={`absolute top-1/5 left-1/6 h-1/2 w-2/5 border ${look.box}`} />
          <span className={`absolute right-1/6 bottom-1/6 h-1/3 w-1/4 ${look.accent}`} />
        </span>
      </span>
      <span className={`mx-s mb-s h-xs rounded-pill ${look.line}`}>
        <span className={`block h-full w-1/3 rounded-pill ${look.accent}`} />
      </span>
    </span>
  );
}

/** The System theme shows both windows, the dark one below the diagonal. */
function ThemePreview({ theme, selected }: { theme: string; selected: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="relative block aspect-3/2 w-full compact-setup:aspect-5/2 stack-setup:hidden"
    >
      {theme !== "dark" && <MiniWindow theme="light" />}
      {theme !== "light" && (
        <MiniWindow theme="dark" className={theme === "auto" ? "clip-diagonal" : ""} />
      )}
      {selected && (
        <span className="absolute top-0 right-0 grid size-icon place-items-center rounded-pill border border-popup bg-accent text-popup">
          <Icon name="check" className="size-full!" />
        </span>
      )}
    </span>
  );
}

/** The built-in HighwayDrive example never samples the user's workspace or asks for a capture. */
function AgentPreview({ access, video }: { access: boolean; video: boolean }) {
  const visible = access && video;
  const state = !access ? "Agent access is off" : video ? "Video included" : "Video hidden";
  return (
    <figure
      data-agent-private=""
      className="m-0 overflow-hidden rounded-popup border border-line bg-panel"
    >
      <div
        role="img"
        aria-label={
          access ? `HighwayDrive frame 13 with a car detection. ${state}.` : "No screenshot shared"
        }
        className="relative grid aspect-5/2 place-items-center overflow-hidden compact-setup:aspect-4/1"
      >
        {access ? (
          <>
            <div className="absolute top-1/2 aspect-video w-full -translate-y-1/2 bg-video-mask">
              {visible && <img className="size-full" src={highway} alt="" />}
              {/* Track 1 in the 640 × 360 demo frame. The marks remain when the picture is hidden. */}
              <svg
                aria-hidden="true"
                className="absolute inset-0 size-full text-accent-dark"
                viewBox="0 0 640 360"
              >
                <rect
                  x="322"
                  y="163"
                  width="62"
                  height="50"
                  stroke="currentColor"
                  fill="none"
                  strokeWidth="3"
                />
                <rect x="320" y="133" width="50" height="30" fill="currentColor" />
                <text x="326" y="155" className="fill-canvas text-size-larger font-semibold">
                  Car
                </text>
              </svg>
            </div>
            <span className="absolute bottom-s left-s rounded-mark bg-canvas-scrim px-s text-small text-on-canvas">
              Frame 13
            </span>
          </>
        ) : (
          <span className="flex items-center gap-m text-small text-muted">
            <Icon name="eye-off" />
            No screenshot shared
          </span>
        )}
      </div>
      <figcaption className="flex items-center gap-s px-m py-s text-small [@media(max-height:20rem)]:hidden">
        <Icon name={visible ? "eye" : "eye-off"} />
        <span className="font-medium">AI screenshot preview</span>
        <span aria-live="polite" className="ml-auto text-muted compact-setup:hidden">
          {state}
        </span>
      </figcaption>
    </figure>
  );
}

/**
 * The first-run choices, built from the settings table. Theme and text size apply as they are picked; closing the dialog
 * stores the choices and completion flag. A Server refusal keeps the live preview unconfirmed
 * and persists nothing. If the Server accepted but Device persistence failed, the completion flag is already saved;
 * the notice names the unsaved Device keys. Either failure closes this dialog and reports through `onNotice`.
 */
export function InitialSetupDialog({
  onClose,
  onNotice,
}: {
  onClose: () => void;
  onNotice: (message: string) => void;
}) {
  const { values, savedValues, previewDevice, recovered } = useSettings();
  const [base] = useState(savedValues);
  const [opened] = useState(values);
  const [draft, setDraft] = useState(opened);
  const repair = useRepairIntent(recovered);
  const theme = values["ui.theme"];
  const textSize = values["ui.text_size"];
  useEffect(() => {
    setDraft((current) => ({ ...current, "ui.theme": theme, "ui.text_size": textSize }));
  }, [theme, textSize]);
  useAppearance(textOf(draft["ui.theme"]), textOf(draft["ui.text_size"]));
  const { saving, submit } = useSaveDialog(onClose);
  const done = async () => {
    const required = repair.keys();
    // Record the local choice even when the default is accepted. No saved choice means no access.
    if (needsAgentChoice()) required.push("ui.agent_access");
    const patch = settingsPatch(base, { ...draft, "ui.quick_setup_done": true }, opened, required);
    if (isEmpty(patch)) return onClose();
    const outcome = await submit(patch);
    if (outcome.kind === "refused") {
      onNotice(`Could not save these choices: ${reasonOf(outcome.refusal)}`);
      onClose();
    }
  };
  const agent = Boolean(window.axDevilWindow?.agent);
  const access = draft["ui.agent_access"] === true;
  const video = draft["ui.agent_video"] === true;
  return (
    <Dialog
      title={
        <span className="flex items-center gap-l">
          <img src={logo} className="size-setup-icon compact-setup:size-bar" alt="" />
          <span>
            <span className="block text-setup-title compact-setup:text-heading">Initial Setup</span>
            <span
              className="block text-aside font-normal text-muted compact-setup:hidden"
              aria-hidden="true"
            >
              You can change these choices later in Settings.
            </span>
          </span>
        </span>
      }
      okLabel="Finish setup"
      onOk={() => void done()}
      busy={saving}
      footerStart={
        agent &&
        access && (
          <span className="flex items-center gap-s text-small text-muted">
            <KeyChips shortcut="Shift+Esc" /> stops the agent
          </span>
        )
      }
    >
      <DialogBody>
        <fieldset
          disabled={saving}
          className={`m-0 grid max-w-full min-w-0 shrink-0 gap-y-l border-0 border-t border-line px-xs pt-l pb-xs compact-setup:gap-y-m short-dialog:pt-s ${agent ? "w-setup grid-cols-2" : "w-panel"}`}
        >
          <section
            className={`flex min-w-0 flex-col gap-xl py-xs compact-setup:gap-m stack-setup:gap-s ${agent ? "row-span-2 border-r border-line pr-xl stack-setup:row-span-1 stack-setup:border-0 short-dialog:pr-m" : ""}`}
          >
            {choices.map((row) => {
              const choice = {
                label: row.label,
                options: row.kind.options ?? [],
                value: textOf(draft[row.key]),
                onChange: (value: string) => {
                  repair.edit(row.key);
                  if (row.scope === "user") previewDevice(row.key, value);
                  setDraft({ ...draft, [row.key]: value });
                },
              };
              if (row.key === "ui.theme") {
                return (
                  <div key={row.key} className="flex flex-col gap-m short-dialog:gap-s">
                    <span className="font-semibold stack-setup:hidden">{row.label}</span>
                    <TileChoice
                      {...choice}
                      wide
                      preview={(theme) => (
                        <ThemePreview theme={theme} selected={choice.value === theme} />
                      )}
                    />
                  </div>
                );
              }
              return (
                <div
                  key={row.key}
                  className="border-t border-line pt-xl compact-setup:pt-m stack-setup:pt-s"
                >
                  {row.kind.toggle ? (
                    <div className="flex flex-wrap items-center justify-between gap-x-m gap-y-xs">
                      <span className="font-semibold">{row.label}</span>
                      <SegmentedControl {...choice} />
                    </div>
                  ) : (
                    <Select
                      {...choice}
                      label={<span className="font-semibold">{row.label}</span>}
                    />
                  )}
                </div>
              );
            })}
          </section>
          {agent && (
            <>
              <section
                data-agent-private=""
                className="col-start-2 row-start-1 flex min-w-0 flex-col gap-l border-line pl-xl stack-setup:row-span-2 stack-setup:border-l compact-setup:gap-m short-dialog:pl-m"
              >
                {permissions.map((row) => {
                  const disabled = row.key === "ui.agent_video" && !access;
                  const help = disabled
                    ? "Turn on agent access to choose whether screenshots include video."
                    : row.description;
                  return (
                    <div key={row.key}>
                      <div className="font-semibold stack-setup:text-aside">
                        <Switch
                          label={row.label}
                          help={help ?? undefined}
                          disabled={disabled}
                          checked={!disabled && draft[row.key] === true}
                          onChange={(checked) => {
                            repair.edit(row.key);
                            setDraft({ ...draft, [row.key]: checked });
                          }}
                        />
                      </div>
                      <p className="mt-xs mb-0 text-aside text-pretty text-muted compact-setup:text-small">
                        {help}
                      </p>
                    </div>
                  );
                })}
              </section>
              <div className="col-start-2 min-w-0 pl-xl short-dialog:pl-m stack-setup:col-start-1 stack-setup:pr-xl stack-setup:pl-0 stack-setup:short-dialog:pr-m">
                <AgentPreview access={access} video={video} />
              </div>
            </>
          )}
        </fieldset>
      </DialogBody>
    </Dialog>
  );
}
