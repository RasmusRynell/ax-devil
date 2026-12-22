import type {
  DecoderInfo,
  HandlersInfo,
  KeptDataHubWire,
  KeptMqttWire,
  LiveConnection,
  LiveProtocol,
  LiveRtspRoute,
  SettingsState,
  NewLiveOverlayWire,
  NewLiveWire,
} from "../generated/api";
import { SETTINGS, type SettingKey } from "../generated/settings";
import { isReference } from "../client/secret";
import { textOf } from "./SettingField";

/** The overlay modes, in the order the `camera.overlay` setting lists them. */
export type OverlayMode = "none" | "rtsp" | "mqtt" | "datahub";

/**
 * What the user typed, one text per field and named like the backend names the field in a refusal. A blank text takes
 * the configured default; modes keep their fields while another is chosen.
 */
export interface LiveForm {
  label: string;
  host: string;
  username: string;
  password: string;
  /** Blank is the configured protocol. */
  protocol: "" | LiveProtocol;
  port: string;
  head: string;
  rtsp_port: string;
  /** Blank is the configured route. */
  rtsp_route: "" | LiveRtspRoute;
  resolution: string;
  url: string;
  overlay: OverlayMode;
  /** The decoder every mode but `none` needs; blank is none chosen. */
  handler: string;
  broker_host: string;
  broker_user: string;
  broker_pass: string;
  broker_port: string;
  source_key: string;
  topic: string;
  channel: string;
  extra_overlays: readonly NewLiveOverlayWire[];
}

export type FieldKey = keyof LiveForm;

const FIELDS: Record<FieldKey, true> = {
  label: true,
  host: true,
  username: true,
  password: true,
  protocol: true,
  port: true,
  head: true,
  rtsp_port: true,
  rtsp_route: true,
  resolution: true,
  url: true,
  overlay: true,
  handler: true,
  broker_host: true,
  broker_user: true,
  broker_pass: true,
  broker_port: true,
  source_key: true,
  topic: true,
  channel: true,
  extra_overlays: true,
};

/** Whether the backend's `location` of a refusal names a field of this form. */
export const isField = (location: string | undefined): boolean =>
  location !== undefined && Object.hasOwn(FIELDS, location);
/** The fields that hold any text. */
export type TextKey = Exclude<FieldKey, "protocol" | "rtsp_route" | "overlay" | "extra_overlays">;

/** The settings the form starts from as values, unlike the host and logins, which stay `$NAME` references. */
const VALUED: readonly SettingKey[] = [
  "camera.head",
  "camera.overlay",
  "camera.rtsp_handler",
  "broker.port",
  "broker.source_key",
  "broker.handler",
  "datahub.topic",
  "datahub.channel",
  "datahub.handler",
];

/**
 * `settings` with each valued one that holds a `$NAME` reference replaced by what the reference gives, or by the
 * setting's default for a caller the backend does not tell (a remote password holder), so no reference is ever
 * prefilled into a typed field.
 */
export function formValues(settings: SettingsState): SettingsState["values"] {
  const given = settings.resolved ?? {};
  const replaced = VALUED.flatMap((key) => {
    const raw = settings.values[key];
    if (typeof raw !== "string" || !isReference(raw)) return [];
    const kind = SETTINGS.find((row) => row.key === key)?.kind;
    return [[key, given[key] ?? (kind && "default" in kind ? kind.default : "")]];
  });
  return { ...settings.values, ...Object.fromEntries(replaced) };
}

/** The setting that names the decoder of each mode that has one. */
const HANDLER_OF: Partial<Record<OverlayMode, SettingKey>> = {
  rtsp: "camera.rtsp_handler",
  mqtt: "broker.handler",
  datahub: "datahub.handler",
};

/**
 * The overlay the settings choose and the decoder they name for it, when that decoder can read a live stream;
 * otherwise nothing, and the form stays on no overlay.
 */
export function configuredOverlay(
  values: SettingsState["values"],
  decoders: HandlersInfo["decoders"],
): { overlay: OverlayMode; handler: string } | undefined {
  const overlay = textOf(values["camera.overlay"]) as OverlayMode;
  const key = HANDLER_OF[overlay];
  const handler = key ? textOf(values[key]) : "";
  return decoders.some((decoder) => decoder.live && decoder.handler === handler)
    ? { overlay, handler }
    : undefined;
}

/**
 * The empty form: the numbers, the data source and the topic the settings give as the dialog's own text, and no overlay
 * until the decoders are known. The data source and topic count only once the camera lists them.
 */
export function startForm(values: SettingsState["values"]): LiveForm {
  return {
    label: "",
    host: "",
    username: "",
    password: "",
    protocol: "",
    port: "",
    head: textOf(values["camera.head"]),
    rtsp_port: "",
    rtsp_route: "",
    resolution: "",
    url: "",
    overlay: "none",
    handler: "",
    broker_host: "",
    broker_user: "",
    broker_pass: "",
    broker_port: textOf(values["broker.port"]),
    source_key: textOf(values["broker.source_key"]),
    topic: textOf(values["datahub.topic"]),
    channel: textOf(values["datahub.channel"]),
    extra_overlays: [],
  };
}

/** The text of a wire value; blank when absent or 0, which is the default for every number here. */
const shown = (value: string | number | undefined) => (value ? String(value) : "");

/** The text of a wire value that is there, empty or 0 included, else `fallback`. */
const held = (value: string | number | null | undefined, fallback: string) =>
  String(value ?? fallback);

/** The empty form with the fields of `wire` filled in, as the form would read back to `wire`. */
export function formFrom(values: SettingsState["values"], wire: Partial<NewLiveWire>): LiveForm {
  const form = startForm(values);
  const overlay = wire.overlay;
  // A mode not chosen shows what the stream kept for it.
  const mqtt = overlay?.mode === "mqtt" ? overlay : wire.kept_mqtt;
  const datahub = overlay?.mode === "datahub" ? overlay : wire.kept_datahub;
  return {
    ...form,
    label: shown(wire.label),
    host: shown(wire.host),
    username: shown(wire.username),
    password: shown(wire.password),
    protocol: wire.protocol ?? "",
    port: shown(wire.port),
    head: shown(wire.head) || form.head,
    rtsp_port: shown(wire.rtsp_port),
    rtsp_route: wire.rtsp_route ?? "",
    resolution: shown(wire.resolution),
    url: shown(wire.url),
    overlay: overlay?.mode ?? form.overlay,
    handler: overlay && overlay.mode !== "none" ? shown(overlay.handler) : "",
    // A value the stream holds is shown as it is, empty or 0 included; only one it lacks takes the default.
    ...(mqtt && {
      broker_host: shown(mqtt.broker_host),
      broker_user: shown(mqtt.broker_user),
      broker_pass: shown(mqtt.broker_pass),
      broker_port: held(mqtt.broker_port, form.broker_port),
      source_key: held(mqtt.source_key, form.source_key),
    }),
    ...(datahub && {
      topic: held(datahub.topic, form.topic),
      channel: held(datahub.channel, form.channel),
    }),
    extra_overlays: wire.extra_overlays ?? [],
  };
}

/** The data source and topic `wire` saved, whether their mode is the overlay or kept. */
export function savedChoices(wire: Partial<NewLiveWire>): Record<"mqtt" | "datahub", string> {
  const { overlay } = wire;
  return {
    mqtt: (overlay?.mode === "mqtt" ? overlay : wire.kept_mqtt)?.source_key ?? "",
    datahub: (overlay?.mode === "datahub" ? overlay : wire.kept_datahub)?.topic ?? "",
  };
}

/**
 * The password fields of an edited stream whose saved password is a literal, which the client is never sent: a blank
 * one keeps it. A reference or an empty password comes in `wire` and shows as it is.
 */
export function hiddenSecrets(wire: Partial<NewLiveWire>): FieldKey[] {
  const mqtt = wire.overlay?.mode === "mqtt" ? wire.overlay : wire.kept_mqtt;
  return [
    ...(wire.host !== undefined && wire.password === undefined ? ["password" as const] : []),
    ...(mqtt && mqtt.broker_pass === undefined ? ["broker_pass" as const] : []),
  ];
}

const text = (entered: string) => entered.trim() || undefined;

/** The whole number a field holds, nothing when blank or when it is something else. */
const whole = (entered: string) => (/^\d+$/.test(entered.trim()) ? Number(entered) : undefined);

/** The Camera Head the stream will use: the field, else the configured one, else 1. */
export function headOf(form: LiveForm, configured: string): number {
  return whole(form.head) ?? whole(configured) ?? 1;
}

/**
 * Whether `entered` can still become a whole number up to `max`; the fields that take a bounded number accept
 * nothing else, so they are never misread.
 */
export const typable = (entered: string, max: number) =>
  /^\d*$/.test(entered) && (entered === "" || Number(entered) <= max);

/** The choice `value` of a list the camera gave: the value itself while the list has it, else none. */
export const chosen = (value: string, choices: readonly string[]) =>
  choices.includes(value) ? value : "";

/**
 * Whether `topic` matches a decoder's `declared` topic. A declared topic without `#` matches both an exact topic
 * (`com.axis.scene.frame.v1`) and a keyed instance such as an MQTT data source (`com.axis.scene.frame.v1#1`).
 */
export function matchesTopic(topic: string, declared: string): boolean {
  const trimmed = topic.trim();
  if (!trimmed) return false;
  if (trimmed === declared) return true;
  if (declared.includes("#")) return false;
  const hash = trimmed.indexOf("#");
  return hash !== -1 && trimmed.slice(0, hash) === declared;
}

/**
 * Live decoders that declare they can decode `topic`, ordered by their declared preference (earliest position in
 * `topics` first, then registry order).
 */
export function decodersForTopic(topic: string, decoders: readonly DecoderInfo[]): DecoderInfo[] {
  const trimmed = topic.trim();
  if (!trimmed) return [];
  const ranked: { rank: number; index: number; decoder: DecoderInfo }[] = [];
  decoders.forEach((decoder, index) => {
    if (!decoder.live) return;
    const rank = decoder.topics.findIndex((declared) => matchesTopic(trimmed, declared));
    if (rank !== -1) ranked.push({ rank, index, decoder });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((entry) => entry.decoder);
}

/** The highest-priority live decoder that declares it can decode `topic`, if any. */
export function preferredDecoderForTopic(
  topic: string,
  decoders: readonly DecoderInfo[],
): DecoderInfo | undefined {
  return decodersForTopic(topic, decoders)[0];
}

/** Live decoders with those declaring `topic` moved first (in preference order), keeping all others available. */
export function orderLiveDecoders(topic: string, decoders: readonly DecoderInfo[]): DecoderInfo[] {
  const live = decoders.filter((decoder) => decoder.live);
  const matching = decodersForTopic(topic, live);
  if (matching.length === 0) return live;
  const matched = new Set(matching.map((decoder) => decoder.handler));
  return [...matching, ...live.filter((decoder) => !matched.has(decoder.handler))];
}

/**
 * The first topic or data source in `choices` that a live decoder declares it can decode, preferring earlier topic
 * ranks across decoders; empty string when none match.
 */
export function preferredTopic(
  choices: readonly string[],
  decoders: readonly DecoderInfo[],
): string {
  let best = "";
  let bestRank = Infinity;
  for (const decoder of decoders) {
    if (!decoder.live) continue;
    for (const [rank, topic] of decoder.topics.entries()) {
      if (rank >= bestRank) break;
      const match = choices.find((choice) => matchesTopic(choice, topic));
      if (match) {
        best = match;
        bestRank = rank;
        break;
      }
    }
  }
  return best;
}

/**
 * What is still to choose, in form order: the host (`hostMissing`: none typed and no usable configured one), the
 * decoder of a mode, and the data source or topic, which `form` holds as the camera's lists give them (see `chosen`).
 * Every value rule is the backend's, shown on its refusal.
 */
export function missingFields(form: LiveForm, hostMissing: boolean): FieldKey[] {
  const { overlay } = form;
  return [
    ...(hostMissing ? ["host" as const] : []),
    ...(overlay !== "none" && !form.handler ? ["handler" as const] : []),
    ...(overlay === "mqtt" && !form.source_key.trim() ? ["source_key" as const] : []),
    ...(overlay === "datahub" && !form.topic.trim() ? ["topic" as const] : []),
  ];
}

/** A favorite keeps references and leaves blanks to the launch defaults, including in inactive MQTT settings. */
export function favoriteProblems(form: LiveForm) {
  const problems: { location?: FieldKey; reason: string }[] = [];
  const literal = (value?: string | null) => !!value?.trim() && !isReference(value.trim());
  const login = (value?: string | null) => /^(?:[a-z]+:)?\/*[^/?#]*@/i.test(value?.trim() ?? "");
  for (const location of ["username", "password", "broker_user", "broker_pass"] as const) {
    if (!literal(form[location])) continue;
    problems.push({ location, reason: "Leave blank or use a $VARIABLE reference." });
  }
  for (const location of ["host", "broker_host", "url"] as const) {
    if (login(form[location]))
      problems.push({ location, reason: "Remove the login from the address." });
  }
  if (form.overlay !== "mqtt" && problems.some(({ location }) => location?.startsWith("broker_")))
    problems.push({ reason: "Remove the literal login from the MQTT settings." });
  if (
    form.extra_overlays.some(
      (overlay) =>
        overlay.mode === "mqtt" &&
        (literal(overlay.broker_user) ||
          literal(overlay.broker_pass) ||
          login(overlay.broker_host)),
    )
  ) {
    problems.push({ reason: "An additional MQTT overlay contains a literal login." });
  }
  return problems;
}

/**
 * The camera a question is about. Blank fields are the configured ones, except in an edit, where the login is sent as
 * typed so a cleared one is asked with, as the stream is saved with it.
 */
export function connectionOf(form: LiveForm, head: boolean, editing = false): LiveConnection {
  return {
    host: text(form.host),
    username: editing ? form.username : text(form.username),
    password: editing ? form.password : text(form.password),
    protocol: form.protocol || undefined,
    port: whole(form.port),
    head: head ? whole(form.head) : undefined,
  };
}

/** How a text is read from the form: an addition trims it and drops a blank; an edit sends it as typed, empty included. */
type Read = (entered: string) => string | undefined;

const mqttOf = (form: LiveForm, read: Read): KeptMqttWire => ({
  broker_host: read(form.broker_host),
  broker_port: whole(form.broker_port),
  broker_user: read(form.broker_user),
  broker_pass: read(form.broker_pass),
  source_key: read(form.source_key),
});

const datahubOf = (form: LiveForm, read: Read): KeptDataHubWire => ({
  topic: read(form.topic),
  channel: whole(form.channel),
});

function overlayOf(form: LiveForm, read: Read): NewLiveOverlayWire {
  const handler = read(form.handler);
  switch (form.overlay) {
    case "none":
      return { mode: "none" };
    case "rtsp":
      return { mode: "rtsp", handler };
    case "mqtt":
      return { mode: "mqtt", handler, ...mqttOf(form, read) };
    case "datahub":
      return { mode: "datahub", handler, ...datahubOf(form, read) };
  }
}

/**
 * What the form adds, or with `editing` what replaces the stream. The fields of the chosen mode are the overlay and
 * those of the others are kept with the stream. An addition sends nothing for a blank text, which the backend
 * defaults; an edit sends every text as typed, empty included, so a cleared field stays cleared.
 */
export function newLive(form: LiveForm, editing = false): NewLiveWire {
  const read: Read = editing ? (entered) => entered : text;
  return {
    label: read(form.label),
    host: read(form.host),
    username: read(form.username),
    password: read(form.password),
    protocol: form.protocol || undefined,
    port: whole(form.port),
    head: whole(form.head),
    rtsp_port: whole(form.rtsp_port),
    rtsp_route: form.rtsp_route || undefined,
    resolution: read(form.resolution),
    url: read(form.url),
    overlay: overlayOf(form, read),
    extra_overlays: form.extra_overlays.length > 0 ? [...form.extra_overlays] : undefined,
    kept_mqtt: form.overlay === "mqtt" ? undefined : mqttOf(form, read),
    kept_datahub: form.overlay === "datahub" ? undefined : datahubOf(form, read),
  };
}
