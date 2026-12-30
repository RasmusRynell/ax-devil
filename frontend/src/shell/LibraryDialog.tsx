import { DialogFrame } from "../kit/Dialog";
import { PluginsView } from "../plugins/PluginsView";
import { FavoritesView } from "./FavoritesView";

/** A window-local library. Its editors and plugin settings own their own forms. */
export function LibraryDialog({
  library,
  onClose,
}: {
  library: "plugins" | "favorites";
  onClose: () => void;
}) {
  return (
    <DialogFrame
      asForm={false}
      title={library === "plugins" ? "Manage plugins" : "Favorites"}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onDismiss={onClose}
      footer={null}
    >
      <div className="flex h-library min-h-0 w-welcome max-w-full flex-col gap-m overflow-y-auto">
        {library === "favorites" ? <FavoritesView onLaunch={onClose} /> : <PluginsView />}
      </div>
    </DialogFrame>
  );
}
