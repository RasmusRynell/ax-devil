import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { cleanup, render, screen } from "@testing-library/react";
import { FakeSettings } from "../client/fakeSettings";
import type { PluginsInfo } from "../generated/api";
import { AccessContext } from "../client/access";
import { PluginViewsProvider } from "../plugins/listing";
import { FakeSocket } from "../session/fakeSession";
import { SessionProvider } from "../session/session";
import { ActivityBar } from "./ActivityBar";

beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
});

const failedPlugin = (folder: string): PluginsInfo["plugins"][number] => ({
  source: { kind: "installed", manifest: `${folder}/ax-devil-plugin.json`, folder },
  status: { state: "failed", reason: "broken" },
});

it("flags Plugins with how many plugins failed to load", async () => {
  const info: PluginsInfo = { plugins: [failedPlugin("/p/a"), failedPlugin("/p/b")] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, json: async () => info })),
  );
  render(
    <AccessContext value={{ owner: true, fullAccess: true }}>
      <FakeSettings>
        <SessionProvider>
          <PluginViewsProvider>
            <ActivityBar active={null} onSelect={() => {}} />
          </PluginViewsProvider>
        </SessionProvider>
      </FakeSettings>
    </AccessContext>,
  );
  await screen.findByRole("button", { name: "Plugins: 2 failed to load" });
  expect(screen.getByRole("button", { name: "Live" })).toBeTruthy();
});

it("lists main-area plugin views and reflects activeMain on aria-pressed", async () => {
  const info: PluginsInfo = {
    plugins: [
      {
        source: { kind: "installed", manifest: "/p/room/ax-devil-plugin.json", folder: "/p/room" },
        status: {
          state: "loaded",
          id: "room-viewer",
          name: "Room 3D Viewer",
          version: "0.1.0",
          rows: [],
          settings: [],
          values: {},
          views: [
            {
              id: "map",
              title: "Room 3D Map",
              icon: "layers",
              place: "main",
              url: "/api/plugins/room-viewer/views/map/index.html",
            },
          ],
          commands: [],
          readers: [],
        },
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, json: async () => info })),
  );
  const selected: string[] = [];
  render(
    <AccessContext value={{ owner: true, fullAccess: true }}>
      <FakeSettings>
        <SessionProvider>
          <PluginViewsProvider>
            <ActivityBar
              active={null}
              activeMain="room-viewer.map"
              onSelect={(item) => selected.push(`${item.opens}:${item.id}`)}
            />
          </PluginViewsProvider>
        </SessionProvider>
      </FakeSettings>
    </AccessContext>,
  );
  const button = await screen.findByRole("button", { name: "Room 3D Map" });
  expect(button.getAttribute("aria-pressed")).toBe("true");
  button.click();
  expect(selected).toEqual(["main:room-viewer.map"]);
});
