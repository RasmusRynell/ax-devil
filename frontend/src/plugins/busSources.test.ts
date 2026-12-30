import { expect, it, vi } from "vite-plus/test";
import { entriesOf, scenario } from "../session/fakeScenario";
import { registerSceneSource } from "../viewer/sceneSources";
import { fetchSourceSnapshot } from "./busSources";

it("requests snapshots in the current session for a playlist entry or live stream", async () => {
  const doc = scenario("playlist").doc();
  const items = doc.workspace.items;
  const item = items[0].id;
  const [first, second] = entriesOf(doc);
  const session = "sess-1";
  const queries: Record<string, string>[] = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : input;
    queries.push(Object.fromEntries(new URL(url, location.href).searchParams));
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
  });
  const snapshot = () =>
    fetchSourceSnapshot(items, session, item, undefined, new AbortController().signal);
  try {
    const unregister = registerSceneSource({
      viewer: 1,
      item,
      entry: second.id,
      lanes: () => [],
      shownBySlot: () => undefined,
      subscribeShown: () => () => {},
    });
    try {
      await snapshot();
    } finally {
      unregister();
    }
    await snapshot();
    const live = scenario("streams");
    await fetchSourceSnapshot(
      live.doc("lobby-open").workspace.items,
      session,
      live.ids.lobby,
      undefined,
      new AbortController().signal,
    );
    expect(queries).toEqual([
      { session, entry: second.id },
      { session, entry: first.id },
      { session, entry: live.ids.lobby },
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});
