import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { OPEN_RANGES } from "../present";
import { LANE_SETTINGS } from "./fakeOpened";
import { READY, box, setup, tab } from "./laneMenuRig";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lane menu filter", () => {
  it("toggles one class against its default, shows all and none", () => {
    // A plugin can name a default-off option after an inherited property.
    const filter = [READY.filter[0], { ...READY.filter[1], id: "constructor" }];
    const { onChange } = setup({}, { ...READY, filter });
    tab("Filter");
    expect(box("Pedestrian").checked).toBe(true);
    expect(box("Static person").checked).toBe(false);
    fireEvent.click(box("Pedestrian"));
    expect(onChange).toHaveBeenLastCalledWith({ filter: { pedestrian: false } });
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(onChange).toHaveBeenLastCalledWith({ filter: { constructor: true } });
    fireEvent.click(screen.getByRole("button", { name: "None" }));
    expect(onChange).toHaveBeenLastCalledWith({ filter: { pedestrian: false } });
  });

  it("applies score and confidence bounds from range sliders, opens bounds at the ends, and clamps min <= max", () => {
    const { onChange } = setup();
    tab("Filter");
    const scoreMin = screen.getByRole("slider", { name: "Score min" }) as HTMLInputElement;
    const scoreMax = screen.getByRole("slider", { name: "Score max" }) as HTMLInputElement;
    expect(scoreMin.value).toBe("0");
    expect(scoreMax.value).toBe("1");

    fireEvent.change(scoreMin, { target: { value: "0.5" } });
    expect(scoreMin.value).toBe("0.5");

    // Dragging max below min clamps to min.
    fireEvent.change(scoreMax, { target: { value: "0.2" } });
    expect(scoreMax.value).toBe("0.5");

    // Sliding min back to 0 opens the lower bound.
    fireEvent.change(scoreMin, { target: { value: "0" } });
    expect(onChange).toHaveBeenLastCalledWith({
      ranges: { ...OPEN_RANGES, score: { min: null, max: 0.5 } },
    });
    fireEvent.change(scoreMax, { target: { value: "1" } });
    expect(onChange).toHaveBeenLastCalledWith({ ranges: OPEN_RANGES });

    const confMax = screen.getByRole("slider", { name: "Confidence max" }) as HTMLInputElement;
    fireEvent.change(confMax, { target: { value: "0.9" } });
    expect(onChange).toHaveBeenLastCalledWith({
      ranges: { ...OPEN_RANGES, confidence: { min: null, max: 0.9 } },
    });
    // Sliding max back to 1 opens the upper bound.
    fireEvent.change(confMax, { target: { value: "1" } });
    expect(onChange).toHaveBeenLastCalledWith({ ranges: OPEN_RANGES });
  });

  it("counts the controls that differ from their defaults, and resets classes, ranges and expression together", () => {
    const settings = {
      ...LANE_SETTINGS,
      filter: { pedestrian: false, static: false },
      ranges: { ...OPEN_RANGES, confidence: { min: null, max: 0.9 } },
      expression: "score >= 0.4",
    };
    const { onChange, show } = setup();
    tab("Filter");
    expect((screen.getByRole("button", { name: "Reset" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    show({ settings });
    expect(screen.getByRole("tab", { name: "Filter 3" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(onChange).toHaveBeenLastCalledWith({ filter: {}, ranges: OPEN_RANGES, expression: "" });
    expect(screen.getByText("Default for new views")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make default" })).toBeNull();
    // A class switched off and on again is no override; an override for an unknown class is not counted but can be reset.
    show({ settings: { ...LANE_SETTINGS, filter: { pedestrian: false, other: true } } });
    fireEvent.click(box("Pedestrian"));
    expect(onChange).toHaveBeenLastCalledWith({ filter: { other: true } });
    expect(screen.getByRole("tab", { name: "Filter" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Reset" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(onChange).toHaveBeenLastCalledWith({ filter: {}, ranges: OPEN_RANGES, expression: "" });
  });

  it("retries a refused bound after shortening the expression and saves only a valid combination", () => {
    const long = `score >= 0.4${" ".repeat(4070)}`;
    const { onChange, save } = setup({ settings: { ...LANE_SETTINGS, expression: long } });
    tab("Filter");
    const min = screen.getByRole("slider", { name: "Confidence min" });
    fireEvent.change(min, { target: { value: "0.5" } });
    expect(min.getAttribute("aria-invalid")).toBe("true");
    expect(onChange).not.toHaveBeenCalled();
    const field = screen.getByRole("textbox", { name: "Filter expression" });
    fireEvent.change(field, { target: { value: "score >= 0.4" } });
    fireEvent.blur(field);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(min.getAttribute("aria-invalid")).toBe("false");
    fireEvent.change(min, { target: { value: "0.5" } });
    fireEvent.click(box("Pedestrian"));
    fireEvent.change(field, { target: { value: long } });
    expect(field.getAttribute("aria-invalid")).toBe("true");
    fireEvent.blur(field);
    fireEvent.click(screen.getByRole("button", { name: "Make default" }));
    expect(save).toHaveBeenCalledWith({
      set: {
        "overlays.default_object_filter": {
          expression: "score >= 0.4",
          ranges: { ...OPEN_RANGES, confidence: { min: 0.5, max: null } },
          filter: { pedestrian: false },
        },
      },
    });
  });

  it("has no class section for a lane whose file calls for no classes", () => {
    setup({}, { ...READY, filter: [] });
    tab("Filter");
    expect(screen.queryByRole("group", { name: "Classes" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Filter expression" })).toBeTruthy();
  });

  it("filters a long class list by name while keeping Show all and None over every class", () => {
    const many = ["person", "car", "truck", "bus", "bicycle", "motorcycle", "license_plate"].map(
      (id) => ({ id, label: id.replace("_", " "), default_enabled: true }),
    );
    const { onChange } = setup({}, { ...READY, filter: many });
    tab("Filter");
    const search = screen.getByRole("searchbox", { name: "Filter classes" });
    fireEvent.change(search, { target: { value: "plate" } });
    expect(screen.getAllByRole("checkbox").map((el) => el.closest("label")?.textContent)).toEqual([
      "license plate",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "None" }));
    expect(onChange).toHaveBeenLastCalledWith({
      filter: Object.fromEntries(many.map((option) => [option.id, false])),
    });
  });

  it("checks the expression at every keystroke and applies it on Enter or blur only when it compiles", () => {
    const { onChange } = setup();
    tab("Filter");
    const field = screen.getByRole("textbox", { name: "Filter expression" }) as HTMLInputElement;
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(field, { target: { value: "score >=" } });
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("alert")[0].textContent).not.toBe("");
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.blur(field);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "nonsense > 1" } });
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
    fireEvent.change(field, { target: { value: "score >= 0.4" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith({ expression: "score >= 0.4" });
    fireEvent.change(field, { target: { value: "score >= 0.5" } });
    fireEvent.blur(field);
    expect(onChange).toHaveBeenLastCalledWith({ expression: "score >= 0.5" });
  });

  it("clears the expression with an empty field and does not report an unchanged one", () => {
    const { onChange } = setup({ settings: { ...LANE_SETTINGS, expression: "score >= 0.4" } });
    tab("Filter");
    const field = screen.getByRole("textbox", { name: "Filter expression" }) as HTMLInputElement;
    expect(field.value).toBe("score >= 0.4");
    fireEvent.blur(field);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith({ expression: "" });
  });
});
