import { expect, it, vi } from "vite-plus/test";
import { fireEvent, render, screen } from "@testing-library/react";
import { FakeSettings } from "../client/fakeSettings";
import type { PluginsInfo } from "../generated/api";
import { AccessContext } from "../client/access";
import { PluginViewsProvider } from "../plugins/listing";
import { SessionProvider } from "../session/session";
import { MenuBar } from "./MenuBar";
import { installFakeSession } from "./shellHarness";

installFakeSession();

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
    <AccessContext value={{ owner: true }}>
      <FakeSettings>
        <SessionProvider>
          <PluginViewsProvider>
            <MenuBar
              checked={new Set()}
              wired={new Set(["plugins"])}
              activeMain={new Set()}
              onMain={() => {}}
              onSelect={() => {}}
            />
          </PluginViewsProvider>
        </SessionProvider>
      </FakeSettings>
    </AccessContext>,
  );
  await screen.findByRole("menuitem", { name: /Plugins.*2 failed to load/ });
});

it("lists main-area plugin mounts and checks the ones open in the layout", async () => {
  const { pluginRegistry } = await import("../plugins/registry");
  const unregister = pluginRegistry.addMain("room-viewer", {
    id: "map",
    title: "Room 3D Map",
    icon: "layers",
    render: () => {},
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ plugins: [] }) })),
  );
  const selected: string[] = [];
  try {
    render(
      <AccessContext value={{ owner: true }}>
        <FakeSettings>
          <SessionProvider>
            <PluginViewsProvider>
              <MenuBar
                checked={new Set()}
                wired={new Set()}
                onSelect={() => {}}
                activeMain={new Set(["room-viewer.map"])}
                onMain={(id) => selected.push(id)}
              />
            </PluginViewsProvider>
          </SessionProvider>
        </FakeSettings>
      </AccessContext>,
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Plugins" }));
    const button = screen.getByRole("menuitemcheckbox", { name: "Room 3D Map" });
    expect(button.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(button);
    expect(selected).toEqual(["room-viewer.map"]);
  } finally {
    unregister();
  }
});
