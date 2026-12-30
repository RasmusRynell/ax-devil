// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import feed from "../../../fixtures/catalog-export/http-feed.json";
import { choicesOf } from "../export/lanes";
import { catalogDocument } from "../stream/fakeData";
import { flush, opened, setup, type OpenedMessage } from "../playback/fakePlayback";
import { READY } from "../inspect/fakeFileAnswer";
import { LANE_SETTINGS } from "./fakeOpened";
import { judgedRevision } from "./lanes";
import { laneNotices } from "./laneNotices";
import type { ClientMessage, LaneInfo } from "../stream/protocol";

afterEach(() => vi.unstubAllGlobals());
const TWO_LANES: LaneInfo[] = [
  { label: "DPM", slot: "DPM", source: 0 },
  { label: "GT", slot: "GT", source: 1 },
];
const policies = (sent: ClientMessage[]) => sent.filter((message) => message.type === "LanePolicy");

async function withCatalogs(count: number) {
  const ids = Array.from({ length: count }, (_, n) =>
    n === 1 ? LANE_SETTINGS.catalog : `user:${n}.json`,
  );
  const viewer = await setup(undefined, {
    lanes: ids.map((catalog) => ({ ...LANE_SETTINGS, catalog })),
  });
  const slots = ids.map((label, source) => ({ label, slot: label, source }));
  const open = () => {
    viewer.server.open(10, slots);
    slots.forEach((_, lane) => viewer.server.status(lane, READY));
  };
  open();
  viewer.server.say({
    type: "Catalogs",
    catalogs: ids.map((id) => ({ id, name: id, description: "" })),
  });
  // Distinct documents in delivery order, with the feed's 16-document eviction notices.
  const deliver = (documents = ids) =>
    documents.forEach((id, n) =>
      viewer.server.say({
        ...feed.initial,
        type: "Catalog",
        id,
        revision: n + 1,
        evicted: n >= 16 ? { id: documents[n - 16], revision: n - 15 } : undefined,
      }),
    );
  const requests = () => viewer.sent.filter((message) => message.type === "Catalog");
  return { ...viewer, ids, requests, open, deliver };
}

describe("catalog actions", () => {
  it("gives the other lanes a lane's settings but its visibility, as one policy each", async () => {
    const { stream, server, sent } = await setup();
    server.open(10, TWO_LANES);
    server.catalog();
    const id = "user:night.json";
    stream.setLane(0, { catalog: id });
    server.catalog(id, catalogDocument(), 2);
    stream.setLane(1, { visible: false });
    stream.setLane(0, { sticky: { enabled: true, timeout_ms: 500, opacity: 0.5 }, theme: "dusk" });
    const before = policies(sent).length;
    vi.stubGlobal("window", { sessionStorage: { getItem: () => null } });
    const unchanged = stream.laneSettings();
    vi.stubGlobal("fetch", async () => Response.json({ revision: 5, document: "{}" }));
    await stream.applyToAll(0);
    expect(stream.laneSettings()).toEqual(unchanged);
    expect(laneNotices(stream.getSnapshot().lanes[0])).toHaveLength(1);
    server.catalog(id, catalogDocument(), 6);
    expect(laneNotices(stream.getSnapshot().lanes[0])).toEqual([]);
    vi.stubGlobal("fetch", async () => Response.json({ revision: 7, document: "{}" }));
    await stream.applyToAll(0);
    expect(laneNotices(stream.getSnapshot().lanes[0])).toHaveLength(1);
    stream.setLane(0, { catalog: "built-in:tracking" });
    server.catalog("built-in:tracking", catalogDocument("tracking"));
    expect(laneNotices(stream.getSnapshot().lanes[0])).toEqual([]);
    stream.setLane(0, { catalog: id });
    server.catalog(id, catalogDocument(), 8);
    let finish!: (value: Response) => void;
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const stale = stream.applyToAll(0);
    server.catalog(id, "{}", 10);
    finish(Response.json({ revision: 9, document: catalogDocument() }));
    await stale;
    expect(stream.laneSettings()).toEqual(unchanged);
    expect(stream.getSnapshot().lanes[0].catalogProblem).toBeTruthy();
    server.catalog(id, catalogDocument(), 11);
    const pending = stream.applyToAll(0);
    stream.setLane(1, { theme: "newer" });
    finish(Response.json({ revision: 11, document: catalogDocument() }));
    await pending;
    expect(stream.laneSettings()[1].theme).toBe("newer");
    vi.stubGlobal("fetch", async () =>
      Response.json({ revision: 11, document: catalogDocument() }),
    );
    await stream.applyToAll(0);
    expect(policies(sent).slice(before)).toMatchObject([
      { lane: 1, subscribed: false, policy: { sticky: { enabled: true, timeout_ms: 500 } } },
    ]);
    expect(stream.laneSettings()[1]).toMatchObject({ theme: "dusk", visible: false });
    expect(stream.getSnapshot().lanes[1].settings.sticky.opacity).toBe(0.5);
  });

  it("exports the drawing the real feed retained when an HTTP-validated edit is coalesced away", async () => {
    const { stream, server, drawn, refresh } = await setup();
    server.open(10, TWO_LANES);
    server.status(0, READY);
    stream.setLane(0, { catalog: feed.initial.id });
    server.catalog(feed.initial.id, feed.initial.document, feed.initial.revision);
    server.window(0, 9);
    server.map({ cells: [0] });
    server.sample();
    server.frames(0);
    refresh();
    const drawing = () => drawn.at(-1)?.lanes[0]?.catalog.name;
    vi.stubGlobal("window", { sessionStorage: { getItem: () => null } });
    vi.stubGlobal("fetch", async () => Response.json(feed.http));
    await stream.applyToAll(0);
    expect(stream.laneSettings()[1].catalog).toBe(feed.initial.id);
    expect(drawing()).toBe("Original");
    server.catalog(feed.broken.id, feed.broken.document, feed.broken.revision);
    expect(drawing()).toBe("Original");
    expect(laneNotices(stream.getSnapshot().lanes[0])).toHaveLength(1);
    const choice = () => choicesOf(stream.getSnapshot().lanes)[0];
    expect(choice().wire?.catalog).toEqual({
      id: feed.initial.id,
      revision: feed.initial.revision,
    });
    expect(feed.retained).toContain(choice().wire?.catalog.revision);
    expect(feed.retained).not.toContain(feed.http.revision);
    // The old text eventually expires. The display survives until a valid edit can be exported again.
    server.say({ ...feed.expired, type: "Catalog" });
    expect(drawing()).toBe("Original");
    expect(choice()).toMatchObject({ wire: null, cold: "failed" });
    server.catalog(feed.initial.id, catalogDocument("tracking"), 19);
    expect(drawing()).toBe("Tracking");
    expect(choice().wire?.catalog.revision).toBe(19);
  });

  it("exports plain video even when the personal catalog has stopped compiling", async () => {
    const id = "user:broken.json";
    const { stream, server } = await setup(undefined, { defaultCatalog: () => id });
    server.say({
      ...(opened() as OpenedMessage),
      catalogs: [
        { id: "built-in:standard", name: "Standard", description: "" },
        { id, name: "Broken", description: "" },
      ],
    });
    server.timeline();
    server.catalog();
    const [plain] = choicesOf(stream.getSnapshot().lanes);
    expect(plain.wire?.catalog).toEqual({ id: "built-in:standard", revision: 1 });
    const next = await setup(undefined, { lanes: stream.laneSettings() });
    next.server.open(10, TWO_LANES);
    next.server.catalog(id, feed.broken.document, 2);
    expect(next.stream.getSnapshot().lanes[0]).toMatchObject({
      settings: { catalog: id },
      catalogProblem: expect.any(String),
    });
  });

  it("keeps catalog actions available and reacquires visible drawings when the selection fits", async () => {
    const { stream, server, requests, ids, deliver } = await withCatalogs(17);
    const id = ids[0];
    const revision = 1;
    deliver();
    const current = () => choicesOf(stream.getSnapshot().lanes)[0];
    const asks = () => requests().filter((m) => m.id === id);
    expect(asks()).toHaveLength(1);
    expect(current()).toMatchObject({ wire: null, cold: "evicted" });
    const { lanes, catalogs } = stream.getSnapshot();
    expect(judgedRevision(lanes[0], catalogs)).toBe(revision);
    stream.setLane(16, { visible: false });
    expect(asks()).toHaveLength(2);
    expect(current().wire).toBeNull();
    vi.stubGlobal("window", { sessionStorage: { getItem: () => null } });
    vi.stubGlobal("fetch", async () =>
      Response.json({ revision, document: feed.initial.document }),
    );
    await stream.applyToAll(0);
    expect(stream.laneSettings()[1].catalog).toBe(id);
    expect(asks().at(-1)?.replace).toBe(ids[16]);
    server.say({ ...feed.initial, type: "Catalog", id, evicted: { id: ids[16], revision: 17 } });
    expect(current().wire?.catalog).toEqual({ id, revision });
    expect(asks()).toHaveLength(2);
  });

  it.each([16, 64])(
    "replaces the newest of %i selections without displacing other visible drawings",
    async (count) => {
      const { stream, server, requests, ids, deliver } = await withCatalogs(count);
      deliver();
      const next = "user:replacement.json";
      stream.setLane(count - 1, { catalog: next });
      // At capacity every new text displaces the named document or the oldest retained one.
      const old = requests()[count].replace ?? ids[count - 16];
      server.say({
        ...feed.initial,
        type: "Catalog",
        id: next,
        revision: count + 1,
        evicted: { id: old, revision: ids.indexOf(old) + 1 },
      });
      expect(requests().slice(count)).toEqual([
        { type: "Catalog", id: next, replace: ids[count - 1] },
      ]);
      expect(
        choicesOf(stream.getSnapshot().lanes)
          .slice(-16)
          .map((c) => c.wire?.catalog.id),
      ).toEqual([...ids.slice(-16, -1), next]);
    },
  );

  it("lets ready lanes export after reconnect even when a 65th catalog cannot be followed", async () => {
    const { stream, server, ids, requests, open, retries, deliver } = await withCatalogs(65);
    server.catalog(ids[0], feed.initial.document, 1);
    const choices = () => choicesOf(stream.getSnapshot().lanes);
    expect(choices()[0].wire?.catalog.id).toBe(ids[0]);
    const before = requests().length;
    server.drop();
    retries[0].run();
    await flush();
    open();
    const resumed = requests()
      .slice(before)
      .map((m) => m.id);
    expect(resumed).toEqual(ids.slice(1));
    deliver(resumed);
    expect(choices().filter((c) => c.cold === "loading")).toEqual([]);
    expect(choices().filter((c) => c.wire)).toHaveLength(16);
    expect(requests()).toHaveLength(before + 64);
    stream.setLane(1, { visible: false });
    expect(requests().slice(before + 64)).toEqual([
      { type: "Catalog", id: ids[0], replace: ids[1] },
    ]);
    server.say({
      ...feed.initial,
      type: "Catalog",
      id: ids[0],
      revision: 65,
      evicted: { id: ids[49], revision: 49 },
    });
    expect(choices()[0].wire?.catalog.id).toBe(ids[0]);
  });

  it("expires Apply refusals on recovery, selection, dismissal and lane replacement without clearing backend errors", async () => {
    const { stream, server } = await setup();
    server.open(10, TWO_LANES);
    const id = "user:night.json";
    stream.setLane(0, { catalog: id });
    server.catalog(id, catalogDocument(), 2);
    server.say({ type: "LaneProblem", lane: 0, reason: "Backend error" });
    vi.stubGlobal("window", { sessionStorage: { getItem: () => null } });
    const refused = async () =>
      Response.json(
        { code: "CatalogInvalid", params: {}, reason: "Reload refused" },
        { status: 400 },
      );
    vi.stubGlobal("fetch", refused);
    const refusal = () => stream.getSnapshot().lanes[0].catalogActionProblem;
    const backend = () => expect(stream.getSnapshot().lanes[0].problem).toBe("Backend error");
    await stream.applyToAll(0);
    expect(laneNotices(stream.getSnapshot().lanes[0])).toEqual([
      { problem: "Backend error" },
      { problem: "Could not apply the catalog to all lanes", reasons: ["Reload refused"] },
    ]);
    stream.dismissCatalogAction(0);
    expect(refusal()).toBeUndefined();
    backend();
    await stream.applyToAll(0);
    server.catalog(id, catalogDocument("classic"), 3);
    expect(refusal()).toBeUndefined();
    backend();
    vi.stubGlobal("fetch", async () =>
      Response.json({ revision: 3, document: catalogDocument("classic") }),
    );
    await stream.applyToAll(0);
    backend();
    vi.stubGlobal("fetch", refused);
    await stream.applyToAll(0);
    stream.setLane(0, { catalog: "built-in:tracking" });
    expect(refusal()).toBeUndefined();
    backend();
    server.catalog("built-in:tracking", catalogDocument("tracking"));
    await stream.applyToAll(0);
    server.open(10, [{ label: "New lane", slot: "New lane", source: 2 }]);
    expect(refusal()).toBeUndefined();
  });
});
