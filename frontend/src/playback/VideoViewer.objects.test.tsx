import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { installFakeFullscreen } from "../client/fakeFullscreen";
import { found, READY, unavailable } from "../inspect/fakeFileAnswer";
import { FakeSocket } from "../session/fakeSession";
import { scenario } from "../session/fakeScenario";
import { SessionProvider } from "../session/session";
import { NO_ACTIONS, ViewerActionsContext, type ViewerActions } from "../viewer/actions";
import { focusLane } from "../viewer/laneFocus";
import type { Picked } from "../lanes/contract";
import type { ClientMessage, LaneInfo } from "../stream/protocol";
import type { Geometry } from "./renderer";
import type { VideoCanvas } from "./VideoCanvas";
import { Viewer, answer, installViewerHarness, slider } from "./videoViewerHarness";
import { FIT } from "./viewport";

// What the canvas was last given; the picture needs WebGL, and these tests are about what the viewer does with it.
const canvas = vi.hoisted(() => ({
  props: undefined as ComponentProps<typeof VideoCanvas> | undefined,
}));
vi.mock("./VideoCanvas", () => ({
  VideoCanvas: (props: ComponentProps<typeof VideoCanvas>) => {
    canvas.props = props;
    return <canvas role="img" aria-label={props.label} />;
  },
}));

installViewerHarness();
const s = scenario("playlist");
const fullscreen = installFakeFullscreen();

const OTHER = { lane: 1, source: 1, entity: "9" };
const SELECTION = { lane: 0, source: 0, entity: "7" };
const PICKED: Picked = {
  lane: 0,
  source: 0,
  sample: 0,
  row: 0,
  entity: "7",
  label: "7 car",
  detail: "score 0.82",
  category: 5,
  box: { x: 10, y: 20, width: 30, height: 40 },
};
/** The overlays of a view that turned object details off. */
const DETAILS_OFF = { objectDetails: false, laneNames: true };

const registry = { current: NO_ACTIONS };
const offer = (next: ViewerActions | ((now: ViewerActions) => ViewerActions)) => {
  registry.current = typeof next === "function" ? next(registry.current) : next;
};

const tree = (viewer: ReactNode) => (
  <SessionProvider>
    <ViewerActionsContext.Provider value={offer}>{viewer}</ViewerActionsContext.Provider>
  </SessionProvider>
);

/** The viewer of an open video; `show` renders it again with other lanes. */
async function mount(lanes?: LaneInfo[]) {
  registry.current = NO_ACTIONS;
  // Entity previews have a separate HTTP source, offline in this viewer harness.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
  // One array for the life of the viewer: another would give it a new connection and restart playback.
  const sent: ClientMessage[] = [];
  const view = render(tree(<Viewer sent={sent} lanes={lanes} />));
  await act(async () => {});
  act(() => FakeSocket.rooms.get("room-1")?.show(s));
  await slider();
  const props = () => canvas.props as ComponentProps<typeof VideoCanvas>;
  return {
    props,
    sent,
    show: (next: Partial<Parameters<typeof Viewer>[0]>) =>
      view.rerender(tree(<Viewer sent={sent} {...next} />)),
    run: (id: string) => act(() => registry.current[id]?.()),
  };
}

/** The two visible objects, one per lane. Draw a contour only when the viewer selected or hovered its object. */
const geometry = (): Geometry => ({
  zoomAt: (viewport, factor) => ({ ...viewport, zoom: viewport.zoom * factor }),
  boxes: (selection, hover) => {
    const outlines: ReturnType<Geometry["boxes"]> = [];
    const object = [SELECTION, OTHER].find(
      ({ source, entity }) => source === selection?.source && entity === selection.entity,
    );
    if (object)
      outlines.push({
        lane: object.lane,
        rect: object.lane === 0 ? PICKED.box : { x: 205, y: 6, width: 7, height: 8 },
        kind: "selected",
        scale: 100,
      });
    if (hover) outlines.push({ lane: hover.lane, rect: hover.box, kind: "hover", scale: 100 });
    return outlines;
  },
  pick: () => null,
  pictures: () => [],
  panBy: (viewport) => viewport,
  reference: () => undefined,
});

const outline = (kind: "hover" | "selected") =>
  document.querySelector<HTMLElement>(`[data-outline="${kind}"]`);
const OBJECTS: LaneInfo[] = [{ label: "DPM", slot: "DPM", source: 0 }];
const LANES: LaneInfo[] = [...OBJECTS, { label: "GT", slot: "GT", source: 1 }];
const page = () => screen.queryByRole("region", { name: "Object page" });
const inspector = () =>
  within(screen.getByRole("region", { name: "Object page" })).getByRole("list");
const tools = () => screen.getByRole("complementary", { name: "Media tools" });

describe("video viewer objects", () => {
  it("shows the page of an object picked on the video when the media tools open, and keeps it when the selection is cleared there", async () => {
    const { props, run } = await mount(OBJECTS);
    act(() => props().onDrawn?.(geometry()));
    act(() => props().onSelect?.(SELECTION));
    expect(outline("selected")?.style.left).toBe("10px");
    expect(page()).toBeNull();
    act(() => props().onSelect?.(null));
    run("media-tools");
    expect(page()).toBeNull();
    run("media-tools");
    act(() => props().onSelect?.(SELECTION));
    run("media-tools");
    expect(page()).toBeTruthy();

    run("media-tools");
    act(() => props().onSelect?.({ ...SELECTION, entity: "9" }));
    act(() => props().onSelect?.(null));
    run("media-tools");
    expect(page()?.querySelector("header")?.textContent).toContain("7");

    // Empty space on the video drops the outline, not the page; Back drops the selection too.
    act(() => props().onSelect?.(null));
    expect(outline("selected")).toBeNull();
    expect(page()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to Objects" }));
    expect(page()).toBeNull();
    expect(outline("selected")).toBeNull();
  });

  it("shows one lane alone in fullscreen while the others keep playing, and Escape only leaves it", async () => {
    const { props, run, sent } = await mount(LANES);
    expect(props().cells?.map(({ lane }) => lane)).toEqual([0, 1]);

    run("lane-fullscreen");
    expect(props().cells?.map(({ lane }) => lane)).toEqual([0]);
    expect(sent.some((message) => "subscribed" in message && !message.subscribed)).toBe(false);
    expect(sent).toContainEqual(expect.objectContaining({ lane: 1, subscribed: true }));

    act(() => props().onSelect?.(SELECTION));
    run("media-tools");
    // Escape in the media tools goes back a page; only one with no page to go back from leaves fullscreen.
    fireEvent.keyDown(page() as HTMLElement, { key: "Escape" });
    expect(page()).toBeNull();
    expect(fullscreen.exit).not.toHaveBeenCalled();
    fireEvent.keyDown(tools(), { key: "Escape" });
    expect(fullscreen.exit).toHaveBeenCalledOnce();
    expect(props().cells?.map(({ lane }) => lane)).toEqual([0, 1]);
  });

  it("restores comparison when switching entries from lane fullscreen", async () => {
    const { props, show } = await mount(LANES);
    fireEvent.click(screen.getByRole("button", { name: "Choose overlays" }));
    fireEvent.click(screen.getByRole("button", { name: "GT" }));
    fireEvent.click(screen.getByRole("button", { name: "GT: lane fullscreen" }));
    expect(props().cells?.map(({ lane }) => lane)).toEqual([1]);
    show({ entryId: s.ids["list/B"], lanes: LANES });
    await slider();
    expect(fullscreen.exit).toHaveBeenCalledOnce();
    expect(props().cells?.map(({ lane }) => lane)).toEqual([0, 1]);
  });

  it("takes the keyboard to the lane the tree opened, ahead of the lane the pointer was left over", async () => {
    // The grid is 400 by 200, so the two lanes are its left and right halves.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly told: ResizeObserverCallback) {}
        observe(element: Element) {
          const height = element.tagName === "SPAN" ? 24 : 200;
          this.told(
            [{ contentRect: { width: 400, height } } as ResizeObserverEntry],
            {} as ResizeObserver,
          );
        }
        disconnect() {}
      },
    );
    const { props, run } = await mount(LANES);
    const pointAtGT = () =>
      fireEvent.pointerMove(screen.getByRole("img", { name: props().label }), {
        clientX: 350,
        clientY: 10,
      });
    pointAtGT();
    run("lane-fullscreen");
    expect(props().cells?.map(({ lane }) => lane)).toEqual([1]);
    run("lane-fullscreen");
    pointAtGT();
    act(() => focusLane(1, s.ids["list/A"], "DPM"));
    run("lane-fullscreen");
    expect(props().cells?.map(({ lane }) => lane)).toEqual([0]);
    // Leaving fullscreen, the next pointer move over a lane is the target again.
    run("lane-fullscreen");
    pointAtGT();
    run("lane-fullscreen");
    expect(props().cells?.map(({ lane }) => lane)).toEqual([1]);
  });

  it("keeps the selection when Escape closes a lane menu", async () => {
    const { props } = await mount(LANES);
    act(() => props().onDrawn?.(geometry()));
    act(() => props().onSelect?.(SELECTION));
    const lane = screen.getByRole("button", { name: "DPM: settings" });
    fireEvent.contextMenu(lane);
    fireEvent.keyDown(screen.getByRole("menuitemcheckbox", { name: "Media Tools" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(outline("selected")?.style.left).toBe("10px");
    fireEvent.keyDown(lane, { key: "Escape" });
    expect(outline("selected")).toBeNull();
  });

  it("opens and closes the media tools by their command or their button", async () => {
    const { run } = await mount();
    const shown = () => screen.queryByRole("complementary", { name: "Media tools" });
    expect(shown()).toBeNull();
    run("media-tools");
    expect(shown()).toBeTruthy();
    run("media-tools");
    expect(shown()).toBeNull();
    run("media-tools");
    fireEvent.click(screen.getByRole("button", { name: "Close media tools" }));
    expect(shown()).toBeNull();
    const button = screen.getByRole("button", { name: "Media tools" });
    fireEvent.click(button);
    expect(shown()).toBeTruthy();
    // Space and Enter on it stay with the button; the shell's play-pause listens on the document.
    const shell = vi.fn();
    document.addEventListener("keydown", shell);
    document.addEventListener("keyup", shell);
    for (const key of [" ", "Enter"]) {
      fireEvent.keyDown(button, { key });
      fireEvent.keyUp(button, { key });
    }
    document.removeEventListener("keydown", shell);
    document.removeEventListener("keyup", shell);
    expect(shell).not.toHaveBeenCalled();
  });

  it("outlines the selected object while the pointer visits and leaves another lane's object", async () => {
    const { props } = await mount(LANES);
    act(() => props().onDrawn?.(geometry()));
    expect(outline("selected")).toBeNull();
    act(() => props().onSelect?.(OTHER));
    expect(outline("selected")?.style).toMatchObject({
      left: "205px",
      top: "6px",
      width: "7px",
      height: "8px",
    });
    act(() => props().onHover?.(PICKED));
    const chip = within(screen.getByRole("tooltip"));
    expect(chip.getByText("7 car")).toBeTruthy();
    expect(chip.getByText("score 0.82")).toBeTruthy();
    expect(outline("hover")?.style.left).toBe("10px");
    expect(outline("selected")?.style.left).toBe("205px");
    act(() => props().onHover?.(null));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(outline("hover")).toBeNull();
    expect(outline("selected")?.style.left).toBe("205px");
  });

  it("shows no chip, outline or page while object details are off, and forgets the selection", async () => {
    const { props, run } = await mount(OBJECTS);
    act(() => props().onDrawn?.(geometry()));
    act(() => props().onSelect?.(SELECTION));
    expect(outline("selected")).toBeTruthy();
    const room = FakeSocket.rooms.get("room-1");
    act(() => room?.publish({ ...room.presenter, overlays: DETAILS_OFF }));
    expect(props().objectDetails).toBe(false);
    run("media-tools");
    expect(page()).toBeNull();
    act(() => props().onHover?.(PICKED));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.querySelector("[data-outline]")).toBeNull();
    act(() =>
      room?.publish({ ...room.presenter, overlays: { ...DETAILS_OFF, objectDetails: true } }),
    );
    expect(props().objectDetails).toBe(true);
    expect(page()).toBeNull();
    expect(document.querySelector("[data-outline]")).toBeNull();
  });

  it("removes file rows on following and restores them on exploring without a playback action", async () => {
    const room = FakeSocket.host("explore");
    room.show(s);
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    const sent: ClientMessage[] = [];
    render(tree(<Viewer sent={sent} lanes={OBJECTS} />));
    await slider();
    answer({ type: "LaneStatus", lane: 0, status: READY });
    act(() => canvas.props?.onDrawn?.(geometry()));
    vi.useFakeTimers();
    const zoom = () => act(() => registry.current["zoom-in"]?.());
    zoom();
    act(() => registry.current["media-tools"]?.());
    fireEvent.click(screen.getByRole("radio", { name: "File" }));
    const next = () => {
      act(() => {
        vi.advanceTimersByTime(200);
      });
      const request = sent.filter((message) => message.type === "FileQuery").at(-1)?.request;
      if (!request) throw Error("No File query");
      return request;
    };
    const show = (request: number, id: string) =>
      answer(
        found(request, {
          kind: "Objects",
          total: 1,
          matched: 1,
          offset: 0,
          located: null,
          rows: [
            { id, classes: ["car"], events: [], first_frame: 3, last_frame: 9, presence: [[3, 9]] },
          ],
        }),
      );
    const first = next();
    show(first, "car-7");
    expect(screen.getByText("car-7")).toBeTruthy();
    act(() => room.allow("watch"));
    expect(screen.queryByText("car-7")).toBeNull();
    const second = next();
    expect(second).not.toBe(first);
    answer(unavailable(second, { state: "Following" }));
    expect(screen.getByText("Not available while following")).toBeTruthy();
    act(() => room.allow("explore"));
    zoom();
    const third = next();
    expect(third).not.toBe(second);
    show(third, "car-9");
    expect(screen.getByText("car-9")).toBeTruthy();
  });

  it("draws a following Guest's video with the presenter's overlays, not its own settings", async () => {
    const room = FakeSocket.host("watch");
    room.show(s);
    room.presenter = { ...room.presenter, overlays: DETAILS_OFF };
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    render(tree(<Viewer sent={[]} />));
    await slider();
    expect(canvas.props?.objectDetails).toBe(false);
  });

  it("retains zoom across entries and returns to fit on reset", async () => {
    const { props, run, show } = await mount();
    act(() => props().onDrawn?.(geometry()));
    expect(props().viewport).toEqual(FIT);
    run("zoom-in");
    const first = props().viewport?.zoom ?? 1;
    expect(first).toBeGreaterThan(1);
    run("zoom-in");
    expect(props().viewport?.zoom).toBeGreaterThan(first);
    run("zoom-out");
    expect(props().viewport?.zoom).toBeCloseTo(first);
    show({ entryId: s.ids["list/B"] });
    await slider();
    expect(props().viewport?.zoom).toBeCloseTo(first);
    run("zoom-reset");
    expect(props().viewport).toEqual(FIT);
  });
});

it("opens tools on the targeted lane and leaves the other lane's object page behind", async () => {
  const { props, run } = await mount(LANES);
  act(() => focusLane(1, s.ids["list/A"], "GT"));
  run("media-tools");
  expect((screen.getByRole("combobox", { name: "Lane" }) as HTMLInputElement).value).toBe("GT");
  act(() => props().onDrawn?.(geometry()));
  act(() => props().onSelect?.(SELECTION));
  expect(within(inspector()).getByText("7")).toBeTruthy();
  run("media-tools");
  act(() => props().onSelect?.(OTHER));
  expect(outline("selected")?.style.left).toBe("205px");
  act(() => focusLane(1, s.ids["list/A"], "DPM"));
  fireEvent.contextMenu(screen.getByRole("button", { name: "DPM: settings" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Media Tools" }));
  expect(page()?.querySelector("header")?.textContent).toContain("7");
  expect((screen.getByRole("combobox", { name: "Lane" }) as HTMLInputElement).value).toBe("DPM");
  expect(within(inspector()).getByText("7")).toBeTruthy();
  expect(outline("selected")?.style.left).toBe("10px");
  run("media-tools");
  act(() => focusLane(1, s.ids["list/A"], "GT"));
  run("media-tools");
  expect((screen.getByRole("combobox", { name: "Lane" }) as HTMLInputElement).value).toBe("GT");
  expect(page()).toBeNull();
});
