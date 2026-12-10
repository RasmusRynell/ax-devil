import { Button } from "../kit/Button";
import { IconButton } from "../kit/IconButton";
import { PluginMountHost } from "../plugins/mounts";
import type { RegisteredMainMount } from "../plugins/registry";

interface Props {
  view: RegisteredMainMount;
  hasViewers: boolean;
  split: boolean;
  canClose?: boolean;
  onToggleSplit: () => void;
  onClose: () => void;
}

/** A `main`-placed plugin mount shown in the main area, full-width or side-by-side with open viewers. */
export function MainPluginPane({
  view,
  hasViewers,
  split,
  canClose = true,
  onToggleSplit,
  onClose,
}: Props) {
  return (
    <section
      aria-label={view.title}
      className={`flex min-h-0 min-w-0 flex-1 flex-col bg-panel ${hasViewers && split ? "border-l border-line" : ""}`}
    >
      <header className="flex h-bar shrink-0 items-center justify-between gap-s border-b border-line px-s">
        <h2 className="m-0 truncate text-label font-medium text-muted">{view.title}</h2>
        <div className="flex items-center gap-xs">
          {hasViewers && (
            <Button size="small" onClick={onToggleSplit}>
              {split ? "Full" : "Split"}
            </Button>
          )}
          {canClose && <IconButton icon="x" label={`Close ${view.title}`} onClick={onClose} />}
        </div>
      </header>
      <div className="min-h-0 flex-1">
        <PluginMountHost key={view.fullId} name={view.fullId} render={view.render} />
      </div>
    </section>
  );
}
