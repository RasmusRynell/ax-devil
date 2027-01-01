import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Dropdown, rankOptions, type DropdownOption } from "./Dropdown";
import { Select } from "./Fields";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CHOICES: readonly DropdownOption<string>[] = [
  { value: "auto", label: "Auto (by extension)" },
  { value: "remote", label: "Remote stream" },
  { value: "mot", label: "MOT Challenge" },
  { value: "axis-mot", label: "Axis MOT" },
  { value: "custom", label: "Custom JSON" },
  { value: "status", label: "Loading more…", disabled: true },
];

describe("rankOptions", () => {
  it("ranks exact, prefix, word prefix, substring, then subsequence and preserves order on ties", () => {
    const options: DropdownOption<string>[] = [
      { value: "subseq", label: "My Old Track" },
      { value: "sub", label: "Remote" },
      { value: "word", label: "Axis MOT" },
      { value: "prefix-first", label: "MOT Video" },
      { value: "prefix", label: "MOT Challenge" },
      { value: "exact", label: "mot" },
      { value: "disabled", label: "mot", disabled: true },
    ];
    expect(rankOptions(options, "MoT").map((o) => o.value)).toEqual([
      "exact",
      "prefix-first",
      "prefix",
      "word",
      "sub",
      "subseq",
    ]);
    expect(rankOptions(options, "   ")).toEqual(options);
  });
});

describe("Dropdown", () => {
  it("filters and selects the best match as you type, and commits on Enter or Tab/blur", () => {
    function Host() {
      const [value, setValue] = useState("auto");
      return (
        <>
          <Select
            label="Format"
            value={value}
            options={CHOICES.filter((c) => !c.disabled).map((c) => [c.value, c.label] as const)}
            onChange={setValue}
          />
          <button type="button">Next</button>
        </>
      );
    }
    render(<Host />);
    const box = screen.getByRole("combobox", { name: "Format" }) as HTMLInputElement;
    expect(box.value).toBe("Auto (by extension)");

    // Start typing directly: opens popup with best match ("MOT Challenge") active, Enter selects it.
    fireEvent.change(box, { target: { value: "mot" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "MOT Challenge",
      "Axis MOT",
      "Remote stream",
    ]);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("MOT Challenge");
    expect(screen.queryByRole("listbox")).toBeNull();

    // Typing and arrowing down selects the second match on blur/Tab.
    fireEvent.change(box, { target: { value: "mot" } });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.blur(box, { relatedTarget: screen.getByRole("button", { name: "Next" }) });
    expect(box.value).toBe("Axis MOT");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("cancels typing on Escape without changing the value or closing an ancestor", () => {
    const onChange = vi.fn();
    const ancestorKeyDown = vi.fn();
    render(
      <div onKeyDown={ancestorKeyDown}>
        <Dropdown listLabel="Format" value="auto" options={CHOICES} onChange={onChange} />
      </div>,
    );
    const box = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "mot" } });
    expect(screen.getByRole("listbox")).toBeTruthy();

    // First Escape closes the dropdown and reverts, without reaching the ancestor.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box.value).toBe("Auto (by extension)");
    expect(onChange).not.toHaveBeenCalled();
    expect(ancestorKeyDown).not.toHaveBeenCalled();

    // Second Escape (when closed) bubbles to the ancestor (e.g. Dialog or Popover).
    fireEvent.keyDown(box, { key: "Escape" });
    expect(ancestorKeyDown).toHaveBeenCalledTimes(1);
  });

  it("shows No matches when nothing matches and reverts on blur", () => {
    const onChange = vi.fn();
    render(<Dropdown listLabel="Format" value="auto" options={CHOICES} onChange={onChange} />);
    const box = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "zzzz" } });
    expect(screen.getByRole("option", { name: "No matches" })).toBeTruthy();
    fireEvent.blur(box);
    expect(box.value).toBe("Auto (by extension)");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("offers matching choices and keeps free text when a disabled status is clicked", () => {
    function Host() {
      const [value, setValue] = useState("");
      return (
        <Dropdown
          listLabel="Resolution"
          value={value}
          options={[
            { value: "", label: "Camera default" },
            { value: "1280x720", label: "1280x720" },
            { value: "720x576", label: "720x576" },
            { value: "status", label: "Could not read resolutions", disabled: true },
          ]}
          freeText
          onChange={setValue}
        />
      );
    }
    render(<Host />);
    const box = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "720" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "720x576",
      "1280x720",
    ]);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("1280x720");

    fireEvent.change(box, { target: { value: "640x480" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "Could not read resolutions" }));
    expect(box.value).toBe("640x480");
  });

  it("fits the choices above a field with too little room below", () => {
    const anchor = {
      left: 10,
      top: window.innerHeight - 60,
      bottom: window.innerHeight - 30,
      width: 200,
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(anchor as DOMRect);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400);
    render(<Dropdown value="auto" options={CHOICES} onChange={() => {}} />);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    const { top, bottom, maxHeight } = screen.getByRole("listbox").style;
    const height = parseFloat(maxHeight);
    const edge =
      top === "auto" ? window.innerHeight - parseFloat(bottom) - height : parseFloat(top);
    expect(edge).toBeGreaterThanOrEqual(0);
    expect(edge + height).toBeLessThanOrEqual(anchor.top);
    expect(height).toBeGreaterThan(window.innerHeight - anchor.bottom);
  });

  it("commits a typed match when clicking another control before blur", () => {
    const onChange = vi.fn();
    render(
      <div>
        <Dropdown value="auto" options={CHOICES} onChange={onChange} />
        <button type="button">Export</button>
      </div>,
    );
    const box = screen.getByRole("combobox");
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "mot" } });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Export" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("mot");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does not emit onChange when re-selecting the already-selected value", () => {
    const onChange = vi.fn();
    render(<Dropdown value="mot" options={CHOICES} onChange={onChange} />);
    const box = screen.getByRole("combobox");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "MOT Challenge" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
