import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { AccessContext } from "../client/access";
import type { ClientMessage, ServerMessage } from "../generated/api";
import type { LaneState } from "../lanes/contract";
import { LANE_SETTINGS } from "../lanes/fakeOpened";
import type { LaneStatusWire } from "../stream/protocol";
import { INITIAL_VIEW, type PlaybackView } from "../playback/view";
import { ExportDialog } from "./ExportDialog";
import { pickOption } from "../kit/dropdownTest";
import { ExportJobs } from "./jobs";

const READY: LaneStatusWire = {
  status: "Ready",
  bases: ["Frame"],
  default_basis: "Frame",
  filter: [
    { id: "car", label: "car", default_enabled: true },
    { id: "bike", label: "bike", default_enabled: false },
  ],
  warnings: [],
  samples: 5,
  data_revision: 7,
  alignment: null,
  mean_sample_bytes: 10,
  ingest: { state: "Complete" },
};

const lane = (label: string, state: Partial<LaneState>): LaneState => ({
  label,
  slot: label,
  source: null,
  status: "plain",
  settings: LANE_SETTINGS,
  policyRevision: 0,
  pending: false,
  catalogRevision: 3,
  ...state,
});

/** A 100 frame video paused on frame 40, with a drawn lane, a hidden one and one still loading. */
const VIEW: PlaybackView = {
  ...INITIAL_VIEW,
  status: "ready",
  frameCount: 100,
  playhead: 40,
  shown: { sequenceId: 40, timestampUs: 1_600_000, periodUs: 40_000 },
  lanes: [
    lane("DPM", { source: 0, status: READY, policyRevision: 2 }),
    lane("Hidden", { settings: { ...LANE_SETTINGS, visible: false } }),
    lane("GT", { source: 1, status: { status: "Loading" } }),
  ],
};

function open(view = VIEW, only?: number) {
  const sent: ClientMessage[] = [];
  const jobs = new ExportJobs((message) => sent.push(message));
  const onClose = vi.fn();
  const dialog = (current: PlaybackView, owner = jobs) => (
    <AccessContext.Provider value={{ owner: true }}>
      <ExportDialog jobs={owner} view={current} name="clip.mp4" only={only} onClose={onClose} />
    </AccessContext.Provider>
  );
  const { rerender, unmount } = render(dialog(view));
  const exported = () => sent.filter((message) => message.type === "Export");
  const update = (next: PlaybackView, owner?: ExportJobs) => rerender(dialog(next, owner));
  return { sent, jobs, onClose, exported, update, unmount };
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const disabled = (name: string) =>
  (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
/** Escape in the open dialog. */
const escape = () =>
  fireEvent(
    document.querySelector("dialog") as HTMLDialogElement,
    createEvent("cancel", document.querySelector("dialog") as HTMLDialogElement, {
      cancelable: true,
    }),
  );
const say = (
  jobs: ExportJobs,
  job: number,
  state: Extract<ServerMessage, { type: "Export" }>["state"],
) => act(() => jobs.receive({ type: "Export", job, state }));

/** Export once the previous pick has settled: the button is disabled while a dialog is open, and a click then is lost. */
const pressExport = async () => {
  await waitFor(() => expect(disabled("Export")).toBe(false));
  press("Export");
};

/** What the stubbed native dialog gives for the export file. */
let chosen = "";
const exportNow = () =>
  act(async () => {
    press("Export");
  });

beforeEach(() => {
  chosen = "";
  window.axDevilWindow = {
    pickExportFile: () => Promise.resolve(chosen),
  } as unknown as typeof window.axDevilWindow;
});

afterEach(() => {
  cleanup();
  delete window.axDevilWindow;
});

describe("export dialog", () => {
  it("exports the drawable visible lanes as the viewer holds them, to the path chosen", async () => {
    const { exported } = open();
    expect(screen.queryByLabelText("Hidden")).toBeNull();
    // A lane still loading cannot be drawn.
    expect((screen.getByLabelText("GT") as HTMLInputElement).disabled).toBe(true);
    type("From frame", "10");
    type("To frame", "19");
    pickOption(screen.getByLabelText("Quality"), "Maximum");
    chosen = "/out/clip.mp4";
    await exportNow();
    expect(exported()).toEqual([
      {
        type: "Export",
        job: 1,
        lanes: [
          {
            lane: 0,
            catalog: { id: "built-in:standard", revision: 3 },
            style: {
              label: "DPM",
              enabled_classes: [0],
              class_options: 2,
              hidden: 0,
              theme: null,
              retained_opacity: 1,
              filter: null,
            },
            policy_revision: 2,
            data_revision: 7,
          },
        ],
        first: 10,
        last: 19,
        format: { format: "Mp4", quality: "lossless" },
        path: "/out/clip.mp4",
      },
    ]);
  });

  it("keeps the selection through a native save dialog and refuses a partial export", async () => {
    let choose!: (path: string) => void;
    window.axDevilWindow!.pickExportFile = () =>
      new Promise<string>((resolve) => {
        choose = resolve;
      });
    const [dpm, hidden, gt] = VIEW.lanes;
    const ready = { ...gt, status: READY };
    const both = { ...VIEW, lanes: [dpm, hidden, ready] };
    const { exported, update, sent } = open(both);
    press("Export");
    update({ ...VIEW, lanes: [{ ...dpm, catalogExpiry: "evicted" }, hidden, ready] });
    await act(async () => choose("/out/partial.mp4"));
    expect(exported()).toEqual([]);
    expect(screen.getByRole("alert").textContent).toContain("DPM");

    // A different playlist entry can have the very same lane slots and source indices.
    update(both);
    press("Export");
    update(both, new ExportJobs((message) => sent.push(message)));
    await act(async () => choose("/out/previous.mp4"));
    expect(exported()).toEqual([]);
    expect(screen.getByRole("alert").textContent).toContain("video");

    // On retry only GT is available. Use its newest revision without adding DPM when it recovers.
    const message = "Render catalogs are still loading.";
    update({ ...VIEW, lanes: [{ ...dpm, catalogRevision: undefined }, hidden, ready] });
    expect(screen.getByText(message)).toBeTruthy();
    press("Export");
    update({ ...VIEW, lanes: [dpm, hidden, { ...ready, catalogRevision: 7 }] });
    expect(screen.queryByText(message)).toBeNull();
    await act(async () => choose("/out/gt.mp4"));
    expect(exported()).toMatchObject([{ lanes: [{ lane: 2, catalog: { revision: 7 } }] }]);
  });

  it("offers no lane choice for one lane, which is exported", async () => {
    const view = { ...VIEW, lanes: [lane("DPM", { source: 0, status: READY })] };
    const { exported } = open(view);
    expect(screen.queryByText("Lanes")).toBeNull();
    chosen = "/out/clip.mp4";
    await exportNow();
    expect(exported()).toMatchObject([{ lanes: [{ lane: 0 }] }]);
  });

  it("takes a single lane whatever was unchecked, and says why a single lane failed", () => {
    const both = {
      ...VIEW,
      lanes: [lane("DPM", { source: 0, status: READY }), lane("GT", { source: 1, status: READY })],
    };
    const { update } = open(both);
    fireEvent.click(screen.getByLabelText("GT"));
    // GT, unchecked, is now the only visible lane.
    const one = {
      ...both,
      lanes: [{ ...both.lanes[0], settings: { ...LANE_SETTINGS, visible: false } }, both.lanes[1]],
    };
    update(one);
    expect(disabled("Export")).toBe(false);

    const failed = {
      ...VIEW,
      lanes: [
        lane("DPM", {
          source: 0,
          status: { status: "Loading" },
          catalogRevision: undefined,
          catalogProblem: "Catalog broke.",
        }),
      ],
    };
    update(failed);
    expect(screen.getByRole("alert").textContent).toBe("Catalog broke.");
    update({ ...VIEW, lanes: [{ ...both.lanes[0], catalogExpiry: "evicted" }] });
    expect(screen.getByRole("alert").textContent).toContain("16 catalogs");
    expect(disabled("Export")).toBe(true);
  });

  it("a lane menu's export offers only that lane, with no checkboxes", async () => {
    const both = {
      ...VIEW,
      lanes: [lane("DPM", { source: 0, status: READY }), lane("GT", { source: 1, status: READY })],
    };
    const { exported } = open(both, 1);
    expect(screen.queryByRole("checkbox")).toBeNull();
    chosen = "/out/clip.mp4";
    await exportNow();
    expect(exported()).toMatchObject([{ lanes: [{ lane: 1 }] }]);
  });

  it("closes from Cancel or Escape and ignores a path returned after closing", async () => {
    const { onClose, exported, unmount } = open();
    press("Cancel");
    escape();
    expect(onClose).toHaveBeenCalledTimes(2);
    chosen = "/out/closed.mp4";
    await act(async () => {
      press("Export");
      unmount();
    });
    expect(exported()).toEqual([]);
  });

  it("exports the frame on screen as a PNG when the playhead is elsewhere", async () => {
    const { exported } = open({ ...VIEW, playhead: 65 });
    pickOption(screen.getByLabelText("Format"), "This frame PNG");
    chosen = "/out/frame.png";
    await exportNow();
    expect(exported()[0]).toMatchObject({ first: 40, last: 40, format: { format: "Png" } });
  });

  it("disables PNG export before a frame is shown", () => {
    const { exported } = open({ ...VIEW, shown: undefined });
    pickOption(screen.getByLabelText("Format"), "This frame PNG");
    expect(disabled("Export")).toBe(true);
    press("Export");
    expect(exported()).toHaveLength(0);
  });

  it("appends the format's extension to a path that lacks it, and keeps one that has it", async () => {
    for (const [typed, saved] of [
      ["/out/clip", "/out/clip.mp4"],
      ["/out/clip.mov", "/out/clip.mov.mp4"],
      ["/out/CLIP.MP4", "/out/CLIP.MP4"],
    ]) {
      const { exported } = open();
      chosen = typed;
      await exportNow();
      expect(exported()[0]).toMatchObject({ path: saved });
      cleanup();
    }
  });

  it("refuses a bad range with the first problem, at the box that owns it", () => {
    open();
    const invalid = (label: string) => screen.getByLabelText(label).getAttribute("aria-invalid");
    type("From frame", "101");
    type("To frame", "abc");
    expect(disabled("Export")).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Past the last frame");
    expect([invalid("From frame"), invalid("To frame")]).toEqual(["true", null]);
    type("From frame", "0");
    expect(screen.getByRole("alert").textContent).toBe("Not a whole number");
    expect([invalid("From frame"), invalid("To frame")]).toEqual([null, "true"]);
  });

  it("shows progress, cancels on request and says when the export was cancelled", async () => {
    const { sent, jobs } = open();
    chosen = "/out/clip.mp4";
    await exportNow();
    say(jobs, 1, { state: "Running", done: 25, total: 100 });
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    press("Cancel");
    expect(sent.at(-1)).toEqual({ type: "CancelExport", job: 1 });
    say(jobs, 1, { state: "Cancelled" });
    expect(screen.getByRole("status").textContent).toBe("Cancelled");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(disabled("Close")).toBe(false);
  });

  it("tells where the file went, or why the export failed, and closes", async () => {
    const { jobs, onClose } = open();
    chosen = "/out/clip.mp4";
    await exportNow();
    say(jobs, 1, {
      state: "Failed",
      code: "Internal",
      params: {},
      reason: "Export frame timestamps must increase (timestamp 0 µs)",
    });
    expect(screen.getByRole("alert").textContent).toBe(
      "Export frame timestamps must increase (timestamp 0 µs)",
    );
    press("Close");
    expect(onClose).toHaveBeenCalled();
    expect(jobs.getSnapshot()).toEqual({ phase: "idle" });
  });

  it("asks a local window's native dialog for the file, and exports nothing when it is cancelled", async () => {
    const pick = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("/home/me/clip.mp4");
    window.axDevilWindow = { pickExportFile: pick } as unknown as typeof window.axDevilWindow;
    const { sent } = open();
    expect(screen.queryByLabelText("Path on the server")).toBeNull();
    await pressExport();
    await waitFor(() => expect(pick).toHaveBeenCalledWith("DPM.mp4", "mp4", undefined));
    expect(sent).toEqual([]);
    await pressExport();
    await waitFor(() =>
      expect(sent).toMatchObject([{ type: "Export", path: "/home/me/clip.mp4" }]),
    );
  });

  it("suggests the first checked lane's file name, following the selection", async () => {
    const pick = vi.fn().mockResolvedValue(null);
    window.axDevilWindow = { pickExportFile: pick } as unknown as typeof window.axDevilWindow;
    const view = {
      ...VIEW,
      lanes: [
        lane("front.v2.avi", { source: 0, status: READY }),
        lane("detections.json", { source: 1, status: READY }),
        lane("camera.v2/tracks", { source: 2, status: READY }),
        lane("folder/", { source: 3, status: READY }),
      ],
    };
    open(view);
    await pressExport();
    await waitFor(() => expect(pick).toHaveBeenLastCalledWith("front.v2.mp4", "mp4", undefined));
    fireEvent.click(screen.getByLabelText("front.v2.avi"));
    await pressExport();
    await waitFor(() => expect(pick).toHaveBeenLastCalledWith("detections.mp4", "mp4", undefined));
    fireEvent.click(screen.getByLabelText("detections.json"));
    await pressExport();
    await waitFor(() => expect(pick).toHaveBeenLastCalledWith("tracks.mp4", "mp4", undefined));
    fireEvent.click(screen.getByLabelText("camera.v2/tracks"));
    await pressExport();
    await waitFor(() => expect(pick).toHaveBeenLastCalledWith("folder.mp4", "mp4", undefined));
  });
});
