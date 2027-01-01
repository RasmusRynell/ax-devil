import { safeFileName, splitPath } from "../../../shared/file-name.mjs";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { FolderListing, FolderPlace } from "../generated/api";
import { Button } from "./Button";
import { Chip, ChipRow } from "./Chips";
import { Dialog, DialogBody } from "./Dialog";
import { TextField } from "./Fields";
import { Icon } from "./Icon";
import { ownKeys } from "./keys";
import { Refusal } from "./Refusal";
import { useRowWindow } from "./useRowWindow";

/** What a path picker chooses: a folder, an existing file, or a file name to write in a folder. */
export type PickMode = "folder" | "file" | "save";

/** Why a folder could not be listed; `notAFolder` when the path names something that is not a folder. */
export class FolderProblem extends Error {
  constructor(
    reason: string,
    readonly notAFolder: boolean,
  ) {
    super(reason);
  }
}

/** Lists a folder of the backend's machine, or answers where to start when `path` is absent; rejects with a `FolderProblem`. */
export type ListFolder = (path: string | undefined, signal: AbortSignal) => Promise<FolderListing>;

/** Whether anything, hidden or named in another case, is at `path` on the backend's machine; rejects with an `Error`. */
export type CheckExists = (path: string) => Promise<boolean>;

interface Props {
  mode: PickMode;
  list: ListFolder;
  /** Asked before `save` returns a path, which the user then agreed to replace when something is there. */
  exists: CheckExists;
  title: string;
  /** Where it opens: a folder, or a typed file path whose folder the picker opens. */
  start?: string;
  /** `file` lists only files with these extensions (lowercase, with their dots; none lists every file); `save` ends the name in the first. */
  extensions?: readonly string[];
  /** The suggested filename, kept separate from the folder and sanitized before use. */
  name?: string;
  onChoose: (path: string) => void;
  onCancel: () => void;
}

const listKeys = ownKeys(new Set(["ArrowUp", "ArrowDown", "Home", "End", "Enter"]));

/** `name` inside `folder`, with the separator the folder's own path uses. */
function join(folder: string, name: string): string {
  const separator = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
  return folder.endsWith(separator) ? `${folder}${name}` : `${folder}${separator}${name}`;
}

/**
 * Browses the backend machine's folders to choose a path on it, for a window that has no file dialog of its own.
 * The path can also be typed or pasted; a path of a file takes its folder and name.
 */
export function PathPicker({
  mode,
  list,
  exists,
  title,
  start,
  extensions = [],
  name = "",
  onChoose,
  onCancel,
}: Props) {
  const first = start ?? "";
  // Undefined waits for the first place. Null means the user is still editing the path.
  const [folder, setFolder] = useState<{ path: string; file?: string } | null | undefined>(
    first ? { path: first } : undefined,
  );
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [places, setPlaces] = useState<readonly FolderPlace[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState(first);
  const [active, setActive] = useState(0);
  // An edit after navigation takes precedence over the file named in the pasted path.
  const nameEdited = useRef(false);
  const [fileName, setFileName] = useState(() => {
    if (!name) return "";
    const extension = extensions[0] ?? "";
    const hasExtension = extension !== "" && name.toLowerCase().endsWith(extension.toLowerCase());
    const suffix = hasExtension ? name.slice(-extension.length) : extension;
    const safe = safeFileName(hasExtension ? name.slice(0, -extension.length) : name, suffix);
    return hasExtension || !suffix ? safe : safe.slice(0, -suffix.length);
  });
  // The existing file the user was asked about; asking again returns it.
  const [replacing, setReplacing] = useState<string | null>(null);
  // Only the current check may choose a path, even if a later edit returns to the same name.
  const asked = useRef<{ target: string } | null>(null);
  const [asking, setAsking] = useState(false);
  const id = useId();
  const nameField = useRef<HTMLDivElement>(null);

  // The places are asked once, as the picker opens, and stay for every folder; with no folder to open, the first starts it.
  useEffect(() => {
    const request = new AbortController();
    list(undefined, request.signal).then(
      (found) => {
        if (request.signal.aborted) return;
        setPlaces(found.places);
        setFolder((current) => (current === undefined ? found.places[0] : current));
      },
      (failure: unknown) => {
        if (!request.signal.aborted)
          setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
    return () => request.abort();
  }, [list]);

  useEffect(() => {
    if (!folder) return;
    const request = new AbortController();
    list(folder.path, request.signal).then(
      (found) => {
        if (request.signal.aborted || found.path === undefined) return;
        setListing(found);
        setText(found.path);
        setError(null);
      },
      (failure: unknown) => {
        if (request.signal.aborted) return;
        // A path that is a file, not a folder, or in save mode one not there yet: choose it by
        // opening its folder with its name ready.
        const { folder: dir, name: file } = splitPath(folder.path);
        const notAFolder = failure instanceof FolderProblem && failure.notAFolder;
        if ((notAFolder ? mode !== "folder" : mode === "save") && dir && file) {
          setFolder({ path: dir, file });
          return;
        }
        // No listing is left to act on while the error shows.
        setListing(null);
        setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
    return () => request.abort();
  }, [folder, mode, list]);

  const wanting = (entry: { name: string }) =>
    extensions.length === 0 || extensions.some((one) => entry.name.toLowerCase().endsWith(one));
  const here = listing !== null && listing.path === text;
  const shown = (here ? listing.entries : []).filter(
    (entry) => entry.folder || (mode !== "folder" && wanting(entry)),
  );
  const rows = useRowWindow(shown.length, '[role="option"]');
  const extension = extensions[0] ?? "";
  const named = (file: string) =>
    extension && !file.toLowerCase().endsWith(extension) ? `${file}${extension}` : file;

  const forget = () => {
    asked.current = null;
    setAsking(false);
    setReplacing(null);
  };
  const changeName = (value: string) => {
    if (value === fileName) return;
    forget();
    nameEdited.current = true;
    setFileName(value);
  };
  const navigate = (path: string) => {
    forget();
    nameEdited.current = false;
    setListing(null);
    setFolder({ path });
  };

  // A new listing starts on the requested file, else on its first row.
  useEffect(() => {
    if (!listing) return;
    const file = nameEdited.current ? fileName : folder?.file;
    const at = file ? shown.findIndex((entry) => entry.name === file) : 0;
    if (mode === "save" && file && !nameEdited.current) setFileName(file);
    setActive(at);
    if (at >= 0) rows.reveal(at);
    // `shown` follows the listing; only a new listing resets the row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing]);
  // The dialog focuses its first control once the page has it; the list, or the name to write, takes over.
  useEffect(() => {
    queueMicrotask(() =>
      (mode === "save" ? nameField.current?.querySelector("input") : rows.ref.current)?.focus(),
    );
    // Once, as the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (file: string) => listing?.path && onChoose(join(listing.path, file));
  const open = (index: number) => {
    const entry = shown[index];
    if (!entry || !listing?.path) return;
    if (entry.folder) navigate(join(listing.path, entry.name));
    else if (mode === "save") {
      changeName(entry.name);
      void write(named(entry.name));
    } else choose(entry.name);
  };
  // Writing over a file asks first, in the Save button, which then reads Replace; the server says whether it is there.
  const write = async (file: string) => {
    if (!listing?.path) return;
    const target = join(listing.path, file);
    if (asked.current?.target === target) return;
    if (replacing === file) return onChoose(target);
    const check = { target };
    asked.current = check;
    setAsking(true);
    setError(null);
    let there: boolean;
    try {
      there = await exists(target);
    } catch (failure) {
      if (asked.current !== check) return;
      forget();
      return setError(failure instanceof Error ? failure.message : String(failure));
    }
    if (asked.current !== check) return;
    forget();
    if (there) setReplacing(file);
    else onChoose(target);
  };
  const move = (to: number) => {
    const next = Math.min(Math.max(to, 0), shown.length - 1);
    setActive(next);
    rows.reveal(next);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    listKeys(event);
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "ArrowDown") move(active + 1);
    else if (event.key === "ArrowUp") move(active - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(shown.length - 1);
    else if (event.key === "Enter") open(active);
    else return;
    event.preventDefault();
  };

  const current = shown[active];
  const ready =
    here &&
    (mode === "folder" || (mode === "file" ? current && !current.folder : fileName.trim() !== ""));
  const ok = () => {
    if (!listing?.path) return;
    if (mode === "folder") onChoose(listing.path);
    else if (mode === "save") void write(named(fileName.trim()));
    else open(active);
  };

  return (
    <Dialog
      title={title}
      okLabel={
        mode === "folder" || mode === "file"
          ? "Choose"
          : replacing === named(fileName.trim())
            ? "Replace"
            : "Save"
      }
      onOk={ok}
      onCancel={() => {
        forget();
        onCancel();
      }}
      busy={!ready || asking}
    >
      <DialogBody>
        <div className="flex items-center gap-s">
          <Button
            icon="chevron-up"
            label="Up"
            disabled={!here || !listing.parent}
            onClick={() => listing?.parent && navigate(listing.parent)}
          />
          <div className="min-w-0 flex-1">
            <TextField
              fill
              label={<span className="sr-only">Path</span>}
              value={text}
              onChange={(value) => {
                forget();
                setFolder(null);
                setText(value);
              }}
              onEnter={() => navigate(text.trim())}
            />
          </div>
        </div>
        <ChipRow label="Places">
          {places.map((place) => (
            <Chip key={place.path} onClick={() => navigate(place.path)} title={place.path}>
              {place.name}
            </Chip>
          ))}
        </ChipRow>
        {error && <Refusal reason={error} />}
        <div
          ref={rows.ref}
          role="listbox"
          aria-label="Entries"
          aria-activedescendant={shown[active] ? `${id}-${active}` : undefined}
          tabIndex={0}
          onKeyDown={onKeyDown}
          className="h-[calc(var(--spacing-row)*10)] min-h-list-least overflow-y-auto rounded-control border border-line-strong focus:border-accent focus:outline-none"
        >
          <div style={{ height: `calc(var(--spacing-row) * ${rows.start})` }} />
          {shown.slice(rows.start, rows.end).map((entry, offset) => {
            const index = rows.start + offset;
            return (
              <div
                key={entry.name}
                id={`${id}-${index}`}
                role="option"
                aria-selected={index === active}
                onClick={() => {
                  setActive(index);
                  if (mode === "save" && !entry.folder) changeName(entry.name);
                }}
                onDoubleClick={() => open(index)}
                className="flex h-row cursor-pointer items-center gap-s border-l-edge border-transparent px-s hover:bg-hover aria-selected:border-accent aria-selected:bg-hover"
              >
                <Icon name={entry.folder ? "folder" : "file-text"} className="text-muted" />
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              </div>
            );
          })}
          <div style={{ height: `calc(var(--spacing-row) * ${shown.length - rows.end})` }} />
        </div>
        {mode === "save" && (
          <div ref={nameField}>
            <TextField label="Name" value={fileName} onChange={changeName} />
          </div>
        )}
      </DialogBody>
    </Dialog>
  );
}
