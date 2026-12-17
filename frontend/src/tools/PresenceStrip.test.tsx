import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { PresenceStrip } from "./PresenceStrip";

afterEach(cleanup);

describe("presence strip", () => {
  it("asks for the frame under a click, kept within the video", () => {
    const onSeek = vi.fn();
    render(<PresenceStrip spans={[[10, 20]]} frames={100} category="car" onSeek={onSeek} />);
    const strip = screen.getByRole("slider", { name: "Presence" });
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue({ left: 10, width: 200 } as DOMRect);
    for (const x of [110, 400, 0]) fireEvent.click(strip, { clientX: x });
    expect(onSeek.mock.calls).toEqual([[50], [99], [0]]);
  });

  it("moves from the frame on screen with the arrow keys, Home and End, kept within the video", () => {
    const onSeek = vi.fn();
    const shell = vi.fn();
    document.addEventListener("keydown", shell);
    render(
      <PresenceStrip spans={[[10, 20]]} frames={100} category="car" current={95} onSeek={onSeek} />,
    );
    const strip = screen.getByRole("slider", { name: "Presence" });
    expect(strip.getAttribute("aria-valuetext")).toBe("Frame 95 of 99");
    fireEvent.keyDown(strip, { key: "ArrowRight" });
    fireEvent.keyDown(strip, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(strip, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(strip, { key: "Home" });
    fireEvent.keyDown(strip, { key: "End" });
    expect(onSeek.mock.calls).toEqual([[96], [99], [85], [0], [99]]);
    expect(shell).not.toHaveBeenCalled();
    // A Ctrl combination is the shell's.
    fireEvent.keyDown(strip, { key: "ArrowRight", ctrlKey: true });
    expect(onSeek).toHaveBeenCalledTimes(5);
    expect(shell).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", shell);
  });
});
