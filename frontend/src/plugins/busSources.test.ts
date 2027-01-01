import { expect, it, vi } from "vite-plus/test";
import type { LaneFrame } from "../lanes/contract";
import { syntheticSample } from "../present/fixtures";
import { entriesOf, scenario } from "../session/fakeScenario";
import { registerSceneSource, sceneSource, type SceneSource } from "../viewer/sceneSources";
import {
  fetchEntitySnapshot,
  fetchSourceSnapshot,
  listWorkspaceSources,
  watchSceneSources,
} from "./busSources";
import { pluginViewer } from "./viewer";

const doc = scenario("playlist").doc();
const items = doc.workspace.items;
const item = items[0].id;
const [first, second] = entriesOf(doc);

function source(viewer: number, entry: string): SceneSource {
  const snapshot = {
    playhead: 2,
    playing: false,
    shown: { sequenceId: 1, timestampUs: 40_000 },
    lanes: [{ slot: "gt", label: "Truth", internal: true }],
  };
  return {
    viewer,
    item,
    entry,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    shownBySlot: () => ({ columns: syntheticSample(viewer) }) as LaneFrame,
    subscribeShown: () => () => {},
  };
}

it("reports the presented picture through a handle that expires with its viewer", () => {
  const seek = vi.fn();
  const stop = vi.fn();
  const close = registerSceneSource({ ...source(1, first.id), seek, subscribe: () => stop });
  const open = sceneSource(1)!;
  const viewer = pluginViewer(open, open.signal);
  try {
    expect(viewer).not.toHaveProperty("stream");
    expect(viewer.snapshot()).toEqual({
      playhead: { viewer: 1, item, entry: first.id, frame: 1, timeUs: 40_000, playing: false },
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

it("keeps scene watches on their original viewer and entry", ({ onTestFinished }) => {
  const close = registerSceneSource(source(1, second.id));
  onTestFinished(close);
  onTestFinished(registerSceneSource(source(2, first.id)));
  const targets = listWorkspaceSources(items).map(({ viewer, item, entry }) => ({
    viewer: viewer!,
    item,
    entry,
    slot: "gt",
  }));
  const events: [number, string, number][] = [];
  onTestFinished(
    watchSceneSources(targets, (target, entities) =>
      events.push([target.viewer, target.entry, entities.length]),
    ),
  );
  close();
  onTestFinished(registerSceneSource(source(1, first.id)));
  expect(events).toEqual([
    [1, second.id, 1],
    [2, first.id, 2],
    [1, second.id, 0],
  ]);
});

it("requests snapshots in the current session and requires an unambiguous entry", async ({
  onTestFinished,
}) => {
  const session = "sess-1";
  const { signal } = new AbortController();
  const queries: Record<string, string>[] = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : input;
    queries.push(Object.fromEntries(new URL(url, location.href).searchParams));
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
  });
  const snapshot = () => fetchSourceSnapshot(items, session, item, undefined, signal);
  const close = registerSceneSource(source(1, second.id));
  onTestFinished(close);
  try {
    await snapshot();
    const other = registerSceneSource(source(2, first.id));
    onTestFinished(other);
    await expect(snapshot()).rejects.toMatchObject({ code: "invalid" });
    await fetchEntitySnapshot(items, session, item, first.id, "car", "gt", signal);
    close();
    other();
    await snapshot();
    const live = scenario("streams");
    await fetchSourceSnapshot(
      live.doc("lobby-open").workspace.items,
      session,
      live.ids.lobby,
      undefined,
      signal,
    );
    expect(queries).toEqual([
      { session, entry: second.id },
      { session, entry: first.id, entity: "car", slot: "gt" },
      { session, entry: first.id },
      { session, entry: live.ids.lobby },
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});
