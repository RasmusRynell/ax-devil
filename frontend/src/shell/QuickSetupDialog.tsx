import { reasonOf } from "../client/errors";
import { useEffect, useState, type ReactNode } from "react";
import { SETTINGS, type SettingKey } from "../generated/settings";
import { SegmentedControl, TileChoice } from "../kit/Chips";
import { Dialog, DialogBody } from "../kit/Dialog";
import { Checkbox } from "../kit/Fields";
import { FormSection } from "../kit/Form";
import { deviceStore } from "../client/deviceSettings";
import { isEmpty, settingsPatch, useAppearance, useSettings } from "../client/settings";
import { textOf, type Row } from "./SettingField";
import { useRepairIntent } from "./useRepairIntent";
import { useSaveDialog } from "./useSaveDialog";

/** The rows Quick Setup asks for: the settings a new user is most likely to want to choose first. */
const ROWS: readonly Row[] = SETTINGS.filter((row) => row.quick_setup);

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
      <span className={`h-1/5 ${look.panel}`} />
      <span className="flex min-h-0 flex-1">
        <span className={`w-1/4 ${look.panel}`} />
        <span className="flex flex-1 flex-col gap-s p-s">
          <span className={`h-xs w-4/5 rounded-pill ${look.line}`} />
          <span className={`h-xs w-3/5 rounded-pill ${look.line}`} />
          <span className={`h-xs w-2/3 rounded-pill ${look.line}`} />
          <span className={`h-s w-1/4 rounded-pill ${look.accent}`} />
        </span>
      </span>
    </span>
  );
}

/** The System theme shows both windows, the dark one below the diagonal. */
function ThemePreview({ theme }: { theme: string }) {
  return (
    <span
      aria-hidden="true"
      className="relative block aspect-8/5 w-preview compact-tiles:w-row [@media(max-height:20rem)]:hidden"
    >
      {theme !== "dark" && <MiniWindow theme="light" />}
      {theme !== "light" && (
        <MiniWindow theme="dark" className={theme === "auto" ? "clip-diagonal" : ""} />
      )}
    </span>
  );
}

const SAMPLE_SIZE: Record<string, string> = {
  system: "text-size-system",
  small: "text-size-small",
  medium: "text-size-medium",
  large: "text-size-large",
  larger: "text-size-larger",
};

/** "Aa" at the size the option gives, in a box that does not change with the size chosen. */
function TextPreview({ size }: { size: string }) {
  return (
    <span
      aria-hidden="true"
      className={`flex aspect-5/4 w-sample items-end justify-center font-semibold compact-tiles:aspect-auto compact-tiles:w-auto [@media(max-height:20rem)]:hidden ${SAMPLE_SIZE[size] ?? ""}`}
    >
      Aa
    </span>
  );
}

/** Rows that are chosen by looking at a preview; any other row is a segmented control. */
const PREVIEWS: Partial<Record<SettingKey, (value: string) => ReactNode>> = {
  "ui.theme": (value) => <ThemePreview theme={value} />,
  "ui.text_size": (value) => <TextPreview size={value} />,
};

/**
 * The first-run choices, built from the settings table. Theme and text size apply as they are picked; Done, or any
 * other way of closing stores the choices and completion flag. A Server refusal keeps the live preview unconfirmed
 * and persists nothing. If the Server accepted but Device persistence failed, the completion flag is already saved;
 * the notice names the unsaved Device keys. Either failure closes this dialog and reports through `onNotice`.
 */
export function QuickSetupDialog({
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
  return (
    <Dialog title="Quick Setup" okLabel="Done" onOk={() => void done()} busy={saving}>
      <DialogBody>
        <fieldset
          disabled={saving}
          className="relative m-0 flex w-setup max-w-full shrink-0 min-w-0 flex-col gap-m border-0 p-xs short-dialog:gap-s [&_[role=radiogroup]]:flex [&_[role=radiogroup]]:flex-wrap"
        >
          {ROWS.map((row) => {
            if (row.key === "ui.agent_video") {
              if (!window.axDevilWindow?.agent) return null;
              return (
                <section key={row.key} className="flex flex-col gap-xs" data-agent-private="">
                  <Checkbox
                    label={row.label}
                    help={row.description ?? undefined}
                    leading
                    checked={draft[row.key] === true}
                    disabled={!draft["ui.agent_access"]}
                    onChange={(checked) => {
                      repair.edit(row.key);
                      setDraft({ ...draft, [row.key]: checked });
                    }}
                  />
                  <p className="m-0 text-small text-pretty text-muted short-dialog:leading-tight">
                    {row.description}
                  </p>
                </section>
              );
            }
            if (row.key === "ui.agent_access") {
              if (!window.axDevilWindow?.agent) return null;
              return (
                <section key={row.key} className="flex flex-col gap-xs" data-agent-private="">
                  <div className="flex items-center justify-between gap-m">
                    <FormSection heading={row.label} />
                    <SegmentedControl
                      label={row.label}
                      help={row.description ?? undefined}
                      options={[
                        ["on", "On"],
                        ["off", "Off"],
                      ]}
                      value={draft[row.key] ? "on" : "off"}
                      onChange={(choice) => {
                        repair.edit(row.key);
                        setDraft({ ...draft, [row.key]: choice === "on" });
                      }}
                    />
                  </div>
                  <p className="m-0 text-small text-pretty text-muted short-dialog:leading-tight">
                    {row.description}
                  </p>
                </section>
              );
            }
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
            const preview = PREVIEWS[row.key];
            return (
              <section key={row.key} className="flex flex-wrap items-center justify-between gap-s">
                <FormSection heading={row.label} />
                {preview ? (
                  <TileChoice {...choice} preview={preview} />
                ) : (
                  <SegmentedControl {...choice} />
                )}
              </section>
            );
          })}
        </fieldset>
      </DialogBody>
    </Dialog>
  );
}
