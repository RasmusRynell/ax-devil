import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../client/fakeSettings";
import { pickOption } from "../kit/dropdownTest";
import { LANE_SETTINGS } from "./fakeOpened";
import { box, READY, setup, tab } from "./laneMenuRig";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lane menu timing", () => {
  it("shows how the video's frames are spaced and how the lane's samples land on them", () => {
    const ended = {
      ...READY,
      alignment: {
        basis: "Time" as const,
        tolerance_ms: 30,
        samples: 334,
        matched: 300,
        exact: 173,
        end_gap_us: -19_080_000,
        ends_far: true,
        verdict: "ends_far" as const,
      },
    };
    const variable = { variable: true, periods_us: [33_000, 34_000, 33_367, 50_000] };
    setup({}, ended, undefined, variable);
    tab("Timing");
    const group = screen.getByRole("group", { name: "Alignment" });
    expect(group.textContent).toContain("Video: variable, 33 ms, 34 ms, 33.367 ms");
    expect(group.textContent).not.toContain("50 ms");
    expect(group.textContent).toContain(
      "Overlay: 300 of 334 on a frame (90%, exact 173, tol 30 ms)",
    );
    expect(group.textContent).toContain("Ends 19.1 s before the video");
  });

  it("a frame-matched lane's alignment shows its sequence count, with no exact count or end gap, and a half rounds to even", () => {
    const byFrame = {
      ...READY,
      alignment: {
        basis: "Frame" as const,
        tolerance_ms: null,
        samples: 8,
        matched: 1,
        exact: 1,
        end_gap_us: null,
        ends_far: false,
        verdict: "weak" as const,
      },
    };
    setup({}, byFrame);
    tab("Timing");
    const group = screen.getByRole("group", { name: "Alignment" });
    expect(group.textContent).toContain("Overlay: 1 of 8 on a frame (12%, sequence 1)");
    expect(group.textContent).not.toMatch(/exact|tol|Ends/);
  });

  it("keeps the edited timeout through opacity, expiry and sticky changes", () => {
    const { onChange, save } = setup();
    tab("Timing");
    const toggle = () => fireEvent.click(screen.getByRole("switch", { name: "Sticky" }));
    const timeout = () => screen.getByRole("spinbutton", { name: "Timeout (ms)" });
    const opacity = () => screen.getByRole("slider", { name: "Reused overlay opacity" });
    toggle();
    fireEvent.change(timeout(), { target: { value: "500" } });
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.blur(timeout());
    fireEvent.change(opacity(), { target: { value: "0.4" } });
    fireEvent.click(box("Expire after (ms)"));
    tab("Filter");
    tab("Timing");
    expect(timeout()).toHaveProperty("disabled", true);
    expect(timeout()).toHaveProperty("value", "500");
    fireEvent.click(box("Expire after (ms)"));
    expect(timeout()).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "Make default" }));
    expect(save).toHaveBeenCalledWith({
      set: { "overlays.default_sticky": { enabled: true, timeout_ms: 500, opacity: 0.4 } },
    });
    toggle();
    expect(box("Expire after (ms)").disabled).toBe(true);
    expect(timeout()).toHaveProperty("disabled", true);
    expect(opacity()).toHaveProperty("disabled", true);
  });

  it("shows when sticky settings already match the Personal default", () => {
    const saved = DEFAULT_SETTINGS.values["overlays.default_sticky"] as typeof LANE_SETTINGS.sticky;
    setup({ settings: { ...LANE_SETTINGS, sticky: saved } });
    tab("Timing");
    expect(screen.getByText("Default for new views")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make default" })).toBeNull();
  });

  it("limits the timeout to what the backend accepts", () => {
    const sticky = { enabled: true, timeout_ms: 1, opacity: 1 };
    const { onChange } = setup({ settings: { ...LANE_SETTINGS, sticky } });
    tab("Timing");
    const timeout = screen.getByRole("spinbutton", { name: "Timeout (ms)" });
    fireEvent.change(timeout, { target: { value: "250000" } });
    fireEvent.blur(timeout);
    expect(onChange).toHaveBeenLastCalledWith({
      sticky: { ...sticky, timeout_ms: 100_000 },
      kept_timeout_ms: 100_000,
    });
    fireEvent.change(timeout, { target: { value: "500.5" } });
    fireEvent.blur(timeout);
    expect(onChange).toHaveBeenLastCalledWith({
      sticky: { ...sticky, timeout_ms: 501 },
      kept_timeout_ms: 501,
    });
  });

  it("restores and saves the edited tolerance after switching to Exact and back", () => {
    const { save } = setup({}, { ...READY, bases: ["Frame", "Time"] });
    tab("Timing");
    expect(screen.queryByRole("combobox", { name: "Sync" })).toBeNull();
    pickOption(screen.getByRole("combobox", { name: "Match by" }), "Time");
    const previous = screen.getByRole("spinbutton", { name: "Within (ms)" });
    fireEvent.change(previous, { target: { value: "120" } });
    fireEvent.blur(previous);
    pickOption(screen.getByRole("combobox", { name: "Sync" }), "Exact");
    expect(screen.queryByRole("spinbutton", { name: "Within (ms)" })).toBeNull();
    pickOption(screen.getByRole("combobox", { name: "Sync" }), "Previous");
    expect(screen.getByRole("spinbutton", { name: "Within (ms)" })).toHaveProperty("value", "120");
    const sync = screen.getByRole("group", { name: "Sync" });
    fireEvent.click(within(sync).getByRole("button", { name: "Make default" }));
    expect(save).toHaveBeenCalledWith({
      set: { "overlays.default_sync": { tolerance_ms: 120 } },
    });
  });

  it("omits time sync when a frame-only file inherits a time preference", () => {
    setup({ settings: { ...LANE_SETTINGS, basis: "Time" } });
    tab("Timing");
    expect(screen.queryByRole("combobox", { name: "Match by" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Sync" })).toBeNull();
  });
});
