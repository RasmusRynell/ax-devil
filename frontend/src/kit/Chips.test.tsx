import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Chip, ChoiceChips, ToggleChip } from "./Chips";

afterEach(cleanup);

describe("chips", () => {
  it("are focusable buttons only when clickable, and their keys do not run app shortcuts", () => {
    const onClick = vi.fn();
    const heard = vi.fn();
    render(
      <div onKeyDown={heard} onKeyUp={heard}>
        <Chip tone="caution">Static</Chip>
        <Chip tone="success" onClick={onClick}>
          Live
        </Chip>
      </div>,
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
    const chip = screen.getByRole("button", { name: "Live" });
    fireEvent.click(chip);
    expect(onClick).toHaveBeenCalledTimes(1);

    for (const key of [" ", "Enter"]) {
      fireEvent.keyDown(chip, { key });
      fireEvent.keyUp(chip, { key });
    }
    expect(heard).not.toHaveBeenCalled();
    fireEvent.keyDown(chip, { key: " ", ctrlKey: true });
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("toggle independently and not while disabled", () => {
    function Row() {
      const [on, setOn] = useState({ video: false, live: false });
      return (
        <>
          <ToggleChip checked={on.video} onChange={(video) => setOn({ ...on, video })}>
            Video
          </ToggleChip>
          <ToggleChip checked={on.live} onChange={(live) => setOn({ ...on, live })}>
            Live
          </ToggleChip>
          <ToggleChip checked={false} disabled onChange={() => on}>
            Off
          </ToggleChip>
        </>
      );
    }
    render(<Row />);
    const [video, live, off] = screen.getAllByRole("checkbox");
    expect([video, live].map((box) => (box as HTMLInputElement).checked)).toEqual([false, false]);
    fireEvent.click(video!);
    fireEvent.click(live!);
    fireEvent.click(video!);
    expect([video, live].map((box) => (box as HTMLInputElement).checked)).toEqual([false, true]);
    expect((off as HTMLInputElement).disabled).toBe(true);
  });
});

describe("choice chips", () => {
  const options = [
    ["https", "HTTPS"],
    ["http", "HTTP"],
  ] as const;

  it("keep exactly one chosen, and choosing the current one does nothing", () => {
    const onChange = vi.fn();
    render(<ChoiceChips label="Protocol" options={options} value="http" onChange={onChange} />);
    const selected = screen.getByRole("radio", { checked: true });
    expect(selected).toBe(screen.getByRole("radio", { name: "HTTP" }));
    fireEvent.click(selected);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "HTTPS" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("https");
  });

  it("choose the first option for an unknown value, and keep arrow keys from the shortcuts", () => {
    const heard = vi.fn();
    const onChange = vi.fn();
    const choices = () => (
      <div onKeyDown={heard} onKeyUp={heard}>
        <ChoiceChips label="Protocol" options={options} value="unknown" onChange={onChange} />
      </div>
    );
    const { rerender } = render(choices());
    rerender(choices());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("https");
    const first = screen.getByRole("radio", { name: "HTTPS", checked: true });
    fireEvent.keyDown(first, { key: "ArrowRight" });
    fireEvent.keyUp(first, { key: "ArrowRight" });
    expect(heard).not.toHaveBeenCalled();
  });
});
