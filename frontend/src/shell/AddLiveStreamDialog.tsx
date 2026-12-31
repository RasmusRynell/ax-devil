import { useEffect, useMemo, useRef, useState } from "react";
import { CommandFailed, reasonOf } from "../client/errors";
import type { HandlersInfo, ItemRecipe, LiveConnection, NewLiveWire } from "../generated/api";
import { useAccess } from "../client/access";
import { Button } from "../kit/Button";
import { CameraInspector } from "./CameraInspector";
import { Dialog, DialogBody } from "../kit/Dialog";
import { Form } from "../kit/Form";
import { seedOf, type AddSeed } from "../live/cameras";
import { askResolutions, askSources, DEBOUNCE_MS, sizesOf, useDiscovery } from "../live/discovery";
import { useExpansions } from "../live/expansions";
import { fetchHandlers } from "../resolvers/handlers";
import { useCommand, useDoc, useSessionId } from "../session/session";
import { useSettings } from "../client/settings";
import {
  ConnectionRows,
  OverlayGroup,
  type Listed,
  type Listing,
  type PanelProps,
} from "./LiveFields";
import {
  chosen,
  configuredOverlay,
  connectionOf,
  favoriteProblems,
  formFrom,
  formValues,
  headOf,
  hiddenSecrets,
  missingFields,
  savedChoices,
  isField,
  newLive,
  type FieldKey,
  type LiveForm,
  type OverlayMode,
} from "./liveForm";
import { textOf } from "./SettingField";

/** A refusal of the last Add, about the form as it stood. */
interface Refused {
  reason: string;
  /** Whether the backend judged the form, so the same form is refused again; false for a failure to reach it. */
  judged: boolean;
  stamp: string;
  /** The form field the backend named, when it did. */
  location?: string;
}

/**
 * What the camera lists for `kind` under `connection`: asked for while `kind` is the active mode, and kept while the
 * connection stands even after switching to another mode. `kept` is a choice saved with an edited stream, which the
 * list offers whether the camera lists it or not.
 */
function useListing(
  kind: Listed,
  connection: LiveConnection,
  key: string,
  active: boolean,
  askedFor: string | null,
  hostKnown: boolean,
  kept: string,
): Listing {
  const fresh = active || askedFor === key;
  const asked = useDiscovery(
    fresh && hostKnown ? (signal) => askSources(connection, kind, signal) : null,
    key,
    DEBOUNCE_MS,
    0,
  );
  const { state } = asked;
  const listed = state.phase === "ready" ? state.value.choices : [];
  const choices = kept && !listed.includes(kept) ? [kept, ...listed] : listed;
  return {
    asked,
    fresh,
    choices,
    recommendations: state.phase === "ready" ? state.value.recommendations : [],
  };
}

/**
 * Adds a live stream: one form of connection fields, an Overlay group with the page of the chosen mode, and Add, which
 * waits for the host, decoder, data source and topic to be chosen without saying so before anything is wrong.
 * Blank fields take the configured defaults, so the form shows them as placeholders; the camera is asked for its stream
 * sizes, analytics sources and topics but never connected for the stream itself: the viewer does that. The backend's
 * intake judges every value, and its refusal is shown at the field it names, else over the buttons. With `editing`, the id of a stream, `initial`
 * is its recipe and Save replaces that stream, which keeps its id and place; the form takes no defaults, a blank
 * password is the saved one, and a saved data source or topic stays chosen until the connection changes.
 */
export function AddLiveStreamDialog({
  seed = {},
  initial,
  editing,
  saveFavorite,
  title = editing ? "Edit Live Stream" : "Add Live Stream",
  okLabel = editing ? "Save" : "Add",
  onClose,
}: {
  /** What the form starts from, read once when the dialog opens. */
  seed?: AddSeed;
  /** A stream's recipe to start from instead of `seed`. */
  initial?: Partial<NewLiveWire>;
  editing?: string;
  saveFavorite?: (recipe: Extract<ItemRecipe, { type: "Live" }>) => Promise<void>;
  title?: string;
  okLabel?: string;
  onClose: () => void;
}) {
  const command = useCommand();
  const settings = useSettings();
  const values = useMemo(() => formValues(settings), [settings]);
  const items = useDoc()?.workspace.items ?? [];
  const session = useSessionId();
  const [start] = useState(() => initial ?? seedOf(seed, items));
  const like = editing ?? seed.like;
  const [form, setForm] = useState<LiveForm>(() => formFrom(values, start));
  const [handlers, setHandlers] = useState<HandlersInfo | null>(null);
  // Why listing the decoders failed, and how many times the user asked again.
  const [handlersFailure, setHandlersFailure] = useState<string | null>(null);
  const [handlersAsked, setHandlersAsked] = useState(0);
  const [adding, setAdding] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  // Add was pressed with something missing: the empty required fields say so.
  const [attempted, setAttempted] = useState(false);
  // The connection each mode was last asked about before switching away, so returning to it under the same connection
  // keeps its list without asking again. A changed connection forgets the inactive mode and re-asks the active one.
  const [asked, setAsked] = useState<Record<Listed, string | null>>({ mqtt: null, datahub: null });
  // Mode and decoder choices are independent: changing the mode still retains the initial shared decoder.
  const edited = useRef({ mode: false, handler: false });

  const hostDefault = textOf(values["camera.host"]);
  const hostKnown = !!(form.host.trim() || hostDefault.trim()) && (!like || !!session);
  const discover = hostKnown && !saveFavorite;
  // Questions are asked as the stream will be added: `like` lets the backend use that stream's saved login.
  const connection: LiveConnection = {
    ...connectionOf(form, false, !!editing),
    like: like && session ? { session, item: like } : undefined,
  };
  const connectionKey = JSON.stringify(connection);
  // The camera lists every head's sizes in one answer, kept for the connection while the head is chosen from it.
  const resolutions = useDiscovery(
    discover ? (signal) => askResolutions(connection, signal) : null,
    connectionKey,
    DEBOUNCE_MS,
  );
  // The connection the form opened with: the choices saved with an edited stream hold only while it stands.
  const [opened] = useState(connectionKey);
  const saved = connectionKey === opened ? savedChoices(start) : undefined;
  const current = useRef(connectionKey);
  useEffect(() => {
    if (current.current === connectionKey) return;
    current.current = connectionKey;
    setAsked({ mqtt: null, datahub: null });
  }, [connectionKey]);
  const mode = form.overlay;
  const lists = {
    mqtt: useListing(
      "mqtt",
      connection,
      connectionKey,
      mode === "mqtt",
      asked.mqtt,
      discover,
      saved?.mqtt ?? "",
    ),
    datahub: useListing(
      "datahub",
      connection,
      connectionKey,
      mode === "datahub",
      asked.datahub,
      discover,
      saved?.datahub ?? "",
    ),
  };
  const sizes =
    resolutions.state.phase === "ready"
      ? sizesOf(resolutions.state.value, headOf(form, textOf(values["camera.head"])))
      : [];

  // Once the decoders are known, the form starts on the overlay the settings choose when its decoder can read a stream.
  const decoded = useRef(false);
  useEffect(() => {
    const request = new AbortController();
    setHandlersFailure(null);
    fetchHandlers(request.signal).then(
      (answer) =>
        answer.ok ? setHandlers(answer.value) : setHandlersFailure(reasonOf(answer.error)),
      () => undefined, // aborted: the dialog closed
    );
    return () => request.abort();
  }, [handlersAsked]);
  useEffect(() => {
    if (!handlers || decoded.current) return;
    decoded.current = true;
    const configured = start.overlay ? undefined : configuredOverlay(values, handlers.decoders);
    if (!configured) return;
    setForm((now) => ({
      ...now,
      overlay: edited.current.mode ? now.overlay : configured.overlay,
      handler: edited.current.handler ? now.handler : configured.handler,
    }));
  }, [handlers, values, start]);

  const active = mode === "mqtt" || mode === "datahub" ? lists[mode] : undefined;
  const recommendations = active?.recommendations;
  const activeChoices = active?.choices;
  // When the camera lists topics or sources for a new stream, pick a decodable one if none is selected and align the
  // decoder to it unless the user manually chose a handler.
  useEffect(() => {
    if (editing || saveFavorite || !handlers || (mode !== "mqtt" && mode !== "datahub")) return;
    if (!activeChoices || !recommendations?.length) return;
    const field = mode === "mqtt" ? "source_key" : "topic";
    setForm((now) => {
      const currentChoice = chosen(now[field], activeChoices);
      const nextChoice = currentChoice || recommendations[0][0];
      const preferred = edited.current.handler
        ? undefined
        : recommendations.find(([choice]) => choice === nextChoice)?.[1][0];
      const nextHandler = preferred ?? now.handler;
      if (nextChoice === now[field] && nextHandler === now.handler) return now;
      return { ...now, [field]: nextChoice, handler: nextHandler };
    });
  }, [activeChoices, recommendations, editing, handlers, mode, saveFavorite]);

  const onMode = (next: OverlayMode) => {
    edited.current.mode = true;
    const prev = form.overlay;
    setForm((now) => ({ ...now, overlay: next }));
    if (prev === "mqtt" || prev === "datahub") {
      setAsked((now) => ({ ...now, [prev]: connectionKey }));
    }
    if (next !== "mqtt" && next !== "datahub") return;
    const { asked: list, fresh } = lists[next];
    if (fresh && (list.state.phase === "failed" || list.state.phase === "invalid")) list.reload();
  };
  const onRefresh = (kind: Listed) => {
    lists[kind].asked.reload();
  };

  // What is added: the chosen mode's data source or topic is one the camera lists; the other mode's is kept as it was.
  const sent: LiveForm = saveFavorite
    ? form
    : {
        ...form,
        ...(mode === "mqtt" && { source_key: chosen(form.source_key, lists.mqtt.choices) }),
        ...(mode === "datahub" && { topic: chosen(form.topic, lists.datahub.choices) }),
      };
  const stamp = JSON.stringify(sent);
  const refusal = refused?.stamp === stamp ? refused : null;
  const listed = mode === "mqtt" || mode === "datahub" ? lists[mode].asked.state : undefined;
  const invalid = [resolutions.state, listed].flatMap((state) =>
    state?.phase === "invalid" ? [state.error] : [],
  );
  // The backend expands `$NAME` references: one that names nothing set is refused outside any field, so no host yet.
  const hostUsable = hostKnown && invalid.every((error) => isField(error.location));

  // What is refused, at the field it names or else over the buttons: the camera's judgments of what was typed, and the
  // backend's refusal of the last Add. A host reference that names nothing is refused outside any field; when the
  // form's host is blank, that is the configured default naming nothing, which the blank Host already says.
  const judged = invalid.filter((error) => isField(error.location) || form.host.trim());
  const unsafeLogin = saveFavorite ? favoriteProblems(form) : [];
  const problems = [
    ...unsafeLogin,
    ...judged.map((error) => ({ location: error.location, reason: reasonOf(error) })),
    ...(refusal ? [{ location: refusal.location, reason: refusal.reason }] : []),
  ];
  const errors: PanelProps["errors"] = {};
  for (const { location, reason } of problems) {
    if (isField(location)) errors[location as FieldKey] ??= reason;
  }
  const general = problems.find((problem) => !isField(problem.location))?.reason;
  // What the form still needs, which Add names once pressed. A refused form waits for a change instead.
  const missing = missingFields(sent, !form.host.trim() && !hostUsable);
  if (saveFavorite && !form.label.trim()) missing.unshift("label");
  for (const field of attempted ? missing : []) errors[field] ??= "Required";
  const blocked = judged.length > 0 || !!refusal?.judged || unsafeLogin.length > 0;

  const expansions = useExpansions(form.host, form.broker_host, useAccess().owner && !saveFavorite);
  const props: PanelProps = {
    form,
    favorite: !!saveFavorite,
    set: <K extends FieldKey>(field: K, value: LiveForm[K]) => {
      if (field === "handler") {
        edited.current.handler = true;
        setForm((now) => ({ ...now, [field]: value }));
        return;
      }
      if (field === "topic" || field === "source_key") {
        const preferred = recommendations?.find(([choice]) => choice === value)?.[1][0];
        if (preferred) {
          edited.current.handler = false;
          setForm((now) => ({ ...now, [field]: value, handler: preferred }));
          return;
        }
      }
      setForm((now) => ({ ...now, [field]: value }));
    },
    settings: values,
    expansions,
    hidden: editing ? hiddenSecrets(start) : null,
    errors,
    required: [
      ...(saveFavorite ? ["label" as const] : []),
      ...(!hostDefault.trim() || missing.includes("host") ? ["host" as const] : []),
      ...(mode === "none" ? [] : ["handler" as const]),
      ...(mode === "mqtt" ? ["source_key" as const] : []),
      ...(mode === "datahub" ? ["topic" as const] : []),
    ],
  };

  const add = async () => {
    setAdding(true);
    setRefused(null);
    try {
      if (saveFavorite) await saveFavorite({ type: "Live", ...newLive(sent) });
      else
        await command({
          type: "content",
          command: editing
            ? { type: "editItem", item: editing, new: { type: "Live", ...newLive(sent, true) } }
            : {
                type: "addItems",
                items: [{ type: "Live", ...newLive(sent), like }],
                open: true,
              },
        });
      onClose();
    } catch (error) {
      setRefused({
        reason: error instanceof Error ? error.message : String(error),
        judged: error instanceof CommandFailed,
        location: error instanceof CommandFailed ? error.error.location : undefined,
        stamp,
      });
      setAdding(false);
    }
  };

  if (inspecting && hostKnown) {
    return (
      <CameraInspector
        name={connection.host ?? ""}
        connection={connection}
        onClose={() => setInspecting(false)}
      />
    );
  }
  return (
    <Dialog
      title={saveFavorite ? "Live Stream Favorite" : title}
      footerStart={
        !saveFavorite && (
          <Button disabled={!hostUsable || adding} onClick={() => setInspecting(true)}>
            Inspect
          </Button>
        )
      }
      okLabel={saveFavorite ? "Save favorite" : okLabel}
      onOk={() => void add()}
      onCancel={onClose}
      busy={adding || blocked}
      incomplete={missing.length > 0}
      onIncomplete={() => setAttempted(true)}
      incompleteHint={
        missing.includes("host")
          ? "Enter a host to continue"
          : missing.includes("source_key")
            ? "Select a data source"
            : missing.includes("topic")
              ? "Select a topic channel"
              : missing.includes("handler")
                ? "Select a data handler"
                : undefined
      }
      error={general}
    >
      <fieldset disabled={adding} className="contents">
        <DialogBody>
          <div className="@container w-live-form max-w-full min-w-0">
            <div className="grid grid-cols-1 gap-l @live-pair:grid-cols-[9fr_11fr] @live-pair:gap-xl">
              <Form>
                <ConnectionRows
                  {...props}
                  resolutions={resolutions}
                  sizes={sizes}
                  hostUsable={hostUsable}
                />
              </Form>
              <Form>
                <OverlayGroup
                  {...props}
                  handlers={handlers}
                  handlersFailure={handlersFailure}
                  onRetryHandlers={() => setHandlersAsked((asked) => asked + 1)}
                  lists={lists}
                  hostUsable={hostUsable}
                  onMode={onMode}
                  onRefresh={onRefresh}
                />
              </Form>
            </div>
          </div>
        </DialogBody>
      </fieldset>
    </Dialog>
  );
}
