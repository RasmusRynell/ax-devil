import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ItemState } from "../generated/api";
import type { LaneFrame } from "../lanes/contract";
import { syntheticSample } from "../present/fixtures";
import { registerSceneSource, sceneSource, type SceneSource } from "../viewer/sceneSources";
import { fetchSourceSnapshot, listWorkspaceSources, watchSceneSources } from "./busSources";
import { pluginViewer } from "./viewer";
import { addPluginStyleSheet, pluginRegistry, setPluginTokens } from "./registry";

afterEach(() => {
  pluginRegistry.reset();
});

function source(viewer: number, entry: string): SceneSource {
  const snapshot = {
    playhead: 2,
    playing: false,
    shown: { sequenceId: 1, timestampUs: 40_000 },
    lanes: [{ slot: "gt", label: "Truth", internal: true }],
  };
  return {
    viewer,
    item: "pl-1",
    entry,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    shownBySlot: () => ({ columns: syntheticSample(viewer) }) as LaneFrame,
    subscribeShown: () => () => {},
  };
}

describe("plugin sources and registry", () => {
  it("reports the presented picture through a handle that expires with its viewer", () => {
    const seek = vi.fn();
    const stop = vi.fn();
    const close = registerSceneSource({ ...source(1, "e1"), seek, subscribe: () => stop });
    const open = sceneSource(1)!;
    const viewer = pluginViewer(open, open.signal);
    try {
      expect(viewer).not.toHaveProperty("stream");
      expect(viewer.snapshot()).toEqual({
        playhead: {
          viewer: 1,
          item: "pl-1",
          entry: "e1",
          frame: 1,
          timeUs: 40_000,
          playing: false,
        },
        lanes: [{ slot: "gt", label: "Truth" }],
      });
      viewer.onChange(() => {});
      viewer.seek?.(3);
      expect(seek).toHaveBeenCalledWith(3);
    } finally {
      close();
    }
    expect(stop).toHaveBeenCalledOnce();
    viewer.seek?.(4);
    expect(seek).toHaveBeenCalledOnce();
    expect(viewer.snapshot()).toBeNull();
  });
  it("keeps scene watches on their viewer and defaults snapshots only with an unambiguous entry", async () => {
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
      const unregister = registerSceneSource(source(1, "e2"));
      try {
        await fetchSourceSnapshot(items, "sess-1", "pl-1", undefined, new AbortController().signal);
        expect(urls.at(-1)).toContain("entry=e2");
        const close = registerSceneSource(source(2, "e1"));
        const targets = listWorkspaceSources(items).map(({ viewer, item, entry }) => ({
          viewer: viewer!,
          item,
          entry,
          slot: "gt",
        }));
        const events: [number, string, number][] = [];
        const stop = watchSceneSources(targets, (target, entities) =>
          events.push([target.viewer, target.entry, entities.length]),
        );
        try {
          await expect(
            fetchSourceSnapshot(items, "sess-1", "pl-1", undefined, new AbortController().signal),
          ).rejects.toMatchObject({ code: "invalid" });
          unregister();
          const switched = registerSceneSource(source(1, "e1"));
          switched();
          expect(events).toEqual([
            [1, "e2", 1],
            [2, "e1", 2],
            [1, "e2", 0],
          ]);
        } finally {
          stop();
          close();
        }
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
