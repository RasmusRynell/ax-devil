// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { after, found, READY, readyLane, unavailable } from "./fakeFileAnswer";
import { basisOf, FileRequests, type Basis, type FileRequestsHost } from "./fileRequests";
import type { ClientMessage } from "../stream/protocol";

const FAILED = { state: "Failed", code: "Internal", params: {}, reason: "Disk full" } as const;
/** A debounced Events list whose page remembers the query and data revision it was answered for. */
function rig() {
  const lanes = readyLane();
  const sent: ClientMessage[] = [];
  const released: number[] = [];
  let ids = 0;
  const host: FileRequestsHost = {
    lanes,
    send: (message) => sent.push(message),
    after,
    owner: () => true,
    request: () => ++ids,
    changed: () => {},
    released: (lane) => released.push(lane),
  };
  const list = new FileRequests<"Events", string, Basis, { asked: string; data: number }>(
    {
      kind: "Events",
      shape: "list",
      basis: basisOf,
      message: (lane, request, kind) => ({
        type: "EventQuery",
        lane,
        request,
        query: { groups: [[{ path: "kind", op: "eq", value: kind, negated: false }]] },
        offset: 0,
        limit: 1,
        locate: null,
        frame: null,
      }),
      page: (_, asked, data) => ({ asked, data }),
    },
    host,
  );
  const rows = (request: number, over?: Parameters<typeof found>[2]) =>
    found(
      request,
      { kind: "Events", total: 0, matched: 0, offset: 0, rows: [], located: null, frame_row: null },
      over,
    );
  /** The id of the newest request sent. */
  const last = () => (sent.at(-1) as { request: number }).request;
  const wait = (ms = 150) => vi.advanceTimersByTime(ms);
  return { lanes, sent, released, list, rows, last, wait };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a list", () => {
  it("sends only the last of quick changes, at once when flushed", () => {
    const t = rig();
    t.list.want(0, "a");
    t.wait(100);
    t.list.want(0, "b");
    t.wait(149);
    expect(t.sent).toEqual([]);
    expect(t.list.view(0)).toEqual({ pending: true, page: null, unavailable: null });
    t.wait(1);
    expect(t.sent).toHaveLength(1);
    t.list.want(0, "c");
    t.list.flush(0);
    expect(t.sent.at(-1)).toMatchObject({ query: { groups: [[{ value: "c" }]] } });
    t.wait();
    expect(t.sent).toHaveLength(2);
  });

  it("keeps its page while a newer one is awaited, and drops answers that are not the newest's", () => {
    const t = rig();
    t.list.want(0, "a");
    t.wait();
    const first = t.last();
    t.list.want(0, "b");
    // The answer to the request made before the change is no longer wanted.
    t.list.receive(t.rows(first));
    t.wait();
    t.list.receive(t.rows(first));
    expect(t.list.view(0)).toMatchObject({ pending: true, page: null });
    // Nor is one made under other revisions than the lane has.
    t.list.receive(t.rows(t.last(), { data_revision: 2 }));
    t.list.receive(t.rows(t.last(), { policy_revision: 2 }));
    expect(t.list.view(0).page).toBeNull();
    t.list.receive(t.rows(t.last()));
    expect(t.list.view(0)).toEqual({
      pending: false,
      page: { asked: "b", data: 1 },
      unavailable: null,
    });
    t.list.want(0, "c");
    expect(t.list.view(0)).toMatchObject({ pending: true, page: { asked: "b" } });
  });

  it("keeps its page when a refresh fails, until the file's data changes", () => {
    const t = rig();
    t.list.want(0, "a");
    t.wait();
    t.list.receive(t.rows(t.last()));
    t.lanes.set(0, { tolerance_ms: 120 });
    t.list.refresh();
    t.wait();
    t.list.receive(unavailable(t.last(), FAILED));
    expect(t.list.view(0)).toMatchObject({ page: { asked: "a" }, unavailable: FAILED });
    // Retry asks again, and its page ends the failure.
    t.list.flush(0);
    t.list.receive(t.rows(t.last(), { policy_revision: 2 }));
    expect(t.list.view(0)).toMatchObject({ page: { asked: "a" }, unavailable: null });
    t.lanes.setStatus(0, { ...READY, data_revision: 2 });
    t.list.refresh();
    t.wait();
    t.list.receive(unavailable(t.last(), FAILED));
    expect(t.list.view(0)).toMatchObject({ page: null, unavailable: FAILED });
  });

  const changes: [string, (t: ReturnType<typeof rig>) => void][] = [
    [
      "a new Ready revision",
      (t) =>
        t.lanes.setStatus(0, {
          ...READY,
          data_revision: 2,
          ingest: { state: "Reading" },
          samples: 2000,
        }),
    ],
    ["a new policy revision", (t) => t.lanes.set(0, { tolerance_ms: 120 })],
    ["the ingest ending", (t) => t.lanes.setStatus(0, { ...READY, samples: 2000 })],
  ];

  it.each(changes)("asks again on %s, not on progress of the same file", (_, change) => {
    const t = rig();
    t.lanes.setStatus(0, { ...READY, ingest: { state: "Reading" } });
    t.list.want(0, "a");
    t.wait();
    t.list.receive(unavailable(t.last(), { state: "Reading" }));
    t.lanes.setStatus(0, { ...READY, ingest: { state: "Reading" }, samples: 2000 });
    t.list.refresh();
    t.wait(1000);
    expect(t.sent).toHaveLength(1);
    change(t);
    t.list.refresh();
    t.wait();
    expect(t.sent).toHaveLength(2);
    expect(t.list.view(0).pending).toBe(true);
  });

  it("asks again once the socket is renewed, and stops when released, telling the host once and only if asked", () => {
    const t = rig();
    t.list.want(0, "a");
    t.list.release(0);
    t.wait(5000);
    expect([t.sent, t.released]).toEqual([[], []]);

    t.list.want(0, "a");
    t.wait();
    t.list.suspend();
    t.list.refresh();
    t.wait();
    expect(t.sent).toHaveLength(2);
    t.list.release(0);
    t.list.release(0);
    expect(t.released).toEqual([0]);

    t.list.want(0, "a");
    t.wait();
    t.list.suspend();
    t.list.release(0);
    t.list.refresh();
    t.wait(5000);
    expect(t.released).toEqual([0]);
    expect(t.sent).toHaveLength(3);
  });

  it("is not asked again after a follower's answer, and takes the answer the backend gives later to the same question", () => {
    const t = rig();
    t.list.want(0, "a");
    t.wait();
    const request = t.last();
    t.list.receive(unavailable(request, { state: "Following" }));
    t.wait(5000);
    expect(t.sent).toHaveLength(1);
    expect(t.list.view(0)).toMatchObject({ pending: false, unavailable: { state: "Following" } });
    t.list.receive(t.rows(request));
    expect(t.list.view(0)).toEqual({
      pending: false,
      page: { asked: "a", data: 1 },
      unavailable: null,
    });
  });
});
