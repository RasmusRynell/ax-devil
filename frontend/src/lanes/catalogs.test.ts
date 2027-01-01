// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import feed from "../../../fixtures/catalogs/lend-feed.json";
import { LaneCatalogs } from "./laneCatalog";
import { Catalogs } from "./catalogs";
import { catalogDocument } from "../stream/fakeData";

afterEach(() => vi.unstubAllGlobals());

function held() {
  const asked: string[] = [];
  return { asked, catalogs: new Catalogs((id) => asked.push(id)) };
}
const BROKEN = '{"schema": 4}';

describe("catalogs", () => {
  it("asks for a catalog once and compiles what the backend answers", () => {
    const { asked, catalogs } = held();
    expect(catalogs.get("built-in:standard")).toEqual({ state: "loading" });
    catalogs.get("built-in:standard");
    expect(asked).toEqual(["built-in:standard"]);
    expect(catalogs.receive("built-in:standard", 1, catalogDocument(), null)).toBe(true);
    expect(catalogs.get("built-in:standard")).toMatchObject({ state: "ready" });
    // An answer to a catalog nobody asked for, or the same answer again, changes nothing.
    expect(catalogs.receive("user:other.json", 1, catalogDocument(), null)).toBe(false);
    expect(catalogs.receive("built-in:standard", 1, catalogDocument(), null)).toBe(false);
  });

  it("reconciles deferred reloads and pushes without rolling back a connection or a newer action", async () => {
    vi.stubGlobal("window", { sessionStorage: { getItem: () => null } });
    for (const httpFirst of [false, true]) {
      const { catalogs } = held();
      const id = "user:a.json";
      catalogs.get(id);
      catalogs.receive(id, 1, catalogDocument());
      let reply!: (response: Response) => void;
      vi.stubGlobal(
        "fetch",
        () =>
          new Promise<Response>((resolve) => {
            reply = resolve;
          }),
      );
      const pending = catalogs.validate(id, () => true);
      if (httpFirst) {
        reply(Response.json({ revision: 2, document: catalogDocument("tracking") }));
        expect(await pending).toBe(true);
        catalogs.receive(id, 3, BROKEN);
      } else {
        const rejected = expect(pending).rejects.toThrow();
        catalogs.receive(id, 3, BROKEN);
        reply(Response.json({ revision: 2, document: catalogDocument("tracking") }));
        await rejected;
      }
      expect(catalogs.get(id)).toMatchObject({ problem: expect.any(String) });
      expect(catalogs.compiledRevision(id)).toBe(1);
      // A superseded action cannot even install a newer valid document.
      const superseded = catalogs.validate(id, () => false);
      reply(Response.json({ revision: 5, document: catalogDocument() }));
      expect(await superseded).toBe(false);
      expect(catalogs.get(id)).toMatchObject({ problem: expect.any(String) });
      const newerValid = catalogs.validate(id, () => true);
      catalogs.receive(id, 7, catalogDocument("classic"));
      reply(Response.json({ revision: 6, document: catalogDocument("tracking") }));
      expect(await newerValid).toBe(true);
      expect(catalogs.get(id)).toMatchObject({ catalog: { name: "Classic" } });
      // Reopening admits lower revisions, but invalidates old HTTP replies.
      const oldConnection = catalogs.validate(id, () => true);
      catalogs.open([]);
      catalogs.receive(id, 1, catalogDocument("classic"));
      reply(Response.json({ revision: 6, document: catalogDocument() }));
      expect(await oldConnection).toBe(false);
      expect(catalogs.get(id)).toMatchObject({ catalog: { name: "Classic" } });
      const validation = catalogs.validate(id, () => true);
      reply(Response.json({ revision: 8, document: catalogDocument("tracking") }));
      expect(await validation).toBe(true);
      expect(catalogs.compiledRevision(id)).toBe(1);
      // Identical text/revision from the feed must still promote the compile: it is now retained for export.
      catalogs.receive(id, 8, catalogDocument("tracking"));
      expect(catalogs.compiledRevision(id)).toBe(8);
      expect(catalogs.get(id)).toMatchObject({ catalog: { name: "Tracking" } });
      const deleted = catalogs.validate(id, () => true);
      catalogs.receive(id, 10, null);
      reply(Response.json({ revision: 9, document: catalogDocument() }));
      await expect(deleted).rejects.toThrow(`There is no catalog ${id}`);
      expect(catalogs.compiledRevision(id)).toBe(8);
    }
  });

  it("retains the drawing but reports withdrawal after the last Owner lend, then accepts restoration", () => {
    const { catalogs } = held();
    const lanes = new LaneCatalogs(catalogs, () => "built-in:standard");
    const id = feed.initial.id;
    catalogs.get(id);
    const receive = (reply: typeof feed.initial | typeof feed.withdrawn) =>
      catalogs.receive(reply.id, reply.revision, reply.document, reply.problem);
    receive(feed.initial);
    const drawing = lanes.resolve(0, id).catalog;
    expect(drawing).toBeDefined();
    receive(feed.oneOwner);
    expect(lanes.resolve(0, id).problem).toBeUndefined();
    receive(feed.withdrawn);
    expect(lanes.resolve(0, id)).toEqual({
      catalog: drawing,
      pending: false,
      problem: `There is no catalog ${id}`,
    });
    receive(feed.restored);
    expect(lanes.resolve(0, id).problem).toBeUndefined();
    expect(catalogs.compiledRevision(id)).toBe(feed.initial.revision);
  });

  it("keeps the last compile and says why when a newer document fails, has gone or cannot be served", () => {
    const { catalogs } = held();
    catalogs.get("user:a.json");
    catalogs.receive("user:a.json", 1, catalogDocument(), null);
    const good = catalogs.get("user:a.json");
    if (good.state !== "ready" || !good.catalog) throw new Error("no compile");

    catalogs.receive("user:a.json", 2, BROKEN, null);
    const failed = catalogs.get("user:a.json");
    expect(failed).toMatchObject({ state: "ready", catalog: good.catalog });
    expect(failed.state === "ready" && failed.problem).toMatch(/\(\d+:\d+\)/);

    catalogs.receive("user:a.json", 3, null, null);
    expect(catalogs.get("user:a.json")).toMatchObject({
      catalog: good.catalog,
      problem: "There is no catalog user:a.json",
    });
    catalogs.receive("user:a.json", 4, null, "The file is larger than 1 MiB");
    expect(catalogs.get("user:a.json")).toMatchObject({
      catalog: good.catalog,
      problem: "The file is larger than 1 MiB",
    });

    // An excessively nested condition also reports a diagnostic and leaves the drawing in place.
    const document = JSON.parse(catalogDocument());
    document.rules = [{ when: `${"(".repeat(1000)}true${")".repeat(1000)}`, set: {} }];
    catalogs.receive("user:a.json", 5, JSON.stringify(document));
    expect(catalogs.get("user:a.json")).toMatchObject({
      catalog: good.catalog,
      problem: expect.stringContaining("/rules/0/when"),
    });
    catalogs.receive("user:a.json", 6, catalogDocument());
    const mended = catalogs.get("user:a.json");
    expect(mended.state === "ready" && mended.problem).toBeUndefined();
  });

  it("keeps the revision it draws and exports from when the listing says the catalog is gone or failing", () => {
    const { catalogs } = held();
    const listed = { id: "user:a.json", name: "A", description: "" };
    catalogs.open([listed]);
    catalogs.get(listed.id);
    catalogs.receive(listed.id, 3, catalogDocument(), null);
    expect(catalogs.compiledRevision(listed.id)).toBe(3);
    catalogs.list([{ ...listed, problem: "not JSON" }]);
    expect(catalogs.compiledRevision(listed.id)).toBe(3);
    catalogs.list([]);
    expect(catalogs.compiledRevision(listed.id)).toBe(3);
  });

  it("keeps drawing across reconnects but exports only after the new feed confirms a valid document", () => {
    const { catalogs } = held();
    const id = "user:night.json";
    catalogs.get(id);
    catalogs.receive(id, 4, catalogDocument("classic"));
    catalogs.open([]);
    expect(catalogs.get(id)).toMatchObject({ catalog: { name: "Classic" } });
    expect(catalogs.compiledRevision(id)).toBeUndefined();
    catalogs.receive(id, 4, catalogDocument("classic"));
    expect(catalogs.compiledRevision(id)).toBe(4);
    catalogs.open([]);
    catalogs.receive(id, 4, BROKEN);
    expect(catalogs.get(id)).toMatchObject({
      catalog: { name: "Classic" },
      problem: expect.any(String),
    });
    expect(catalogs.compiledRevision(id)).toBeUndefined();
    catalogs.receive(id, 5, catalogDocument("tracking"));
    expect(catalogs.compiledRevision(id)).toBe(5);
  });

  it("keeps the fallback loading across a full selection change and returns its slot after delivery", () => {
    const { asked, catalogs } = held();
    let ids = Array.from({ length: 64 }, (_, n) => `user:${n}.json`);
    const fallback = "built-in:standard";
    const follow = () => catalogs.follow(ids, ids, fallback);
    follow();
    catalogs.get(fallback);
    follow();
    expect(asked).toEqual([...ids, fallback]);
    // All 64 selections change while the initial fallback request is still in the server's queue.
    ids = ids.map((_, n) => `user:new-${n}.json`);
    follow();
    expect(asked.at(-1)).toBe(fallback);
    catalogs.receive(fallback, 1, catalogDocument());
    follow();
    catalogs.receive(ids[0], 2, null);
    follow();
    expect(catalogs.get(fallback)).toMatchObject({ catalog: { name: "Standard" } });
    expect(asked.slice(65)).toEqual([...ids, fallback, ids[0]]);
  });
});
