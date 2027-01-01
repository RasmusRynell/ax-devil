import {
  createContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { FavoriteLaunch, LaneReaderInfo, TaskProgressInfo } from "../generated/api";
import { Dialog, DialogBody } from "../kit/Dialog";
import { Form, FormSelect } from "../kit/Form";
import {
  FieldControl,
  misread,
  needsValue,
  plainForm,
  settingsOf,
  textOf,
} from "../resolvers/fields";
import { useCommand, useSessionId } from "../session/session";
import { boundViewers, type BoundViewer } from "../viewer/bound";
import type { PluginCommand } from "./listing";
import { streamTask } from "./tasks";
import type { RunAt } from "./types";

export type { RunAt };
export type PluginLaunch = Extract<FavoriteLaunch, { type: "plugin" }>;
type Inputs = Pick<PluginLaunch, "lanes" | "options">;

/** Runs a command by id as the shell does; the shell offers it so a view's key reaches the commands it may. */
export const RunCommandContext = createContext<(id: string, at?: RunAt) => void>(() => {});

/** The shell's runner, also used for saved commands that already have their inputs. */
export const LaunchPluginFavoriteContext = createContext<(launch: PluginLaunch) => Promise<void>>(
  () => Promise.reject(new Error("Plugin actions are unavailable")),
);

const progressText = ({ done, total, text }: TaskProgressInfo) =>
  [text, total ? `${done ?? 0} / ${total}` : done].filter((part) => part !== undefined).join(" ");

const noStream = () => () => {};
const noLanes = () => undefined;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Runtime lane commands receive a single RunAt.slot instead of a manifest's named inputs.
const inputsOf = (command?: PluginCommand): LaneReaderInfo["lanes"] =>
  command?.reader?.lanes ?? (command?.on === "lane" ? [["slot", "Lane"]] : []);

/** Shared lane and option form for running a command now or saving its inputs for later. */
export function RunDialog({
  command,
  target,
  slot,
  initial,
  title,
  okLabel,
  header,
  incomplete,
  progress,
  submit,
  onClose,
}: {
  command?: PluginCommand;
  target?: BoundViewer;
  slot?: string;
  initial?: Inputs;
  title: string;
  okLabel: string;
  header?: (tried: boolean, busy: boolean) => ReactNode;
  incomplete?: boolean;
  progress?: TaskProgressInfo;
  submit: (inputs: Inputs) => Promise<void>;
  onClose: () => void;
}) {
  const stream = target?.stream;
  const lanes =
    useSyncExternalStore(
      stream?.subscribe ?? noStream,
      stream ? () => stream.getSnapshot().lanes : noLanes,
    ) ?? [];
  const inputs = inputsOf(command);
  const fields = command?.reader?.options ?? [];
  const [picks, setPicks] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      inputs.map(([key, label], at) => [
        key,
        initial?.lanes[key] ??
          ((at === 0 && lanes.find((found) => found.slot === slot)?.slot) ||
            lanes.find((found) => found.slot === key || found.label === label)?.slot ||
            ""),
      ]),
    ),
  );
  const [draft, setDraft] = useState(() => textOf(fields, initial?.options ?? {}));
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const form = { ...plainForm(draft, setDraft), tried };
  const options = settingsOf(fields, draft);
  const available = (key: string) => lanes.some((lane) => lane.slot === picks[key]);
  const missing =
    incomplete ||
    inputs.some(([key]) => !available(key)) ||
    fields.some(
      (field) => misread(field, draft) || (needsValue(field) && options[field.key] === undefined),
    );

  const run = async () => {
    setFailure(null);
    setBusy(true);
    try {
      await submit({ lanes: picks, options });
      onClose();
    } catch (error) {
      setFailure(message(error));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={title}
      okLabel={okLabel}
      busy={busy}
      incomplete={missing}
      onIncomplete={() => setTried(true)}
      onOk={() => void run()}
      onCancel={onClose}
      error={failure}
    >
      <DialogBody>
        <Form>
          {header?.(tried, busy)}
          {inputs.map(([key, label]) => (
            <FormSelect
              key={key}
              label={label}
              required
              value={available(key) ? picks[key] : ""}
              options={[["", "Choose"], ...lanes.map((lane) => [lane.slot, lane.label] as const)]}
              onChange={(picked) => setPicks((now) => ({ ...now, [key]: picked }))}
              disabled={busy}
              error={
                !lanes.length
                  ? "Open a video with lanes first"
                  : !available(key) && (tried || picks[key])
                    ? "Choose a lane"
                    : undefined
              }
            />
          ))}
          {fields.map((field) => (
            <FieldControl key={field.key} field={field} form={form} />
          ))}
        </Form>
        {progress && (
          <p role="status" className="m-0 text-muted">
            {progressText(progress)}
          </p>
        )}
      </DialogBody>
    </Dialog>
  );
}

interface Run {
  command: PluginCommand;
  reader: LaneReaderInfo;
  target?: BoundViewer;
  slot?: string;
  favorite: boolean;
  controller: AbortController;
}

/** What the shell lends the runner: the viewer in front, and where to say why nothing ran. */
interface Shell {
  front: number | undefined;
  notify: (message: string) => void;
}

/** Runs registered commands, prompting for manifest inputs only when they weren't supplied by a favorite. */
export function useRunPlugin(commands: readonly PluginCommand[], { front, notify }: Shell) {
  const send = useCommand();
  const session = useSessionId();
  const [open, setOpen] = useState<Run | null>(null);
  const [progress, setProgress] = useState<TaskProgressInfo>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const close = (run: Run) => {
    if (run.controller.signal.aborted) return;
    run.controller.abort();
    setOpen(null);
    setProgress(undefined);
  };

  const execute = async (
    { command, reader, target, controller }: Run,
    { lanes, options }: Inputs,
  ) => {
    const { signal } = controller;
    setProgress(undefined);
    if (reader.kind === "derived_lane") {
      if (!target) throw new Error("Open a video first");
      await send({
        type: "content",
        command: {
          type: "setDerivedLane",
          item: target.item,
          slot: command.id,
          lane: { label: command.title, handler: reader.id, options, lanes, video: reader.video },
        },
      });
    } else {
      await streamTask(
        session,
        target,
        { handler: reader.id, lanes, options },
        (update) => {
          if (!signal.aborted) setProgress(update);
        },
        signal,
      );
    }
  };

  const start = async (id: string, at: RunAt = {}, favorite?: PluginLaunch) => {
    const command = commands.find((found) => found.id === id);
    if (!command) return notify(`Plugin action unavailable: ${id}`);
    const target = boundViewers(front).find(
      (viewer) =>
        (!favorite || viewer.viewer === front) &&
        (at.item === undefined || viewer.item === at.item) &&
        (at.entry === undefined || viewer.entry === at.entry),
    );
    if (favorite && command.on !== "app" && !target) return notify("Open a video first");
    if (
      favorite &&
      inputsOf(command).some(
        ([key]) =>
          !target?.stream.getSnapshot().lanes.some((lane) => lane.slot === favorite.lanes[key]),
      )
    )
      return notify("The open video is missing a lane this favorite needs");

    const { runtime, reader } = command;
    if (runtime) {
      const context =
        favorite && command.on !== "app" && target
          ? { item: target.item, entry: target.entry, slot: favorite.lanes.slot }
          : at;
      return runtime.run(context);
    }
    if (!reader) return notify(`Plugin action unavailable: ${id}`);
    const needsEntry = reader.kind === "derived_lane" || reader.video || reader.lanes.length > 0;
    if (!target && (command.on !== "app" || needsEntry)) return notify("Open it first");
    const controller = new AbortController();
    request.current = controller;
    const next = {
      command,
      reader,
      target: needsEntry ? target : undefined,
      slot: at.slot,
      favorite: !!favorite,
      controller,
    };
    setOpen(next);
    if (favorite) {
      try {
        await execute(next, favorite);
      } catch (error) {
        if (!controller.signal.aborted) notify(message(error));
      } finally {
        close(next);
      }
    }
  };
  const report = (error: unknown) => notify(message(error));
  return {
    run: (id: string, at?: RunAt) => void start(id, at).catch(report),
    launchFavorite: (favorite: PluginLaunch) => start(favorite.command, {}, favorite).catch(report),
    running: open !== null,
    dialog:
      open &&
      (open.favorite ? (
        <Dialog title={open.command.title} onCancel={() => close(open)}>
          <DialogBody>
            <p role="status" className="m-0 text-muted">
              {progress ? progressText(progress) : "Running…"}
            </p>
          </DialogBody>
        </Dialog>
      ) : (
        <RunDialog
          {...open}
          title={open.command.title}
          okLabel="Run"
          progress={progress}
          submit={(inputs) => execute(open, inputs)}
          onClose={() => close(open)}
        />
      )),
  };
}
