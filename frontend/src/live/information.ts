/** What the Information dialog of a stream or camera lists: its settings and identity, never a password. */

import type { NetworkRow, NewLiveOverlayWire, NewLiveWire } from "../generated/api";
import type { Camera, Stream } from "./cameras";
import { SIGN_IN, uptimeText } from "./network";

/** What a field of the Information dialog holds: text or a count. */
export type InfoValue = string | number;

/** A titled list of labelled values, with lists under it. */
export type Information = {
  title: string;
  fields: readonly (readonly [string, InfoValue])[];
  children: readonly Information[];
};

/** What an overlay source is called, by its transport: the lane of a file, or the overlay of a live stream. */
export const SOURCES: Record<"file" | NewLiveOverlayWire["mode"], string> = {
  file: "File",
  none: "None",
  rtsp: "RTSP",
  mqtt: "MQTT",
  datahub: "DataHub WebSocket",
};

/** The hardware and identity fields learned from a camera scan or login check. */
function identityFields(row: NetworkRow): [string, InfoValue][] {
  const { identity, sign_in, uptime_s } = row;
  const signed = sign_in.state === "SignedIn" ? sign_in : null;
  const fields: [string, InfoValue][] = [];
  if (identity.model) fields.push(["model", identity.model]);
  if (identity.product_type) fields.push(["product type", identity.product_type]);
  if (identity.serial) fields.push(["serial", identity.serial]);
  if (identity.firmware) fields.push(["firmware", identity.firmware]);
  if (uptime_s !== null) fields.push(["uptime", uptimeText(uptime_s)]);
  if (signed?.architecture) fields.push(["architecture", signed.architecture]);
  if (signed?.soc) fields.push(["SoC", signed.soc]);
  return fields;
}

/** The network and sign-in fields learned from a scan or login check. */
function scanFields(row: NetworkRow, includeAddress: boolean): [string, InfoValue][] {
  return [
    ...(includeAddress ? ([["address", row.address]] as [string, InfoValue][]) : []),
    ...identityFields(row),
    ["device API protocol", row.scheme.toUpperCase()],
    ["device port", row.port],
    ["sign-in", SIGN_IN[row.sign_in.state].label],
  ];
}

/** The settings of the overlay's transport. */
function overlayFields(overlay: NewLiveOverlayWire): [string, InfoValue][] {
  const handler: [string, InfoValue] = [
    "decoder",
    overlay.mode === "none" ? "" : (overlay.handler ?? ""),
  ];
  switch (overlay.mode) {
    case "none":
      return [];
    case "rtsp":
      return [handler];
    case "mqtt":
      return [
        handler,
        ["broker host", overlay.broker_host ?? ""],
        ["broker port", overlay.broker_port ?? ""],
        ["broker username", overlay.broker_user || "(none)"],
        ["data source", overlay.source_key ?? ""],
      ];
    case "datahub":
      return [handler, ["topic", overlay.topic ?? ""], ["channel ID", overlay.channel ?? ""]];
  }
}

/** The camera and stream settings of a recipe, as the stream was saved. */
function connectionFields(recipe: NewLiveWire): [string, InfoValue][] {
  return [
    ["host", recipe.host ?? ""],
    ["username", recipe.username ?? ""],
    ["camera head", recipe.head ?? ""],
    ["resolution", recipe.resolution || "(default)"],
    ["stream URL", recipe.url || "(default)"],
    ["device API protocol", (recipe.protocol ?? "").toUpperCase()],
    ["device port", recipe.port || "(standard)"],
    ["RTSP route", recipe.rtsp_route === "web_api" ? "Via web API" : "Direct"],
    ["RTSP port", recipe.rtsp_port ?? ""],
  ];
}

/** The information of `stream`: why it is unavailable, or its settings, any learned camera identity, and its overlay lane. */
export function informationOf(stream: Stream, scan?: NetworkRow | null): Information {
  const { label, recipe } = stream;
  if (stream.state !== "ready")
    return { title: label, fields: [["Unavailable", stream.reason]], children: [] };
  const overlay = recipe?.overlay;
  const mode = stream.overlay;
  const draws = mode !== null && mode !== "none";
  return {
    title: label,
    fields: [
      ["type", "live video"],
      ["overlays", draws ? 1 : 0],
      ...(recipe ? connectionFields(recipe) : []),
      ...(scan ? identityFields(scan) : []),
    ],
    children: draws
      ? [
          {
            title: stream.lane ?? SOURCES[mode],
            fields: [
              ["type", "overlay"],
              ["video", label],
              ["lane", stream.lane ?? ""],
              ["overlay source", SOURCES[mode]],
              ...(overlay ? overlayFields(overlay) : []),
            ],
            children: [],
          },
        ]
      : [],
  };
}

/** The information of an added camera: its address, any learned identity and scan details, and its streams under it. */
export function cameraInformation(camera: Camera, scan: NetworkRow | null): Information {
  const sameAddress = scan !== null && scan.address.toLowerCase() === camera.address.toLowerCase();
  return {
    title: camera.name,
    fields: [
      ["type", "camera"],
      ["address", camera.address],
      ["streams", camera.streams.length],
      ...(scan ? scanFields(scan, !sameAddress) : []),
    ],
    children: camera.streams.map((stream) => informationOf(stream)),
  };
}

/** The information of a camera discovered on the network: its address, identity, port, and sign-in outcome. */
export function networkCameraInformation(found: NetworkRow): Information {
  return {
    title: found.address,
    fields: [["type", "camera"], ...scanFields(found, true)],
    children: [],
  };
}
