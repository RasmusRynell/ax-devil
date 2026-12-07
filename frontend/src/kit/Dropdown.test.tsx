import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Dropdown, rankOptions, type DropdownOption } from "./Dropdown";
import { Select } from "./Fields";

afterEach(cleanup);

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
      { value: "prefix", label: "MOT Challenge" },
      { value: "exact", label: "mot" },
      { value: "disabled", label: "mot", disabled: true },
    ];
    expect(rankOptions(options, "mot").map((o) => o.value)).toEqual([
      "exact",
      "prefix",
      "word",
      "sub",
      "subseq",
    ]);
    expect(rankOptions(options, "   ")).toBe(options);
  });

  it("matches case-insensitively and returns nothing when no option matches", () => {
    expect(rankOptions(CHOICES, "CHAL").map((o) => o.value)).toEqual(["mot"]);
    expect(rankOptions(CHOICES, "mc").map((o) => o.value)).toEqual(["mot"]);
    expect(rankOptions(CHOICES, "zzzz")).toEqual([]);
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

  it("offers matching choices while keeping arbitrary text in freeText mode", () => {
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
    expect(box.value).toBe("640x480");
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
    fireEvent.focus(box);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "MOT Challenge" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
