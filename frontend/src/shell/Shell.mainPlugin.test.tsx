import { describe, expect, it, vi } from "vite-plus/test";
import { act, createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { PluginsInfo } from "../generated/api";
import { installFakeFullscreen } from "../client/fakeFullscreen";
import { pluginRegistry } from "../plugins/registry";
import { scenario } from "../session/fakeScenario";
import { FakeSocket } from "../session/fakeSession";
import { installFakeSession, renderShell, showShell } from "./shellHarness";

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

function registerMapMount(plugin: string, onMount?: () => void) {
  return pluginRegistry.addMain(plugin, {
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
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => (url.endsWith("/api/workspaces/recent") ? [] : {}),
    });
  });
}

installFakeSession({
  beforeEach: () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
    } as DOMRect);
  },
  afterEach: () => {
    pluginRegistry.reset();
    vi.restoreAllMocks();
  },
});

it("runs a saved plugin action once and reports when the plugin disappears", async () => {
  const run = vi.fn();
  const remove = pluginRegistry.addCommand("room-viewer", { id: "reset", title: "Reset", run });
  const favorite = {
    id: "map",
    name: "Reset map",
    launch: { type: "plugin", command: "room-viewer.reset", lanes: {}, options: {} },
  };
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url === "/api/plugins" ? MAP_PLUGINS : url === "/api/favorites" ? [favorite] : [],
    ),
  );
  await renderShell();
  const favorites = async () => {
    fireEvent.click(await screen.findByRole("menuitem", { name: "File" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Favorites" }));
  };
  await favorites();
  const row = await screen.findByRole("treeitem", { name: /Reset map/ });
  fireEvent.click(row, { detail: 1 });
  fireEvent.click(row, { detail: 2 });
  fireEvent.doubleClick(row);
  await act(async () => remove());
  await favorites();
  fireEvent.click(await screen.findByRole("treeitem", { name: /Reset map/ }));
  await screen.findByText(/Plugin action unavailable/);
  expect(run).toHaveBeenCalledTimes(1);
});

describe("main plugin pane", () => {
  async function mapOption(checked: boolean) {
    fireEvent.click(await screen.findByRole("menuitem", { name: "Plugins" }));
    return screen.findByRole("menuitemcheckbox", { name: "Room 3D Map", checked });
  }

  it("opens as a resizable, draggable split pane alongside viewers and persists open/close", async () => {
    stubPluginsFetch(Promise.resolve(MAP_PLUGINS));
    let mounts = 0;
    registerMapMount("room-viewer", () => {
      mounts += 1;
    });
    const save = vi.fn(async () => null);
    const room = await renderShell({ save });
    act(() => room.show(videos, "a-open"));

    fireEvent.click(await mapOption(false));
    await screen.findByTestId("plugin-frame");
    fireEvent.keyDown(await mapOption(true), { key: "Escape" });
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
    fireEvent.keyDown(await mapOption(false), { key: "Escape" });
    expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "" } });
  });

  it("waits for both the plugin listing and its frontend mount before restoring a saved pane", async () => {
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

    await act(async () => resolvePlugins(MAP_PLUGINS));
    expect(screen.queryByTestId("plugin-frame")).toBeNull();
    expect(save).not.toHaveBeenCalled();

    act(() => {
      registerMapMount("room-viewer");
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

  it.each(["removed", "failed"] as const)(
    "prunes an open pane only for a removed plugin: %s",
    async (state) => {
      const failed: PluginsInfo["plugins"][number] = {
        source: { kind: "installed", manifest: "/p/ax-devil-plugin.json", folder: "/p" },
        status: { state: "failed", reason: "unexpected EOF" },
      };
      stubPluginsFetch(Promise.resolve({ plugins: state === "failed" ? [failed] : [] }));
      const save = vi.fn(async () => null);
      const room = await renderShell({
        values: { "ui.main_plugin": "room-viewer.map" },
        save,
      });
      act(() => room.show(videos, "a-open"));
      await screen.findByText("viewer");
      // The shell sends layout changes on the next frame. Finish opening before another seat publishes.
      const flushView = () =>
        act(async () => {
          await new Promise<number>((resolve) => requestAnimationFrame(resolve));
        });
      await flushView();
      const splitLayout = {
        type: "split" as const,
        axis: "row" as const,
        share: 5000,
        first: { type: "pane" as const, viewer: 1 },
        second: { type: "plugin" as const, view: "room-viewer.map" },
      };
      act(() => room.publish({ ...room.presenter, layout: splitLayout }));

      await flushView();
      if (state === "removed") {
        expect(room.presenter.layout).toEqual({ type: "pane", viewer: 1 });
        expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "" } });
      } else {
        expect(room.presenter.layout).toEqual(splitLayout);
        expect(save).not.toHaveBeenCalled();
      }
    },
  );

  it("lets a Guest explore a plugin without restoring or changing the Owner's preference", async () => {
    const room = FakeSocket.host("explore");
    room.pluginViews = true;
    room.show(scenario("empty"), "plugin-views");
    registerMapMount("demo");
    const save = vi.fn(async () => null);
    await showShell({
      guestOf: room,
      values: { "ui.main_plugin": "demo.map" },
      save,
    });

    const button = await mapOption(false);
    expect(screen.queryByTestId("plugin-frame")).toBeNull();
    fireEvent.click(button);
    await screen.findByTestId("plugin-frame");
    fireEvent.click(screen.getByRole("button", { name: "Close this pane" }));
    await waitFor(() => expect(screen.queryByTestId("plugin-frame")).toBeNull());
    expect(save).not.toHaveBeenCalled();
  });
});
