import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { AccessContext } from "../client/access";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import type { PluginsInfo } from "../generated/api";
import { FakeSocket } from "../session/fakeSession";
import { SessionProvider } from "../session/session";
import { PluginHost, type PluginLoader } from "./host";
import { PluginViewsProvider } from "./listing";
import { PluginMountHost } from "./mounts";
import { pluginRegistry } from "./registry";
import type { PluginContext } from "./types";

function pluginsWith(frontend: string | undefined): PluginsInfo {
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
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/plugins")) {
      return Promise.resolve({ ok: true, status: 200, json: async () => info });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  });
}

function renderHost(loader: PluginLoader, owner = true) {
  return render(
    <AccessContext.Provider value={{ owner, fullAccess: owner }}>
      <FakeSettings state={DEFAULT_SETTINGS}>
        <SessionProvider>
          <PluginViewsProvider>
            <PluginHost loader={loader} />
          </PluginViewsProvider>
        </SessionProvider>
      </FakeSettings>
    </AccessContext.Provider>,
  );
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
        ctx.onDispose(disposed);
      },
    }));

    const view = renderHost(loader, true);
    await waitFor(() => {
      expect(pluginRegistry.getSnapshot().sidebar.map((m) => m.fullId)).toEqual(["demo.panel"]);
    });

    view.unmount();
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(pluginRegistry.getSnapshot().sidebar).toEqual([]);
  });

  it("does not activate for a Guest seat even when HTTP access is Owner", async () => {
    const room = FakeSocket.host("watch");
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    stubBackend(pluginsWith("/plugins/tok1/entry.js"));
    const loader: PluginLoader = vi.fn(async () => ({ activate: vi.fn() }));

    renderHost(loader, true);
    await waitFor(() => expect(FakeSocket.sockets.length).toBeGreaterThan(0));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loader).not.toHaveBeenCalled();
    expect(pluginRegistry.getSnapshot().sidebar).toEqual([]);
  });

  it("rolls back partial contributions and records the error when activate rejects", async () => {
    stubBackend(pluginsWith("/plugins/tok1/entry.js"));
    const disposed = vi.fn();
    const loader: PluginLoader = vi.fn(async () => ({
      async activate(ctx: PluginContext) {
        ctx.ui.mount("sidebar", { id: "partial", title: "Partial", render: () => {} });
        ctx.commands.register({ id: "cmd", title: "Cmd", run: () => {} });
        ctx.onDispose(disposed);
        throw new Error("boom during activate");
      },
    }));

    renderHost(loader, true);
    await waitFor(() => {
      expect(pluginRegistry.getSnapshot().errors.get("demo")).toBe("boom during activate");
    });
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(pluginRegistry.getSnapshot().sidebar).toEqual([]);
    expect(pluginRegistry.getSnapshot().commands).toEqual([]);
  });
});

describe("PluginMountHost", () => {
  it("recovers from a render error when a working render prop is provided", () => {
    const broken = () => {
      throw new Error("render failed");
    };
    const working = (el: HTMLElement) => {
      el.textContent = "recovered";
    };

    const { rerender } = render(<PluginMountHost name="demo.panel" render={broken} />);
    expect(screen.getByRole("alert").textContent).toContain("render failed");

    rerender(<PluginMountHost name="demo.panel" render={working} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("recovered")).toBeTruthy();
  });
});
