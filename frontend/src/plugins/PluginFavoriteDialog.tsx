import { useContext, useState } from "react";
import { FormInput, FormSelect } from "../kit/Form";
import { useBoundViewer } from "../viewer/bound";
import { useViewers } from "../viewer/useViewers";
import { usePluginCommands } from "./listing";
import { LaunchPluginFavoriteContext, RunDialog, type PluginLaunch } from "./RunDialog";

/** Launches a saved action through the shell's command runner, with its progress and cancellation. */
export function useLaunchPluginFavorite() {
  return useContext(LaunchPluginFavoriteContext);
}

/** Names a registered action and saves its lane slots and typed options without running it. */
export function PluginFavoriteDialog({
  initial,
  saveFavorite,
  onClose,
}: {
  initial?: { name: string; launch: PluginLaunch };
  saveFavorite: (name: string, launch: PluginLaunch) => Promise<void>;
  onClose: () => void;
}) {
  const commands = usePluginCommands();
  const target = useBoundViewer(useViewers().active?.id);
  const [name, setName] = useState(initial?.name ?? "");
  const [id, setId] = useState(initial?.launch.command ?? "");
  const command = commands.find((action) => action.id === id);
  return (
    <RunDialog
      key={command?.id}
      command={command}
      target={target}
      initial={initial?.launch.command === id ? initial.launch : undefined}
      title={initial ? "Edit plugin favorite" : "New plugin favorite"}
      okLabel="Save favorite"
      incomplete={!name.trim() || !command}
      header={(tried, busy) => (
        <>
          <FormInput
            label="Name"
            required
            disabled={busy}
            value={name}
            onChange={setName}
            error={tried && !name.trim() ? "Required" : undefined}
          />
          <FormSelect
            label="Action"
            required
            disabled={busy}
            value={command?.id ?? ""}
            options={[
              ["", "Choose"],
              ...commands.map((action) => [action.id, action.title] as const),
            ]}
            onChange={setId}
            error={
              id && !command
                ? `Plugin action unavailable: ${id}`
                : !commands.length
                  ? "No plugin actions available"
                  : tried && !command
                    ? "Required"
                    : undefined
            }
          />
        </>
      )}
      submit={(inputs) => saveFavorite(name.trim(), { type: "plugin", command: id, ...inputs })}
      onClose={onClose}
    />
  );
}
