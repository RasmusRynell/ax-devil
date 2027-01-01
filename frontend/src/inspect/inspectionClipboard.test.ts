import { expect, it, vi } from "vite-plus/test";
import { act, waitFor } from "@testing-library/react";
import { writeNativeClipboard } from "../client/clipboard";
import { frame, SELECTION } from "./inspectionTestRig";
import { Inspections } from "./inspection";
import { LaneSet } from "../lanes/lanes";
import { ViewerData } from "../playback/viewerData";
import type { ClientMessage } from "../stream/protocol";

it("offers a retry only for a refused copy of the current sample", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  Object.defineProperty(document, "execCommand", { value: () => false, configurable: true });
  try {
    const sent: ClientMessage[] = [];
    const owner = new Inspections(
      (message) => sent.push(message),
      () => 0,
    );
    const access = startCopy(owner, sent);
    await act(async () => writeNativeClipboard("another field"));
    expect(access()).toMatchObject({ copied: false, error: null, commit: null });

    writeText.mockClear().mockRejectedValue(new Error("Clipboard unavailable"));
    startCopy(owner, sent);
    await waitFor(() => expect(access().commit).not.toBeNull());
    expect(writeText).toHaveBeenCalledTimes(1);
    owner.follow([frame(1)], true);
    access().commit?.();
    expect(writeText).toHaveBeenCalledTimes(1);
  } finally {
    Reflect.deleteProperty(document, "execCommand");
    vi.unstubAllGlobals();
  }
});

function startCopy(owner: Inspections, sent: ClientMessage[]) {
  owner.follow([frame(0)]);
  owner.select(SELECTION);
  owner.receive({
    type: "Inspected",
    request: sent.filter((message) => message.type === "Inspect").at(-1)?.request ?? -1,
    source: 0,
    data_revision: 1,
    sample: 0,
    entity: "7",
    inspection: {
      state: "Found",
      fields: [
        {
          group: "debug",
          path: ["text"],
          value: { kind: "text", value: "preview" },
          cut: [0, 20000],
        },
      ],
      truncated: false,
      continuation: { token: "held-sample", next: null },
    },
  });
  const access = () => {
    const view = owner.view;
    if (view.state !== "ready" || !view.access) throw Error("ready inspection");
    return view.access;
  };
  access().copy(0);
  const request = sent.at(-1);
  if (request?.type !== "InspectContinue") throw Error("copy request");
  owner.receiveContinuation({
    type: "InspectContinued",
    request: request.request,
    result: {
      state: "Chunk",
      text: "x".repeat(20000),
      total: 20000,
      next: null,
    },
  });
  return access;
}

it("closing the real viewer invalidates a pending clipboard write before its refusal can fall back", async () => {
  let release!: () => void;
  const pending = new Promise<void>((_, reject) => {
    release = () => reject(Error("denied"));
  });
  const writeText = vi.fn(() => pending);
  const fallback = vi.fn(() => true);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  Object.defineProperty(document, "execCommand", { value: fallback, configurable: true });
  try {
    const sent: ClientMessage[] = [];
    const data = new ViewerData(
      new LaneSet(),
      (message) => sent.push(message),
      () => () => {},
    );
    const access = startCopy(data.inspections, sent);
    expect(writeText).toHaveBeenCalledTimes(1);
    access().cancel();
    startCopy(data.inspections, sent);
    expect(writeText).toHaveBeenCalledTimes(2);
    data.close();
    expect(sent.at(-1)).toEqual({ type: "InspectRelease", token: "held-sample" });
    await act(async () => release());
    expect(fallback).not.toHaveBeenCalled();
    expect(data.inspections.view).toEqual({ state: "none" });
  } finally {
    Reflect.deleteProperty(document, "execCommand");
    vi.unstubAllGlobals();
  }
});
