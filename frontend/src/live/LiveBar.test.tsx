import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LiveBar } from "./LiveBar";
import { REST, viewOf, type LiveView } from "./view";

afterEach(cleanup);

const liveView = (change: Partial<LiveView> = {}): LiveView => ({
  ...viewOf({ ...REST, status: "ready", video: { status: "Live" } }),
  ...change,
});

function setup(
  change: Partial<LiveView> = {},
  { disabled = false, toolsOpen = false }: { disabled?: boolean; toolsOpen?: boolean } = {},
) {
  const controls = {
    pause: vi.fn(),
    resume: vi.fn(),
    retry: vi.fn(),
  };
  const onToggle = vi.fn();
  const tools = { open: toolsOpen, shortcuts: { "media-tools": "I" }, onToggle };
  const result = render(
    <LiveBar view={liveView(change)} controls={controls} disabled={disabled} tools={tools} />,
  );
  return { controls, tools, ...result };
}

describe("live bar", () => {
  it("toggles pause/resume and Media tools, keeping PAUSED visible in the docked toolbar", () => {
    const { controls, tools, rerender } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(controls.pause).toHaveBeenCalledTimes(1);

    const mediaTools = screen.getByRole("button", { name: "Media tools" });
    expect(mediaTools.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(mediaTools);
    expect(tools.onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <LiveBar
        view={liveView({ paused: true })}
        controls={controls}
        disabled={false}
        tools={{ ...tools, open: true }}
      />,
    );
    const paused = screen.getByText("PAUSED");
    expect(screen.getByRole("toolbar", { name: "Live" }).contains(paused)).toBe(true);
    expect(screen.getByRole("button", { name: "Media tools" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(controls.resume).toHaveBeenCalledTimes(1);
  });

  it("disables Pause and Retry for a following seat while keeping Media tools enabled", () => {
    const { controls, tools } = setup(
      { overlay: { status: "Failed", reason: "SourceUnavailable" } },
      { disabled: true },
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Pause" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    const mediaTools = screen.getByRole("button", { name: "Media tools" }) as HTMLButtonElement;
    expect(mediaTools.disabled).toBe(false);
    fireEvent.click(mediaTools);
    expect(tools.onToggle).toHaveBeenCalledTimes(1);
    expect(controls.retry).not.toHaveBeenCalled();
  });

  it("surfaces advisory live warnings such as disabled object snapshots", () => {
    setup({ liveWarnings: ["ObjectSnapshotDisabled"] });
    expect(screen.getByRole("alert").textContent).toContain("Object snapshots are disabled");
  });
});
