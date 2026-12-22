import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import { FakeSocket } from "../session/fakeSession";
import { scenario } from "../session/fakeScenario";
import { SessionProvider } from "../session/session";
import { AddLiveStreamDialog } from "./AddLiveStreamDialog";
import { optionLabels, pickOption } from "../kit/dropdownTest";
import { waits } from "./dialogTesting";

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
      handler: "ACME",
      display_name: "Acme file",
      extensions: [".acme"],
      topics: [],
      options: [],
      live: false,
    },
  ],
  resolvers: [],
};

/** The overlay of each question put to the camera for its sources or topics. */
let listings: string[] = [];
/** The connection of each question put to the camera. */
let asked: { like?: string }[] = [];
/** While set, the camera's lists wait for it, as a slow camera would. */
let gate: Promise<void> | null = null;
/** Called when the form reads the body of a camera's sources answer. */
let onRead = () => {};
/** The camera's stream sizes, as one answer for every head, and how often it was asked for them. */
const SIZES = {
  listed: true,
  common: [{ width: 1280, height: 720 }],
  heads: [
    { head: 2, resolutions: [{ width: 800, height: 600 }] },
    { head: 3, resolutions: [] },
  ],
};
let sizes: typeof SIZES = SIZES;
let sizeAsks = 0;
/** While set, the stream sizes wait for it. */
let sizeGate: Promise<void> | null = null;

beforeEach(() => {
  listings = [];
  asked = [];
  gate = null;
  onRead = () => {};
  sizes = SIZES;
  sizeAsks = 0;
  sizeGate = null;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/live/sources") listings.push(JSON.parse(init?.body as string).overlay);
    if (url.startsWith("/api/live/")) asked.push(JSON.parse(init?.body as string).connection);
    if (url === "/api/live/sources") await gate;
    if (url === "/api/live/resolutions") {
      sizeAsks++;
      await sizeGate;
    }
    const json =
      url === "/api/handlers"
        ? HANDLERS
        : url === "/api/live/resolutions"
          ? sizes
          : JSON.parse(init?.body as string).overlay === "mqtt"
            ? { choices: ["com.axis.scene.frame.v1#1"], recommendations: [] }
            : { choices: ["com.axis.scene.frame.v1"], recommendations: [] };
    return {
      ok: true,
      status: 200,
      json: async () => {
        if (url === "/api/live/sources") onRead();
        return json;
      },
    };
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  FakeSocket.reset();
});

/** Settings that configure no camera host, so the form has to be given one. */
const NO_HOST = {
  ...DEFAULT_SETTINGS,
  values: { ...DEFAULT_SETTINGS.values, "camera.host": "" },
};

const open = async (onClose = () => {}, state = DEFAULT_SETTINGS, seed = {}) => {
  render(
    <FakeSettings state={state}>
      <SessionProvider>
        <AddLiveStreamDialog seed={seed} onClose={onClose} />
      </SessionProvider>
    </FakeSettings>,
  );
  // The decoders arrive, and the form takes the overlay the settings choose.
  await waitFor(() =>
    expect((screen.getByLabelText("Overlay mode") as HTMLInputElement).value).toBe(
      "DataHub WebSocket",
    ),
  );
};
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const pick = (label: string, name: string) => pickOption(screen.getByLabelText(label), name);
const ok = () => screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
const refresh = (_label: string) =>
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
/** The camera has listed the topics, and the configured one is chosen. */
const listed = () => waitFor(() => expect(waits(ok())).toBe(false));
const commands = () => FakeSocket.latest.received.filter((message) => message.type === "command");

describe("add live stream dialog", () => {
  it("shows essential connection fields up front and reveals advanced options on demand", async () => {
    await open(() => {}, NO_HOST);
    const essential = [...document.querySelectorAll("form label")].map(
      (label) => label.textContent,
    );
    expect(essential.slice(0, 4)).toEqual(["Name", "Host", "Username", "Password"]);
    expect(screen.queryByLabelText("Protocol")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Advanced connection" }));
    const expanded = [...document.querySelectorAll("form label")].map((label) => label.textContent);
    expect(expanded.slice(0, 11)).toEqual([
      "Name",
      "Host",
      "Username",
      "Password",
      "Protocol",
      "Port",
      "Camera head",
      "RTSP route",
      "RTSP port",
      "Resolution",
      "Custom stream URL",
    ]);
    expect(waits(ok())).toBe(true);
    expect((screen.getByLabelText("Host") as HTMLInputElement).placeholder).toBe(
      "e.g. 192.168.1.10 or camera.local",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    type("Host", "10.0.0.7");
    // A changed host automatically reloads the active mode's topics after the debounce.
    await waitFor(() => expect(waits(ok())).toBe(false), { timeout: 2000 });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names what is missing, at its field, when Add is pressed on an incomplete form, and drops it once filled in", async () => {
    await open(() => {}, NO_HOST);
    const host = screen.getByLabelText("Host") as HTMLInputElement;
    expect(host.getAttribute("aria-required")).toBe("true");
    expect(host.getAttribute("aria-invalid")).toBeNull();
    // Add only looks disabled, so a press, or Enter in a field, reaches the form.
    expect(ok().disabled).toBe(false);
    fireEvent.click(ok());
    const [alert] = await screen.findAllByRole("alert");
    expect(alert.textContent).toBe("Required");
    expect(host.getAttribute("aria-invalid")).toBe("true");
    expect(host.getAttribute("aria-describedby")).toBe(alert.id);
    await waitFor(() => expect(document.activeElement).toBe(host));

    type("Host", "10.0.0.7");
    expect(host.getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByText("Required", { selector: "span" })).not.toBe(alert);
  });

  it("keeps what was typed for each overlay while another is chosen, and adds the chosen one as the overlay", async () => {
    const onClose = vi.fn();
    await open(onClose);
    await listed();
    pick("Overlay mode", "MQTT");
    type("MQTT host", "broker");
    await waitFor(() =>
      expect(optionLabels(screen.getByLabelText("Data source"))).toContain(
        "com.axis.scene.frame.v1#1",
      ),
    );
    pick("Data source", "com.axis.scene.frame.v1#1");
    pick("Overlay mode", "DataHub WebSocket");
    type("Topic channel", "3");
    pick("Overlay mode", "MQTT");
    expect((screen.getByLabelText("MQTT host") as HTMLInputElement).value).toBe("broker");
    // Each mode's list stays while the connection does.
    expect(listings).toEqual(["datahub", "mqtt"]);

    fireEvent.click(ok());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(commands()).toMatchObject([
      {
        cmd: {
          command: {
            type: "addItems",
            items: [
              {
                type: "Live",
                overlay: {
                  mode: "mqtt",
                  handler: "ADF_V1_FRAME",
                  broker_host: "broker",
                  source_key: "com.axis.scene.frame.v1#1",
                },
                // The mode not chosen goes along as kept, not as the overlay.
                kept_datahub: { channel: 3 },
              },
            ],
            open: true,
          },
        },
      },
    ]);
  });

  it("lists the sizes of the chosen head from one answer for the connection, and asks again only for an empty answer", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Advanced connection" }));
    let box = screen.getByLabelText("Resolution");
    const sizesOf = () => {
      fireEvent.keyDown(box, { key: "ArrowDown" });
      const names = within(screen.getByRole("listbox"))
        .getAllByRole("option")
        .map((option) => option.textContent);
      fireEvent.keyDown(box, { key: "Escape" });
      return names;
    };
    await waitFor(() => expect(sizeAsks).toBe(1), { timeout: 2000 });
    // The list is open while the sizes arrive.
    fireEvent.keyDown(box, { key: "ArrowDown" });
    await screen.findByRole("option", { name: "1280x720" }, { timeout: 2000 });
    fireEvent.keyDown(box, { key: "Escape" });
    type("Camera head", "2");
    expect(sizesOf()).toEqual(["Camera default", "800x600"]);
    // A head the camera lists no sizes for is not a reason to ask again.
    type("Camera head", "3");
    expect(sizesOf()).toEqual(["Camera default", "Camera lists no resolutions"]);
    type("Camera head", "1");
    expect(sizesOf()).toEqual(["Camera default", "1280x720"]);
    expect(sizeAsks).toBe(1);

    // An answer without a parameter is worth asking for again when the list opens.
    cleanup();
    sizes = { listed: false, common: [], heads: [] };
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Advanced connection" }));
    box = screen.getByLabelText("Resolution");
    await waitFor(() => expect(sizeAsks).toBe(2), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    fireEvent.keyDown(box, { key: "ArrowDown" });
    await waitFor(() => expect(sizeAsks).toBe(3));
    await screen.findByRole("option", { name: "Camera lists no resolutions" });
  });

  it("keeps what was typed in the resolution box, and its caret, when the sizes arrive", async () => {
    let release = () => {};
    sizeGate = new Promise((resolve) => (release = resolve));
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Advanced connection" }));
    await waitFor(() => expect(sizeAsks).toBe(1), { timeout: 2000 });
    const box = screen.getByLabelText("Resolution") as HTMLInputElement;
    type("Resolution", "123x456");
    box.setSelectionRange(2, 4);
    // The sizes arrive into the open list.
    fireEvent.keyDown(box, { key: "ArrowDown" });
    release();
    await screen.findByRole("option", { name: "1280x720" });
    expect(screen.getByRole("combobox", { name: "Resolution" })).toBe(box);
    expect(box.value).toBe("123x456");
    expect([box.selectionStart, box.selectionEnd]).toEqual([2, 4]);
  });

  it("asks the camera as the stream will be added, naming the stream it is another of", async () => {
    await open(() => {}, DEFAULT_SETTINGS, { like: "item-1" });
    await listed();
    pick("Overlay mode", "MQTT");
    // Sizes and both lists: the backend authenticates them with that stream's saved login.
    await waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(3));
    expect(asked.every((connection) => connection.like === "item-1")).toBe(true);
  });

  it("edits a stream: it starts from the saved recipe, keeps a saved topic the camera does not list until the connection changes, and saves under the same id", async () => {
    const live = scenario("live-video");
    FakeSocket.launch = { scenario: live, state: "initial" };
    render(
      <FakeSettings state={DEFAULT_SETTINGS}>
        <SessionProvider>
          <AddLiveStreamDialog
            editing={live.ids.a}
            initial={{
              label: "Gate",
              host: "10.0.0.7",
              username: "root",
              overlay: {
                mode: "datahub",
                handler: "GONE_V1",
                topic: "saved.topic",
                channel: 3,
              },
              kept_mqtt: { source_key: "custom" },
            }}
            onClose={() => {}}
          />
        </SessionProvider>
      </FakeSettings>,
    );
    const topic = () => screen.getByLabelText("DataHub topic") as HTMLInputElement;
    await waitFor(() => expect(topic().value).toBe("saved.topic"));
    await waitFor(() => expect(optionLabels(topic())).toContain("com.axis.scene.frame.v1"));
    expect(screen.getByRole("dialog", { name: "Edit Live Stream" })).toBeTruthy();
    const name = screen.getByLabelText("Name") as HTMLInputElement;
    expect(name.value).toBe("Gate");
    // Editing starts on the Name, selected for typing over.
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, 4]);
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
    const handler = screen.getByLabelText("Data handler") as HTMLInputElement;
    expect(handler.value).toBe("GONE_V1 (unavailable)");
    pick("Overlay mode", "None");
    expect(handler.disabled).toBe(true);
    expect(handler.value).toBe("GONE_V1 (unavailable)");
    pick("Overlay mode", "DataHub WebSocket");
    expect(handler.disabled).toBe(false);
    expect(handler.value).toBe("GONE_V1 (unavailable)");
    // The sizes are asked as the stream is saved: by its saved login.
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    expect(asked.every((connection) => connection.like === live.ids.a)).toBe(true);

    // The backend accepts only a handler it has: the saved one is shown, and a Save needs another.
    pick("Data handler", "ADF v1 Frame");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commands()).toHaveLength(1));
    expect(commands()[0]).toMatchObject({
      cmd: {
        type: "content",
        command: {
          type: "editItem",
          item: live.ids.a,
          new: {
            type: "Live",
            host: "10.0.0.7",
            username: "root",
            // A blank password is sent empty: the backend reads it as the saved one.
            password: "",
            overlay: { mode: "datahub", handler: "ADF_V1_FRAME", topic: "saved.topic", channel: 3 },
            kept_mqtt: { source_key: "custom" },
          },
        },
      },
    });

    // A source saved for the mode not in use is offered, listed by the camera or not, when that mode is chosen.
    pick("Overlay mode", "MQTT");
    expect((screen.getByLabelText("Data source") as HTMLInputElement).value).toBe("custom");
    pick("Overlay mode", "DataHub WebSocket");

    type("Host", "10.0.0.8");
    await waitFor(() => expect(topic().value).toBe("Loading DataHub topics…"));
    await waitFor(() => expect(topic().value).toBe("Select DataHub topics"), { timeout: 2000 });
    expect(optionLabels(topic())).not.toContain("saved.topic");
  });

  it("shows the backend's refusal at its field and keeps Add off until the form changes", async () => {
    const onClose = vi.fn();
    await open(onClose);
    await listed();
    FakeSocket.failContent = {
      code: "WorkspaceInvalid",
      params: {},
      reason: "Camera head must be a positive integer.",
      location: "head",
    };
    fireEvent.click(ok());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Camera head must be a positive integer.");
    expect(waits(ok())).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    type("Camera head", "2");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(waits(ok())).toBe(false);
  });

  it("adds the data source or topic shown, which the camera's list has, and none else", async () => {
    await open();
    await listed();
    expect((screen.getByLabelText("DataHub topic") as HTMLInputElement).value).toBe(
      "com.axis.scene.frame.v1",
    );
    // A changed camera drops the old topic immediately while loading the new one.
    type("Host", "10.0.0.8");
    await waitFor(() => expect(waits(ok())).toBe(true));
    expect((screen.getByLabelText("DataHub topic") as HTMLInputElement).value).toBe(
      "Loading DataHub topics…",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops the old list when the connection changes, ignores a late answer, and reloads after debounce", async () => {
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    const read = new Promise<void>((resolve) => (onRead = resolve));
    await open();
    await waitFor(() => expect(listings).toEqual(["datahub"]));
    type("Host", "10.0.0.8");
    type("Host", "");
    // The late answer is read and the form has handled it before anything is checked.
    await act(async () => {
      release();
      await read;
    });
    // The first answer was for a connection the form has left, and the new one is still debouncing.
    expect((screen.getByLabelText("DataHub topic") as HTMLInputElement).value).toBe(
      "Loading DataHub topics…",
    );
    expect(listings).toEqual(["datahub"]);
    expect(waits(ok())).toBe(true);

    await waitFor(() => expect(waits(ok())).toBe(false), { timeout: 2000 });
    // Refreshing under the same connection keeps the topic.
    refresh("DataHub topic");
    await waitFor(() =>
      expect(optionLabels(screen.getByLabelText("DataHub topic"))).toContain(
        "Select DataHub topics",
      ),
    );
    expect((screen.getByLabelText("DataHub topic") as HTMLInputElement).value).toBe(
      "com.axis.scene.frame.v1",
    );
  });

  it("says a host is needed, not a failure, while the host reference names nothing", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) =>
      (urls.push(url), url === "/api/handlers")
        ? { ok: true, status: 200, json: async () => HANDLERS }
        : {
            ok: false,
            status: 422,
            json: async () => ({
              code: "WorkspaceInvalid",
              params: {},
              reason: "Enter the device host.",
              location: "item-1",
            }),
          },
    );
    await open();
    // The configured host names nothing either, which the blank Host already says: no error before one is typed.
    await waitFor(() => expect(urls).toContain("/api/live/resolutions"), { timeout: 2000 });
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    type("Host", "$UNSET_HOST");
    await waitFor(
      () =>
        expect(optionLabels(screen.getByLabelText("DataHub topic"))).toContain(
          "Enter a device host to load DataHub topics",
        ),
      { timeout: 2000 },
    );
    expect(screen.getByRole("alert").textContent).toBe("Enter the device host.");
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });
});

it("keeps the overlay chosen before the decoders arrive", async () => {
  const before = fetch;
  let release = () => {};
  const handlersLoaded = new Promise<void>((resolve) => (release = resolve));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/handlers") {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const response = await before(url, init);
      release();
      return response;
    }
    return before(url, init);
  });
  render(
    <FakeSettings state={DEFAULT_SETTINGS}>
      <SessionProvider>
        <AddLiveStreamDialog onClose={() => {}} />
      </SessionProvider>
    </FakeSettings>,
  );
  pickOption(await screen.findByLabelText("Overlay mode"), "RTSP Embedded");
  await act(async () => handlersLoaded);
  expect((screen.getByLabelText("Overlay mode") as HTMLInputElement).value).toBe("RTSP Embedded");
});
