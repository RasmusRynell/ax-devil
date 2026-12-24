import { expect, it, vi } from "vite-plus/test";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import { optionLabels, pickOption } from "../kit/dropdownTest";
import { SessionProvider } from "../session/session";
import { AddLiveStreamDialog } from "./AddLiveStreamDialog";
import { installFakeSession } from "./shellHarness";

const HANDLERS = {
  decoders: [
    {
      handler: "ADF_V1_FRAME",
      display_name: "ADF v1 Frame",
      extensions: [],
      topics: ["com.axis.scene.frame.v1"],
      options: [],
      live: true,
    },
    {
      handler: "ONVIF_XML",
      display_name: "ONVIF XML",
      extensions: [],
      topics: [],
      options: [],
      live: true,
    },
    {
      handler: "FILE",
      display_name: "File only",
      extensions: [],
      topics: [],
      options: [],
      live: false,
    },
  ],
  resolvers: [],
};
let release = () => {};
installFakeSession({
  beforeEach: () => {
    const handlers = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "/api/handlers") {
        await handlers;
        return Response.json(HANDLERS);
      }
      return Response.json({
        listed: false,
        common: [],
        heads: [],
        choices: [],
        recommendations: [],
      });
    });
  },
});

async function open(saved?: string) {
  render(
    <FakeSettings state={DEFAULT_SETTINGS}>
      <SessionProvider>
        <AddLiveStreamDialog
          editing={saved === undefined ? undefined : "item-1"}
          initial={saved === undefined ? undefined : { overlay: { mode: "rtsp", handler: saved } }}
          onClose={() => {}}
        />
      </SessionProvider>
    </FakeSettings>,
  );
  await screen.findByLabelText("Overlay mode");
}
const pick = (label: string, name: string) => pickOption(screen.getByLabelText(label), name);
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const discovered = async () => {
  await act(async () => release());
  await waitFor(() =>
    expect(optionLabels(screen.getByLabelText("Data handler"))).toContain("ADF v1 Frame"),
  );
};

const orders = ["discovery first", "mode first", "no mode edit"] as const;
const dialogs = [
  { dialog: "Add", saved: undefined, handler: "ADF v1 Frame" },
  { dialog: "Edit available", saved: "ONVIF_XML", handler: "ONVIF XML" },
  { dialog: "Edit unavailable", saved: "GONE_V1", handler: "GONE_V1 (unavailable)" },
];
it.each(dialogs.flatMap((dialog) => orders.map((order) => ({ ...dialog, order }))))(
  "$dialog retains its initial shared handler with $order",
  async ({ saved, handler, order }) => {
    await open(saved);
    if (order === "discovery first") await discovered();
    if (order !== "no mode edit") pick("Overlay mode", "MQTT");
    if (order !== "discovery first") await discovered();
    expect(value("Data handler")).toBe(handler);
    expect(value("Overlay mode")).toBe(
      order === "no mode edit"
        ? saved === undefined
          ? "DataHub WebSocket"
          : "RTSP Embedded"
        : "MQTT",
    );
    const handlerOptions = optionLabels(screen.getByLabelText("Data handler"));
    if (handler === "GONE_V1 (unavailable)")
      expect(handlerOptions).toContain("GONE_V1 (unavailable)");
    expect(handlerOptions).not.toContain("File only");
  },
);

it.each(["Required", "ONVIF XML"])(
  "keeps an explicit handler '%s' across mode switches",
  async (handler) => {
    await open();
    await discovered();
    pick("Data handler", handler);
    pick("Overlay mode", "None");
    expect((screen.getByLabelText("Data handler") as HTMLInputElement).disabled).toBe(true);
    pick("Overlay mode", "RTSP Embedded");
    expect(value("Data handler")).toBe(handler);
  },
);

it("says the data handlers did not load, and lists them once Retry gets them", async () => {
  let fail = true;
  vi.stubGlobal("fetch", async (url: string) =>
    url !== "/api/handlers"
      ? Response.json({ listed: false, common: [], heads: [], choices: [], recommendations: [] })
      : fail
        ? Response.json({ code: "Internal", params: {}, reason: "Backend busy" }, { status: 500 })
        : Response.json(HANDLERS),
  );
  await open();
  pick("Overlay mode", "MQTT");
  await waitFor(() => expect(value("Data handler")).toBe("Data handlers did not load"));
  expect(screen.getByLabelText("Data handler").getAttribute("title")).toBe("Backend busy");
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(optionLabels(screen.getByLabelText("Data handler"))).toContain("ADF v1 Frame"),
  );
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("auto-selects a matching decoder when switching topics while still allowing manual override", async () => {
  const withPlugin = {
    decoders: [
      ...HANDLERS.decoders,
      {
        handler: "acme_frames",
        display_name: "Acme Frames",
        extensions: [],
        topics: ["com.acme.frames"],
        options: [],
        live: true,
      },
    ],
    resolvers: [],
  };
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/handlers") return Response.json(withPlugin);
    if (url === "/api/live/sources") {
      return Response.json({
        choices: ["com.axis.scene.frame.v1", "com.acme.frames"],
        recommendations: [
          ["com.axis.scene.frame.v1", ["ADF_V1_FRAME"]],
          ["com.acme.frames", ["acme_frames"]],
        ],
      });
    }
    return Response.json({ listed: false, common: [], heads: [] });
  });
  await open();
  pick("Overlay mode", "DataHub WebSocket");
  await waitFor(() =>
    expect(optionLabels(screen.getByLabelText("DataHub topic"))).toContain("com.acme.frames"),
  );
  expect(value("Data handler")).toBe("ADF v1 Frame");
  pick("DataHub topic", "com.acme.frames");
  expect(value("Data handler")).toBe("Acme Frames");
  expect(optionLabels(screen.getByLabelText("Data handler"))[1]).toBe("Acme Frames");
  // Manual override sticks.
  pick("Data handler", "ONVIF XML");
  expect(value("Data handler")).toBe("ONVIF XML");
});
