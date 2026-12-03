import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DialogFrame } from "../kit/Dialog";
import { dropViewerFocus, focusViewer, useViewerFocus } from "./paneFocus";

afterEach(() => {
  cleanup();
  dropViewerFocus();
});

function FakePane({ viewer, active = true }: { viewer: number; active?: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  useViewerFocus(viewer, active, pane);
  return <div ref={pane} tabIndex={-1} data-testid={`pane-${viewer}`} />;
}

function Harness({ mountOnOpen }: { mountOnOpen: boolean }) {
  const [dialog, setDialog] = useState(false);
  const [hasViewer, setHasViewer] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setDialog(true)}>
        Add Video
      </button>
      <button type="button" onClick={() => setHasViewer(true)}>
        Resolve
      </button>
      {hasViewer && <FakePane viewer={1} />}
      {dialog && (
        <DialogFrame
          title="Add Video"
          onCancel={() => setDialog(false)}
          footer={
            <>
              <button type="button" onClick={() => setDialog(false)}>
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  if (mountOnOpen) setHasViewer(true);
                  focusViewer(1);
                  setDialog(false);
                }}
              >
                Add
              </button>
            </>
          }
        >
          body
        </DialogFrame>
      )}
    </>
  );
}

describe("paneFocus", () => {
  it("focuses a viewer opened by a dialog instead of restoring the opener button, while Cancel still restores it", async () => {
    render(<Harness mountOnOpen />);
    const opener = screen.getByRole("button", { name: "Add Video" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {});
    expect(document.activeElement).toBe(opener);

    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await act(async () => {});
    expect(document.activeElement).toBe(screen.getByTestId("pane-1"));
  });

  it("does not restore the opener when the viewer resolves after the dialog closes, and focuses it once it mounts", async () => {
    render(<Harness mountOnOpen={false} />);
    const opener = screen.getByRole("button", { name: "Add Video" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await act(async () => {});
    expect(document.activeElement).not.toBe(opener);

    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    expect(document.activeElement).toBe(screen.getByTestId("pane-1"));
  });

  it("moves focus from a sidebar button to an already-mounted active viewer when requested again", () => {
    render(
      <>
        <button type="button">Sidebar Entry</button>
        <FakePane viewer={1} />
      </>,
    );
    const sidebar = screen.getByRole("button", { name: "Sidebar Entry" });
    sidebar.focus();
    expect(document.activeElement).toBe(sidebar);

    act(() => focusViewer(1));
    expect(document.activeElement).toBe(screen.getByTestId("pane-1"));
  });

  it("discards a pending focus request when the pane mounts inactive", async () => {
    function BackgroundHarness() {
      const [bgMounted, setBgMounted] = useState(false);
      const [dialogOpen, setDialogOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setDialogOpen(true)}>
            Settings
          </button>
          <button type="button" onClick={() => setBgMounted(true)}>
            Mount Background
          </button>
          <FakePane viewer={2} active />
          {bgMounted && <FakePane viewer={1} active={false} />}
          {dialogOpen && (
            <DialogFrame
              title="Settings"
              onCancel={() => setDialogOpen(false)}
              footer={
                <button type="button" onClick={() => setDialogOpen(false)}>
                  Cancel
                </button>
              }
            >
              <p>Preferences</p>
            </DialogFrame>
          )}
        </>
      );
    }

    render(<BackgroundHarness />);
    // Viewer 1 was requested while still resolving, then mounted in the background while viewer 2 stayed active.
    act(() => focusViewer(1));
    fireEvent.click(screen.getByRole("button", { name: "Mount Background" }));

    const settingsButton = screen.getByRole("button", { name: "Settings" });
    settingsButton.focus();
    fireEvent.click(settingsButton);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {});

    expect(document.activeElement).toBe(settingsButton);
  });
});
