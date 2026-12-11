import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { PluginsInfo } from "../generated/api";
import { installFakeFullscreen } from "../client/fakeFullscreen";
import { pluginRegistry } from "../plugins/registry";
import { scenario } from "../session/fakeScenario";
import { FakeSocket } from "../session/fakeSession";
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

function registerMapMount() {
  return pluginRegistry.addMain("room-viewer", {
    id: "map",
    title: "Room 3D Map",
    icon: "map",
    render(el) {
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

beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));

afterEach(() => {
  cleanup();
  pluginRegistry.reset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  FakeSocket.reset();
});

describe("main plugin persistence", () => {
  it("persists opening, split toggling, and closing a main plugin mount", async () => {
    stubPluginsFetch(Promise.resolve(MAP_PLUGINS));
    registerMapMount();
    const save = vi.fn(async () => null);
    const room = await renderShell({ save });
    act(() => room.show(videos, "a-open"));

    const activity = await screen.findByRole("button", { name: "Room 3D Map" });
    fireEvent.click(activity);
    await screen.findByTestId("plugin-frame");
    expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "room-viewer.map" } });

    fireEvent.click(screen.getByRole("button", { name: "Full" }));
    expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin_split": false } });
    expect(screen.getByRole("button", { name: "Split" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close Room 3D Map" }));
    await waitFor(() => expect(screen.queryByTestId("plugin-frame")).toBeNull());
    expect(save).toHaveBeenCalledWith({ set: { "ui.main_plugin": "" } });
  });

  it("waits for async plugin listing before restoring saved main plugin and split state", async () => {
    let resolvePlugins!: (info: PluginsInfo) => void;
    stubPluginsFetch(
      new Promise<PluginsInfo>((resolve) => {
        resolvePlugins = resolve;
      }),
    );
    const save = vi.fn(async () => null);
    const room = await renderShell({
      values: { "ui.main_plugin": "room-viewer.map", "ui.main_plugin_split": false },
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
    // Saved `split: false` is restored, so the toggle offers switching back to Split.
    expect(screen.getByRole("button", { name: "Split" })).toBeTruthy();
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
