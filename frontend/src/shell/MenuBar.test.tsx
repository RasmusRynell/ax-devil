import { it, vi } from "vite-plus/test";
import { render, screen } from "@testing-library/react";
import { FakeSettings } from "../client/fakeSettings";
import type { PluginInfo } from "../generated/api";
import { AccessContext } from "../client/access";
import { PluginViewsProvider } from "../plugins/listing";
import { SessionProvider } from "../session/session";
import { MenuBar } from "./MenuBar";
import { installFakeSession } from "./shellHarness";

installFakeSession();

const failedPlugin = (folder: string): PluginInfo => ({
  source: { kind: "installed", manifest: `${folder}/ax-devil-plugin.json`, folder },
  status: { state: "failed", reason: "broken" },
});

it("flags Plugins with how many plugins failed to load", async () => {
  const loaded: PluginInfo = {
    source: { kind: "built_in" },
    status: {
      state: "loaded",
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      rows: [],
      readers: [],
      commands: [],
      settings: [],
      values: {},
    },
  };
  vi.stubGlobal("fetch", async () =>
    Response.json({ plugins: [failedPlugin("/p/a"), loaded, failedPlugin("/p/b")] }),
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
