import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { PluginsInfo } from "../generated/api";
import { installFakeFullscreen } from "../client/fakeFullscreen";
import { pluginRegistry } from "../plugins/registry";
import { scenario } from "../session/fakeScenario";
import { FakeSocket } from "../session/fakeSession";
import { PANE_MIME } from "../viewer/Pane";
import { renderShell } from "./shellHarness";

installFakeFullscreen();

vi.mock("../playback/VideoViewer", () => ({
  VideoViewer: () => <div>viewer</div>,
}));

vi.mock("../plugins/host", () => ({
  PluginHost: () => null,
}));

const videos = scenario("two-videos");

const MAP_PLUGINS: PluginsInfo = {
  plugins: [
    {
      source: { kind: "built_in" },
      status: {
        state: "loaded",
        id: "room-viewer",
        name: "Room Viewer",
        version: "0.1.0",
        rows: [],
        readers: [],
        commands: [],
        frontend: "/plugins/tok/frontend/index.js",
        settings: [],
        values: {},
      },
    },
  ],
};

function registerMapMount(onMount?: () => void) {
  return pluginRegistry.addMain("room-viewer", {
    id: "map",
    title: "Room 3D Map",
    icon: "map",
    render(el) {
      onMount?.();
      el.dataset.testid = "plugin-frame";
      el.textContent = "Room 3D Map";
    },
  });
}

function stubPluginsFetch(response: Promise<PluginsInfo>) {
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/plugins")) {
      return response.then((body) => ({
        ok: true,
        status: 200,
        json: async () => body,
      }));
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  });
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 800,
    height: 600,
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  pluginRegistry.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  FakeSocket.reset();
});

describe("main plugin pane", () => {
  it("opens as a resizable, draggable split pane alongside viewers and persists open/close", async () => {
    stubPluginsFetch(Promise.resolve(MAP_PLUGINS));
    let mounts = 0;
    registerMapMount(() => {
      mounts += 1;
    });
    const save = vi.fn(async () => null);
    const room = await renderShell({ save });
    act(() => room.show(videos, "a-open"));

    fireEvent.click(await screen.findByRole("button", { name: "Room 3D Map" }));
    await screen.findByTestId("plugin-frame");
    expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "room-viewer.map" } });
    expect(mounts).toBe(1);

    // Resizing via the shared split seam changes the split share in the session layout.
    const seam = screen.getByRole("separator", { name: "Resize panes" });
    const before = Number(seam.getAttribute("aria-valuenow"));
    fireEvent.keyDown(seam, { key: "ArrowRight" });
    expect(Number(seam.getAttribute("aria-valuenow"))).toBeGreaterThan(before);

    // Dragging the plugin pane onto the bottom of the video pane turns the split into a column without remounting.
    const pluginPane = screen.getByRole("group", { name: "Room 3D Map" });
    const videoPane = screen.getByRole("group", { name: "a.mp4" });
    const store = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      get types() {
        return [...store.keys()];
      },
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
    };
    const header = pluginPane.querySelector("[draggable]") as HTMLElement;
    fireEvent.dragStart(header, { dataTransfer });
    expect(dataTransfer.types).toEqual([PANE_MIME]);
    const dropEvent = Object.assign(createEvent.drop(videoPane), {
      dataTransfer,
      clientX: 400,
      clientY: 560,
    });
    fireEvent.dragEnter(videoPane, { dataTransfer });
    fireEvent.dragOver(videoPane, { dataTransfer });
    fireEvent(videoPane, dropEvent);
    fireEvent.dragEnd(header);

    expect(
      screen.getByRole("separator", { name: "Resize panes" }).getAttribute("aria-orientation"),
    ).toBe("horizontal");
    expect(mounts).toBe(1);

    fireEvent.click(within(pluginPane).getByRole("button", { name: "Close this pane" }));
    await waitFor(() => expect(screen.queryByTestId("plugin-frame")).toBeNull());
    expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "" } });
  });

  it("waits for async plugin listing before restoring a saved main plugin pane", async () => {
    let resolvePlugins!: (info: PluginsInfo) => void;
    stubPluginsFetch(
      new Promise<PluginsInfo>((resolve) => {
        resolvePlugins = resolve;
      }),
    );
    const save = vi.fn(async () => null);
    const room = await renderShell({
      values: { "ui.main_plugin": "room-viewer.map" },
      save,
    });
    act(() => room.show(videos, "a-open"));

    // Before `/api/plugins` resolves, the saved setting is not cleared.
    expect(screen.queryByTestId("plugin-frame")).toBeNull();
    expect(save).not.toHaveBeenCalled();

    await act(async () => {
      resolvePlugins(MAP_PLUGINS);
      registerMapMount();
    });

    await screen.findByTestId("plugin-frame");
    expect(screen.getByRole("separator", { name: "Resize panes" })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it("clears a saved main plugin mount gracefully when it is no longer installed", async () => {
    stubPluginsFetch(Promise.resolve({ plugins: [] }));
    const save = vi.fn(async () => null);
    await renderShell({
      values: { "ui.main_plugin": "removed-plugin.view" },
      save,
    });

    await waitFor(() => expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "" } }));
    expect(screen.queryByTestId("plugin-frame")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("prunes an open plugin pane from the layout when its plugin is no longer installed", async () => {
    stubPluginsFetch(Promise.resolve({ plugins: [] }));
    const save = vi.fn(async () => null);
    const room = await renderShell({
      values: { "ui.main_plugin": "removed-plugin.view" },
      save,
    });
    act(() => room.show(videos, "a-open"));
    await screen.findByText("viewer");
    act(() =>
      room.publish({
        ...room.presenter,
        layout: {
          type: "split",
          axis: "row",
          share: 5000,
          first: { type: "pane", viewer: 1 },
          second: { type: "plugin", view: "removed-plugin.view" },
        },
      }),
    );

    await waitFor(() => expect(room.presenter.layout).toEqual({ type: "pane", viewer: 1 }));
    expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "" } });
  });

  it("preserves an open plugin pane when an installed plugin temporarily fails to load", async () => {
    stubPluginsFetch(
      Promise.resolve({
        plugins: [
          {
            source: { kind: "installed", manifest: "/p/ax-devil-plugin.json", folder: "/p" },
            status: { state: "failed", reason: "unexpected EOF" },
          },
        ],
      }),
    );
    const save = vi.fn(async () => null);
    const room = await renderShell({
      values: { "ui.main_plugin": "room-viewer.map" },
      save,
    });
    act(() => room.show(videos, "a-open"));
    await screen.findByText("viewer");
    const splitLayout = {
      type: "split" as const,
      axis: "row" as const,
      share: 5000,
      first: { type: "pane" as const, viewer: 1 },
      second: { type: "plugin" as const, view: "room-viewer.map" },
    };
    act(() => room.publish({ ...room.presenter, layout: splitLayout }));

    await act(async () => {});
    expect(room.presenter.layout).toEqual(splitLayout);
    expect(save).not.toHaveBeenCalled();
  });

  it("does not restore or overwrite the persisted main plugin in a guest session", async () => {
    stubPluginsFetch(Promise.resolve(MAP_PLUGINS));
    registerMapMount();
    const save = vi.fn(async () => null);
    await renderShell({
      access: { owner: false, fullAccess: false },
      values: { "ui.main_plugin": "room-viewer.map" },
      save,
    });

    expect(screen.queryByTestId("plugin-frame")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
});
