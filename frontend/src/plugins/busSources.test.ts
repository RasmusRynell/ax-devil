import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ItemState } from "../generated/api";
import { registerSceneSource } from "../viewer/sceneSources";
import { fetchSourceSnapshot } from "./busSources";
import { addPluginStyleSheet, pluginRegistry, setPluginTokens } from "./registry";

afterEach(() => {
  pluginRegistry.reset();
});

describe("plugin sources and registry", () => {
  it("defaults playlist snapshots to the open viewer's entry before falling back to the first", async () => {
    const urls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } }),
      );
    });
    const items = [
      {
        id: "pl-1",
        label: "Runs",
        resolution: {
          status: "Resolved",
          content: {
            kind: "Playlist",
            entries: [{ id: "e1" }, { id: "e2" }],
          },
        },
      },
    ] as unknown as ItemState[];

    try {
      const unregister = registerSceneSource({
        viewer: 1,
        item: "pl-1",
        entry: "e2",
        kind: "video",
        lanes: () => [],
        shownBySlot: () => undefined,
        subscribeShown: () => () => {},
      });
      try {
        await fetchSourceSnapshot(items, "sess-1", "pl-1", undefined, new AbortController().signal);
        expect(urls.at(-1)).toContain("entry=e2");
      } finally {
        unregister();
      }
      await fetchSourceSnapshot(items, "sess-1", "pl-1", undefined, new AbortController().signal);
      expect(urls.at(-1)).toContain("entry=e1");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("registers and disposes mounts, commands, stylesheets, and CSS tokens cleanly", () => {
    const disposeMain = pluginRegistry.addMain("acme", {
      id: "map",
      title: "3D Map",
      render: () => {},
    });
    const disposeAmbient = pluginRegistry.addAmbient("acme", {
      id: "snow",
      render: () => {},
    });
    const disposeCmd = pluginRegistry.addCommand("acme", {
      id: "toggle",
      title: "Toggle Snow",
      run: () => {},
    });

    expect(pluginRegistry.getSnapshot().main).toHaveLength(1);
    expect(pluginRegistry.getSnapshot().ambient).toHaveLength(1);
    expect(pluginRegistry.getSnapshot().commands).toHaveLength(1);

    document.documentElement.style.setProperty("--accent", "#123456");
    const restoreTokens = setPluginTokens({ "--accent": "#ff0000", "--holiday-glow": "1" });
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe("#ff0000");
    expect(document.documentElement.style.getPropertyValue("--holiday-glow")).toBe("1");

    const removeSheet = addPluginStyleSheet("acme", ".holiday { color: red; }");
    removeSheet();
    restoreTokens();
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe("#123456");
    expect(document.documentElement.style.getPropertyValue("--holiday-glow")).toBe("");
    document.documentElement.style.removeProperty("--accent");

    disposeMain();
    disposeAmbient();
    disposeCmd();
    expect(pluginRegistry.getSnapshot().main).toHaveLength(0);
    expect(pluginRegistry.getSnapshot().ambient).toHaveLength(0);
    expect(pluginRegistry.getSnapshot().commands).toHaveLength(0);
  });
});
