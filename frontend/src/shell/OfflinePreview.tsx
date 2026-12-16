import { useEffect, useRef, useState } from "react";
import { reasonOf } from "../client/errors";
import { refusalOf } from "../client/resource";
import type { ItemRecipe, OfflineChange, OfflineSetup } from "../generated/api";
import { Button } from "../kit/Button";
import { Dialog } from "../kit/Dialog";
import { resolvePlaylists } from "../resolvers/resolve";
import { useCommand, useSessionId } from "../session/session";
import { AddPlaylistDialog } from "./AddPlaylistDialog";
import { AddVideoDialog } from "./AddVideoDialog";
import { checkFiles } from "./useFileProblems";

function Settings({ values }: { values: Record<string, unknown> }) {
  return Object.entries(values).map(([key, value]) => (
    <div key={key}>
      <span className="text-muted">{`${key}: `}</span>
      {Array.isArray(value) && value.every((entry) => typeof entry === "string")
        ? value.map((entry, index) => <div key={index}>{entry}</div>)
        : typeof value === "string"
          ? value
          : JSON.stringify(value)}
    </div>
  ));
}

/** Preview a stored recipe. Only Add creates a workspace item; editing changes the library alone. */
export function OfflinePreview({
  setup,
  change,
  close,
}: {
  setup: OfflineSetup;
  change: (request: OfflineChange) => Promise<void>;
  close: () => void;
}) {
  const { id, recipe, name, favorite } = setup;
  const [editor, setEditor] = useState<"edit" | "duplicate" | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const command = useCommand();
  const session = useSessionId();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const run = async (action: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem(null);
    try {
      await action(controller.signal);
      if (!controller.signal.aborted) close();
    } catch (error) {
      if (controller.signal.aborted) return;
      setBusy(false);
      setProblem(reasonOf(refusalOf(error)));
    }
  };
  const add = async (signal: AbortSignal) => {
    if (recipe.type === "Video") {
      const problems = await checkFiles(
        [recipe.path, ...recipe.overlays.map((o) => o.path)],
        signal,
      );
      if (signal.aborted) return;
      if (problems.size)
        throw new Error([...problems].map(([path, why]) => `${path}: ${why}`).join("; "));
      await command({
        type: "content",
        command: {
          type: "addItems",
          items: [{ ...recipe, label: recipe.label ?? undefined }],
          open: true,
        },
      });
    } else if (recipe.type === "Playlist" && session) {
      const answer = await resolvePlaylists(recipe.resolver, recipe.settings, session, signal);
      if (signal.aborted) return;
      if (!answer.ok) throw new Error(reasonOf(answer.error));
      await command({
        type: "content",
        command: { type: "addResolved", item: answer.value.item, label: recipe.label },
      });
    } else throw new Error("This setup cannot be added to the current session.");
  };
  if (editor) {
    const saveSetup = (next: Exclude<ItemRecipe, { type: "Live" }>) =>
      change(
        editor === "duplicate"
          ? { type: "duplicate", recipe: next }
          : { type: "edit", id, recipe: next },
      );
    const label = editor === "duplicate" ? `${name} (copy)` : recipe.label;
    if (recipe.type === "Video")
      return (
        <AddVideoDialog initial={{ ...recipe, label }} saveSetup={saveSetup} onClose={close} />
      );
    if (recipe.type === "Playlist")
      return (
        <AddPlaylistDialog initial={{ ...recipe, label }} saveSetup={saveSetup} onClose={close} />
      );
  }
  return (
    <Dialog
      title="Offline setup"
      okLabel="Add to workspace"
      focusOk
      onOk={() => void run(add)}
      onCancel={close}
      busy={busy || !session}
      error={problem}
    >
      <div className="flex min-h-0 flex-col gap-m">
        <div className="flex flex-wrap items-center gap-s">
          <Button disabled={busy} onClick={() => setEditor("edit")}>
            Edit
          </Button>
          <Button disabled={busy} onClick={() => setEditor("duplicate")}>
            Duplicate
          </Button>
          <Button
            disabled={busy}
            icon={favorite ? "star-filled" : "star"}
            label={favorite ? "Remove from favorites" : "Add to favorites"}
            onClick={() => void run(() => change({ type: "favorite", id, favorite: !favorite }))}
          />
          {!favorite && (
            <Button
              disabled={busy}
              icon="trash-2"
              label="Remove from recent"
              onClick={() => void run(() => change({ type: "remove", id }))}
            />
          )}
        </div>
        <div
          data-scroll="variable"
          tabIndex={0}
          className="flex min-h-0 max-w-prose flex-col gap-m overflow-y-auto select-text wrap-anywhere focus-ring-inset"
        >
          <strong>{name}</strong>
          {recipe.type === "Video" && (
            <>
              <div>{recipe.path}</div>
              {recipe.overlays.map((overlay, index) => (
                <div key={index} className="border-t border-line pt-s">
                  <div className="text-muted">
                    {[overlay.label, overlay.handler].filter(Boolean).join(" · ")}
                  </div>
                  {overlay.path}
                  <Settings values={overlay.options} />
                </div>
              ))}
            </>
          )}
          {recipe.type === "Playlist" && (
            <>
              <div className="text-muted">{recipe.resolver}</div>
              <Settings values={recipe.settings} />
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
