import { useState, type FormEvent, type ReactNode } from "react";
import { useAccess } from "../client/access";
import { chooseFolder, usePickPath } from "../client/pickPath";
import { ask } from "../client/ask";
import { writeClipboard } from "../client/clipboard";
import { reasonOf } from "../client/errors";
import type {
  ContributionRow,
  ErrorWire,
  Field,
  InstallRequest,
  PluginInfo,
  RemoveRequest,
  SettingsRequest,
  UpdateRequest,
} from "../generated/api";
import { BrowseButton, Button } from "../kit/Button";
import { ContextMenu } from "../kit/ContextMenu";
import { useDelayedLoading } from "../kit/delayedLoading";
import { IconButton } from "../kit/IconButton";
import type { IconName } from "../kit/icons";
import { useKept } from "../kit/keptState";
import { FIELD } from "../kit/look";
import type { MenuCommand, MenuEntry } from "../kit/Menu";
import { SectionCaption, type CaptionMark } from "../kit/SectionCaption";
import { Refusal } from "../kit/Refusal";
import { withKey } from "../kit/sets";
import {
  FieldControl,
  misread,
  needsValue,
  plainForm,
  settingsOf,
  textOf,
} from "../resolvers/fields";
import type { Settings } from "../resolvers/scan";
import { usePluginListing } from "./listing";
import { usePluginRegistry } from "./registry";

/** What the contributions of each kind are called in a plugin's row; a new kind is a new entry. */
const KINDS: Record<string, string> = {
  frontend: "Frontend",
  decoder: "Decoders",
  derived_lane: "Derived lanes",
  playlist_resolver: "Playlists",
  task: "Tasks",
  command: "Commands",
};

/** What the buttons of an installed plugin are called, by the route they call. */
const ACTIONS = { update: "Update", remove: "Remove" } as const;
const ACTION_ICONS: Record<keyof typeof ACTIONS, IconName> = {
  update: "refresh-cw",
  remove: "trash-2",
};

type Section = "Failed" | "Installed" | "Built-in";

const NO_FOLDED: ReadonlySet<Section> = new Set();

const SECTIONS: readonly { heading: Section; mark: CaptionMark }[] = [
  { heading: "Failed", mark: "danger" },
  { heading: "Installed", mark: "muted" },
  { heading: "Built-in", mark: "muted" },
];

const sectionOf = ({ source, status }: PluginInfo): Section =>
  source.kind === "built_in" ? "Built-in" : status.state === "failed" ? "Failed" : "Installed";

/** What tells a plugin from the others in the list: an installed one by its manifest, a built-in by its id. */
const keyOf = ({ source, status }: PluginInfo) =>
  source.kind === "installed" ? source.manifest : status.state === "loaded" ? status.id : "";

/** The last part of a path, which names an installed plugin that did not load. */
const lastPart = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** What the user reads as the plugin's name. */
const nameOf = ({ source, status }: PluginInfo) =>
  status.state === "loaded"
    ? status.name
    : lastPart(source.kind === "installed" ? source.folder : "");

/** One line about a plugin; every label takes the same column so the values share an edge. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-m text-small">
      <span className="w-title-least shrink-0 grow basis-0 text-muted">{label}</span>
      <span className="min-w-0 grow-3 basis-0">{children}</span>
    </div>
  );
}

/** A plugin's contributions by kind, then the file extensions its decoders read, then the ones it lists that are not used. */
function Contributions({ rows }: { rows: readonly ContributionRow[] }) {
  const used = rows.filter((row) => row.skipped === undefined);
  const extensions = [
    ...new Set(
      used.filter((row) => row.kind === "decoder").flatMap((row) => row.detail.split(" ")),
    ),
  ].filter(Boolean);
  return (
    <>
      {Object.entries(KINDS).map(([kind, heading]) => {
        const ofKind = used.filter((row) => row.kind === kind);
        return (
          ofKind.length > 0 && (
            <Fact key={kind} label={heading}>
              {ofKind
                .filter((row) => row.name !== heading)
                .map((row, index) => (
                  <span key={row.id} title={row.id}>
                    {index > 0 && ", "}
                    {row.name}
                  </span>
                ))}
            </Fact>
          )
        );
      })}
      {extensions.length > 0 && <Fact label="Files">{extensions.join(", ")}</Fact>}
      {rows
        .filter((row) => row.skipped !== undefined)
        .map((row, index) => (
          <span key={index} className="text-muted [overflow-wrap:anywhere]">
            {`${row.kind} ${row.id || "-"}: ${row.skipped}`}
          </span>
        ))}
    </>
  );
}

/** The form of a plugin's own settings, with Save while it differs from what the plugin runs with. */
function SettingsForm({
  name,
  fields,
  values,
  busy,
  onSave,
}: {
  name: string;
  fields: readonly Field[];
  values: Settings;
  busy: boolean;
  onSave: (values: Settings) => void;
}) {
  const initial = textOf(fields, values);
  const [draft, setDraft] = useState(initial);
  const form = plainForm(draft, setDraft);
  const sent = settingsOf(fields, draft);
  // The listing includes defaults. Send only edits so untouched settings follow new defaults.
  const edits: Settings = {};
  for (const { key, default: fallback } of fields) {
    if (draft[key] === initial[key]) continue;
    const next = sent[key] ?? fallback;
    if (next !== (values[key] ?? fallback)) edits[key] = next === fallback ? null : next;
  }
  const incomplete = fields.some(
    (field) => misread(field, draft) || (needsValue(field) && sent[field.key] === undefined),
  );
  return (
    <form
      aria-label={`${name} settings`}
      className="flex flex-col gap-s"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(edits);
      }}
    >
      {fields.map((field) => (
        <FieldControl key={field.key} field={field} form={form} />
      ))}
      <Button
        type="submit"
        primary={false}
        size="small"
        className="self-end"
        disabled={busy || Object.keys(edits).length === 0 || incomplete}
        aria-label={`Save ${name} settings`}
      >
        Save
      </Button>
    </form>
  );
}

function Row({
  plugin,
  frontendError,
  busy,
  onChange,
  onSave,
}: {
  plugin: PluginInfo;
  frontendError?: string;
  busy: boolean;
  onChange?: (action: "update" | "remove", manifest: string) => void;
  onSave: (manifest: string, values: Settings) => void;
}) {
  const { source, status } = plugin;
  const installed = source.kind === "installed" ? source : null;
  const name = nameOf(plugin);
  const menu: MenuEntry[] = installed
    ? [
        { kind: "action", id: "copy-manifest", label: "Copy manifest path" },
        ...(onChange
          ? [
              { kind: "separator" as const },
              { kind: "action" as const, id: "update", label: "Update", disabled: busy },
              { kind: "action" as const, id: "remove", label: "Remove", disabled: busy },
            ]
          : []),
      ]
    : [];
  const item = (
    <li data-cursor-id={`plugin:${keyOf(plugin)}`} className="flex flex-col gap-xs px-m pt-xs pb-m">
      <div className="flex min-h-row items-center gap-s">
        <span title={installed?.manifest} className="min-w-0 flex-1 truncate font-medium">
          {name}
        </span>
        {status.state === "loaded" && (
          <span className="shrink-0 text-small text-muted">{status.version}</span>
        )}
        {installed && onChange && (
          <span className="flex shrink-0 items-center">
            {(["update", "remove"] as const).map((action) => (
              <IconButton
                key={action}
                icon={ACTION_ICONS[action]}
                label={`${ACTIONS[action]} ${name}`}
                disabled={busy}
                data-cursor-id={`plugin:${action}:${installed.manifest}`}
                onClick={() => onChange(action, installed.manifest)}
              />
            ))}
          </span>
        )}
      </div>
      {status.state === "loaded" ? (
        <>
          <Contributions rows={status.rows} />
          {frontendError && <Refusal reason={`Frontend failed: ${frontendError}`} />}
        </>
      ) : (
        <Refusal reason={status.reason} />
      )}
      {installed && status.state === "loaded" && status.settings.length > 0 && (
        <SettingsForm
          // Shows what the plugin runs with whenever that changes, such as after a save or in another window.
          key={JSON.stringify([status.id, status.values])}
          name={name}
          fields={status.settings}
          values={status.values}
          busy={busy}
          onSave={(values) => onSave(installed.manifest, values)}
        />
      )}
    </li>
  );
  if (!installed) return item;
  return (
    <ContextMenu
      entries={menu}
      onSelect={({ id }: MenuCommand) => {
        if (id === "copy-manifest") void writeClipboard(installed.manifest);
        else if ((id === "update" || id === "remove") && onChange) onChange(id, installed.manifest);
      }}
    >
      {item}
    </ContextMenu>
  );
}

/** Manage plugins lists failed, installed and bundled plugins and offers install, update and removal. */
export function PluginsView() {
  // `apply` shows a change's answer instead of any read still pending.
  const { value: info, error, apply, reload } = usePluginListing();
  const { errors: frontendErrors } = usePluginRegistry();
  const failure = error ? reasonOf(error as ErrorWire) : null;
  const { owner } = useAccess();
  const mayChange = owner;
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  // Why the last install or remove failed; a list reload never clears it.
  const [refused, setRefused] = useState<string | null>(null);
  const [folded, setFolded] = useKept("plugins:folded", NO_FOLDED);
  const pick = usePickPath();

  const change = async (
    route: `POST /api/plugins/${"install" | "remove" | "update" | "settings"}`,
    request: InstallRequest | RemoveRequest | UpdateRequest | SettingsRequest,
  ) => {
    setBusy(true);
    setRefused(null);
    try {
      const answer = await ask(route, { request });
      if (answer.ok) {
        apply(answer.value);
        return true;
      }
      setRefused(reasonOf(answer.error));
      // What it refused may be stale, such as a plugin another window already removed.
      reload();
    } catch (error) {
      setRefused(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
    return false;
  };
  const install = (event: FormEvent) => {
    event.preventDefault();
    void change("POST /api/plugins/install", { path: path.trim() }).then((installed) => {
      if (installed) setPath("");
    });
  };
  const showLoading = useDelayedLoading(Boolean(owner && info === undefined && !failure));

  return (
    <>
      {mayChange && (
        <form onSubmit={install} className="flex items-center gap-s px-m">
          <input
            aria-label="Folder"
            placeholder="Plugin folder"
            value={path}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setPath(event.target.value);
              setRefused(null);
            }}
            className={`${FIELD} min-w-0 flex-1 text-small`}
          />
          {pick && (
            <BrowseButton
              what="folder"
              onBrowse={() =>
                void pick(chooseFolder()).then((folder) => {
                  if (folder !== null) setPath(folder);
                })
              }
            />
          )}
          <Button
            type="submit"
            primary={false}
            size="small"
            data-cursor-id="plugins:install"
            disabled={busy || path.trim() === ""}
          >
            Install
          </Button>
        </form>
      )}
      {refused && <Refusal reason={refused} />}
      {failure && <Refusal reason={failure} />}
      {info?.problem && <Refusal reason={info.problem} />}
      {showLoading && (
        <p role="status" className="m-0 px-m text-muted">
          Loading…
        </p>
      )}
      {SECTIONS.map(({ heading, mark }) => {
        const plugins = (info?.plugins ?? [])
          .filter((plugin) => sectionOf(plugin) === heading)
          .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
        const open = !folded.has(heading);
        return (
          plugins.length > 0 && (
            <section key={heading} aria-label={heading} className="flex flex-col gap-xs">
              <SectionCaption
                heading={heading}
                count={plugins.length}
                mark={mark}
                fold={{
                  open,
                  onToggle: () => setFolded((now) => withKey(now, heading, !now.has(heading))),
                }}
              />
              {open && (
                <ul className="m-0 flex list-none flex-col p-0">
                  {plugins.map((plugin) => (
                    <Row
                      key={keyOf(plugin)}
                      plugin={plugin}
                      frontendError={
                        plugin.status.state === "loaded"
                          ? frontendErrors.get(plugin.status.id)
                          : undefined
                      }
                      busy={busy}
                      onSave={(plugin, values) =>
                        void change("POST /api/plugins/settings", { plugin, values, merge: true })
                      }
                      onChange={
                        mayChange
                          ? (action, manifest) =>
                              void change(`POST /api/plugins/${action}`, { target: manifest })
                          : undefined
                      }
                    />
                  ))}
                </ul>
              )}
            </section>
          )
        );
      })}
    </>
  );
}
