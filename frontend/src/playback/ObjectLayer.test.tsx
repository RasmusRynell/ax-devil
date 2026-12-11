import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { act, createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearEntitySnapshotCache, type SnapshotSource } from "./entitySnapshot";
import { ObjectLayer, type ObjectLayerHandle } from "./ObjectLayer";
import type { Outline } from "./outlines";
import type { Geometry } from "./renderer";

afterEach(() => {
  cleanup();
  clearEntitySnapshotCache();
  vi.restoreAllMocks();
});

/** Mounts the layer with `outlines` reported by the pictures' geometry. */
function show(outlines: Outline[]) {
  const handle = createRef<ObjectLayerHandle>();
  render(
    <ObjectLayer selection={{ lane: 0, source: 0, entity: "7" }} objectDetails handle={handle} />,
  );
  act(() => handle.current?.drawn({ boxes: () => outlines } as unknown as Geometry));
  const box = document.querySelector<HTMLElement>("[data-outline]");
  return { box, clip: box?.parentElement };
}

describe("object layer outlines", () => {
  it("keeps the contour of an object reaching past its cell and cuts only the stroke", () => {
    // The object starts 10px left of the 100x100 cell at (50, 20).
    const { box, clip } = show([
      {
        lane: 0,
        rect: { x: 40, y: 30, width: 60, height: 40 },
        clip: { x: 50, y: 20, width: 100, height: 100 },
        kind: "selected",
        scale: 100,
      },
    ]);
    expect(clip?.style).toMatchObject({
      left: "50px",
      top: "20px",
      width: "100px",
      height: "100px",
    });
    expect(clip?.className).toContain("overflow-hidden");
    // In the clip's own coordinates the box is the contour (40 - 50, 30 - 20), neither clamped nor inset.
    expect([box?.style.left, box?.style.top]).toEqual(["-10px", "10px"]);
    expect([box?.style.width, box?.style.height]).toEqual(["60px", "40px"]);
  });

  it("strokes the contour itself, so the stroke straddles it", () => {
    const { box } = show([
      {
        lane: 0,
        rect: { x: 0, y: 0, width: 50, height: 50 },
        clip: { x: 0, y: 0, width: 100, height: 100 },
        kind: "selected",
        scale: 100,
      },
    ]);
    // The stroked rectangle fills the contour box exactly; a stroke on its edge reaches half its width to each side.
    const stroked = box?.querySelector("svg rect");
    expect([stroked?.getAttribute("width"), stroked?.getAttribute("height")]).toEqual([
      "100%",
      "100%",
    ]);
    expect(stroked?.getAttribute("x")).toBeNull();
    expect(Number(stroked?.getAttribute("stroke-width"))).toBeGreaterThan(0);
  });
});

describe("hover snapshot", () => {
  const picked = {
    lane: 0,
    source: 0,
    sample: 0,
    row: 0,
    entity: "42",
    label: "42 · Person",
    detail: "0.95",
    category: 0,
    box: { x: 10, y: 10, width: 40, height: 80 },
  };

  it("renders a snapshot thumbnail in the hover chip when available", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
    );

    const handle = createRef<ObjectLayerHandle>();
    const snapshots: SnapshotSource = { sessionId: "s1", entry: "e1" };
    render(<ObjectLayer selection={null} objectDetails handle={handle} snapshots={snapshots} />);
    act(() => handle.current?.hover(picked));

    const img = await screen.findByRole("img", { name: "Snapshot of 42 · Person" });
    expect(img.getAttribute("src")).toBe("data:image/jpeg;base64,AQID");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/entity-snapshot?session=s1&entry=e1&entity=42",
      expect.any(Object),
    );
  });

  it("omits the image on 404 and reloads when live snapshots arrive", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([4, 5, 6]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );

    let notify: ((rev: number) => void) | null = null;
    const snapshots: SnapshotSource = {
      sessionId: "s1",
      entry: "live-1",
      subscribe: (listener) => {
        notify = listener;
        return () => {
          notify = null;
        };
      },
    };
    const handle = createRef<ObjectLayerHandle>();
    render(<ObjectLayer selection={null} objectDetails handle={handle} snapshots={snapshots} />);
    act(() => handle.current?.hover(picked));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("img")).toBeNull();

    act(() => notify?.(1));
    const img = await screen.findByRole("img", { name: "Snapshot of 42 · Person" });
    expect(img.getAttribute("src")).toBe("data:image/png;base64,BAUG");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refetches on re-hover when a live snapshot arrives while unmounted", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([7, 8, 9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      );

    let rev = 0;
    const listeners = new Set<(r: number) => void>();
    const snapshots: SnapshotSource = {
      sessionId: "s1",
      entry: "live-2",
      revision: () => rev,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const handle = createRef<ObjectLayerHandle>();
    render(<ObjectLayer selection={null} objectDetails handle={handle} snapshots={snapshots} />);

    // First hover gets 404, then pointer leaves (unmounting Chip).
    act(() => handle.current?.hover(picked));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => handle.current?.hover(null));

    // Snapshot arrives while nothing is mounted.
    rev = 1;
    listeners.forEach((listener) => listener(rev));

    // Re-hovering reads the current revision and fetches the newly arrived snapshot.
    act(() => handle.current?.hover(picked));
    const img = await screen.findByRole("img", { name: "Snapshot of 42 · Person" });
    expect(img.getAttribute("src")).toBe("data:image/jpeg;base64,BwgJ");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
