import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { AccessContext } from "../client/access";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import { ChangesProvider } from "../client/resource";
import type { PluginsInfo } from "../generated/api";
import { INITIAL_VIEW } from "../playback/view";
import { scenario } from "../session/fakeScenario";
import { FakeSocket, openJoinLink } from "../session/fakeSession";
import { SessionProvider, useSession } from "../session/session";
import { PluginHost, type PluginLoader } from "./host";
import { PluginViewsProvider, usePluginListing } from "./listing";
import { PluginMountHost, VideoPluginMountHost } from "./mounts";
import { pluginRegistry, setPluginTokens } from "./registry";
import type { MountContext, PluginContext, VideoMountContext } from "./types";

function pluginsWith(frontend: string): PluginsInfo {
  return {
    plugins: [
      {
        source: { kind: "built_in" },
        status: {
          state: "loaded",
          id: "demo",
          name: "Demo",
          version: "0.1.0",
          rows: [],
          readers: [],
          commands: [],
          frontend,
          settings: [],
          values: {},
        },
      },
    ],
  };
}

function stubBackend(info: PluginsInfo) {
  const list = vi.fn(async () => ({ ok: true, status: 200, json: async () => info }));
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url, location.href).pathname === "/api/plugins") return list();
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  });
  return list;
}

function renderHost(loader: PluginLoader, owner = true) {
  return renderHook(() => ({ seat: useSession().state, listing: usePluginListing() }), {
    wrapper: ({ children }) => (
      <AccessContext.Provider value={{ owner }}>
        <FakeSettings state={DEFAULT_SETTINGS}>
          <ChangesProvider>
            <SessionProvider>
              <PluginViewsProvider>
                <PluginHost loader={loader} />
                {children}
              </PluginViewsProvider>
            </SessionProvider>
          </ChangesProvider>
        </FakeSettings>
      </AccessContext.Provider>
    ),
  });
}

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  FakeSocket.reset();
  pluginRegistry.clearPlugin("demo");
  vi.unstubAllGlobals();
});

describe("PluginHost", () => {
  it("activates for an Owner seat and disposes cleanly on unmount", async () => {
    stubBackend(pluginsWith("/plugins/tok1/entry.js"));
    const disposed = vi.fn();
    const loader: PluginLoader = vi.fn(async () => ({
      activate(ctx: PluginContext) {
        ctx.ui.mount("sidebar", { id: "panel", title: "Panel", render: () => {} });
        ctx.styles.addSheet("body { --demo-active: yes; }");
        ctx.onDispose(disposed);
      },
    }));

    const activeStyle = () => getComputedStyle(document.body).getPropertyValue("--demo-active");
    const view = renderHost(loader);
    await waitFor(() => {
      expect(pluginRegistry.getSnapshot().sidebar.map((m) => m.fullId)).toEqual(["demo.panel"]);
    });

    expect(activeStyle()).toBe("yes");
    view.unmount();
    expect(activeStyle()).toBe("");
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(pluginRegistry.getSnapshot().sidebar).toEqual([]);
  });

  it("does not activate for a Guest seat even when HTTP access is Owner", async () => {
    const room = FakeSocket.host("watch");
    openJoinLink(room.link);
    stubBackend(pluginsWith("/plugins/tok1/entry.js"));
    const loader: PluginLoader = vi.fn(async () => ({ activate: vi.fn() }));

    const { result } = renderHost(loader);
    await waitFor(() => {
      expect(result.current.seat).toBe("guest");
      expect(result.current.listing.frontends).toHaveLength(1);
    });
    expect(loader).not.toHaveBeenCalled();
  });

  it("loads only the shared Guest views, read-only, across reload and revocation without a Doc edit", async () => {
    const room = FakeSocket.host("watch");
    openJoinLink(room.link);
    const list = stubBackend(pluginsWith("/plugins/owner/entry.js"));
    const activate = vi.fn((ctx: PluginContext) => {
      ctx.ui.mount("sidebar", { id: "panel", title: "Panel", render: () => {} });
      ctx.commands.register({ id: "cmd", title: "Cmd", run: () => {} });
    });
    const loader = vi.fn(async (_url: string) => ({ activate }));
    const project = (state: string, pluginViews: boolean) =>
      act(() => {
        room.pluginViews = pluginViews;
        FakeSocket.latest.emit({
          type: "doc",
          docRev: room.docRev,
          doc: scenario("empty").doc(state, "guest"),
        });
        room.share();
      });

    const { result } = renderHost(loader, false);
    await waitFor(() => expect(result.current.seat).toBe("guest"));
    expect(result.current.listing).toMatchObject({ frontends: [], commands: [], failed: 0 });
    expect(loader).not.toHaveBeenCalled();
    project("plugin-views", true);
    await waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
    const [guest] = activate.mock.calls[0];
    expect(pluginRegistry.getSnapshot().sidebar.map((m) => m.fullId)).toEqual(["demo.panel"]);
    expect(pluginRegistry.getSnapshot().commands).toEqual([]);
    expect(guest.readOnly).toBe(true);
    expect(guest.settings.get()).toEqual({ mode: "a" });
    await expect(guest.settings.set({ mode: "b" })).rejects.toThrow("shared guest session");
    await expect(guest.state.set({ k: 1 })).rejects.toThrow("shared guest session");
    await expect(guest.files.pick({ mode: "file" })).rejects.toThrow("shared guest session");

    project("plugin-reload", true);
    await waitFor(() => expect(activate).toHaveBeenCalledTimes(2));
    expect(loader).toHaveBeenLastCalledWith("/plugins/tok2/entry.js");
    expect(guest.signal.aborted).toBe(true);
    project("initial", false);
    expect(result.current.listing.frontends).toEqual([]);
    expect(pluginRegistry.getSnapshot().sidebar).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  it("rolls back a failed reload and retains its error when the old activation finishes", async () => {
    stubBackend(pluginsWith("/plugins/tok1/entry.js"));
    const disposed = vi.fn();
    let finish!: (dispose: () => void) => void;
    const loader: PluginLoader = async (url) => ({
      async activate(ctx) {
        if (url === "/plugins/tok1/entry.js")
          return new Promise<() => void>((resolve) => {
            finish = resolve;
          });
        ctx.ui.mount("sidebar", { id: "partial", title: "Partial", render: () => {} });
        ctx.commands.register({ id: "cmd", title: "Cmd", run: () => {} });
        ctx.onDispose(disposed);
        throw new Error("boom during activate");
      },
    });

    renderHost(loader);
    await waitFor(() => expect(finish).toBeDefined());
    stubBackend(pluginsWith("/plugins/tok2/entry.js"));
    act(() => FakeSocket.latest.emit({ type: "changed", topic: "plugins", revision: 2 }));
    await waitFor(() => {
      expect(pluginRegistry.getSnapshot().errors.get("demo")).toBe("boom during activate");
    });
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(pluginRegistry.getSnapshot().sidebar).toEqual([]);
    expect(pluginRegistry.getSnapshot().commands).toEqual([]);
    const lateDispose = vi.fn();
    await act(async () => finish(lateDispose));
    expect(lateDispose).toHaveBeenCalledOnce();
    expect(pluginRegistry.getSnapshot().errors.get("demo")).toBe("boom during activate");
  });
});

describe("PluginMountHost", () => {
  it("recovers from a render error when a working render prop is provided", () => {
    const aborted = vi.fn();
    const broken = (el: HTMLElement, ctx: MountContext) => {
      ctx.signal.addEventListener("abort", aborted);
      el.textContent = "partial";
      throw new Error("render failed");
    };
    const working = (el: HTMLElement) => {
      el.textContent = "recovered";
    };

    const { rerender } = render(<PluginMountHost name="demo.panel" render={broken} />);
    expect(screen.getByRole("alert").textContent).toContain("render failed");
    expect(aborted).toHaveBeenCalledOnce();
    expect(screen.queryByText("partial")).toBeNull();

    rerender(<PluginMountHost name="demo.panel" render={working} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("recovered")).toBeTruthy();
  });

  it("releases a failed video overlay and its picture listeners before the next resize", () => {
    const aborted = vi.fn();
    const resized = vi.fn();
    const detached = vi.fn();
    const viewer = {
      viewer: 1,
      item: "item",
      entry: "entry",
      getSnapshot: () => INITIAL_VIEW,
      shownBySlot: () => undefined,
      subscribe: () => detached,
      subscribeShown: () => () => {},
    };
    const broken = (el: HTMLElement, ctx: VideoMountContext) => {
      ctx.signal.addEventListener("abort", aborted);
      ctx.pictureRect.onChange(resized);
      ctx.viewer.onChange(() => {});
      ctx.setCapture(true);
      el.textContent = "partial";
      throw new Error("overlay failed");
    };
    const overlay = (width: number) => (
      <VideoPluginMountHost
        name="demo.overlay"
        render={broken}
        viewer={viewer}
        live={false}
        slot="main"
        pictureRect={{ x: 0, y: 0, width, height: 50 }}
      />
    );
    const { rerender } = render(overlay(100));
    expect(screen.getByRole("alert").textContent).toContain("overlay failed");
    expect(aborted).toHaveBeenCalledOnce();
    expect(detached).toHaveBeenCalledOnce();
    expect(screen.queryByText("partial")).toBeNull();
    rerender(overlay(200));
    expect(resized).not.toHaveBeenCalled();
  });
});

describe("setPluginTokens", () => {
  it("restores overlapping CSS token overrides independently of disposal order", () => {
    const root = document.documentElement.style;
    root.setProperty("--accent", "#111111");
    const disposeA = setPluginTokens({ "--accent": "#aa0000", "--holiday-glow": "1" });
    const disposeB = setPluginTokens({ "--accent": "#00bb00" });
    expect(root.getPropertyValue("--accent")).toBe("#00bb00");
    expect(root.getPropertyValue("--holiday-glow")).toBe("1");

    // Disposing A first must keep B's value intact.
    disposeA();
    expect(root.getPropertyValue("--accent")).toBe("#00bb00");
    expect(root.getPropertyValue("--holiday-glow")).toBe("");

    // Disposing B restores the original baseline, not A's defunct value.
    disposeB();
    expect(root.getPropertyValue("--accent")).toBe("#111111");
    root.removeProperty("--accent");
  });
});
