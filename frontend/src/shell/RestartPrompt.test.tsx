import { describe, expect, it, vi } from "vite-plus/test";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ErrorWire } from "../generated/api";
import type { WindowBridge } from "../client/windowBridge";
import { pickOption } from "../kit/dropdownTest";
import { installFakeSession, showShell } from "./shellHarness";

installFakeSession();

function openSettings() {
  fireEvent.keyDown(document.body, { key: ",", ctrlKey: true });
}

function saveCacheFolder() {
  openSettings();
  fireEvent.click(screen.getByRole("tab", { name: "Storage" }));
  fireEvent.change(screen.getByLabelText("Cache folder"), { target: { value: "/elsewhere" } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
}

describe("restart prompt", () => {
  it("follows a save that changed a setting needing a restart, and offers to restart on the desktop", async () => {
    const restart = vi.fn();
    window.axDevilWindow = {
      restart,
      onMaximizedChange: () => () => undefined,
      onFullScreenChange: () => () => undefined,
    } as unknown as WindowBridge;
    const save = vi.fn(async () => null);
    await showShell({ save });
    openSettings();
    pickOption(screen.getByRole("combobox", { name: "Theme" }), "Dark");
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    expect(save).toHaveBeenCalledExactlyOnceWith({ set: { "ui.theme": "dark" } });
    expect(screen.queryByRole("dialog", { name: "Restart ax-devil?" })).toBeNull();

    saveCacheFolder();
    const prompt = await screen.findByRole("dialog", { name: "Restart ax-devil?" });
    expect(prompt.textContent).toContain("Some changes take effect after a restart.");
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByRole("dialog", { name: "Restart ax-devil?" })).toBeNull();
    expect(restart).not.toHaveBeenCalled();

    saveCacheFolder();
    fireEvent.click(await screen.findByRole("button", { name: "Restart Now" }));
    expect(restart).toHaveBeenCalledOnce();
  });

  it("only says so where the app cannot restart the backend: a browser, or a desktop on one it did not start", async () => {
    window.axDevilWindow = {
      onMaximizedChange: () => () => undefined,
      onFullScreenChange: () => () => undefined,
    } as unknown as WindowBridge;
    await showShell();
    saveCacheFolder();
    await screen.findByRole("dialog", { name: "Restart ax-devil?" });
    expect(screen.queryByRole("button", { name: "Restart Now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByRole("dialog", { name: "Restart ax-devil?" })).toBeNull();
  });

  it("does not follow a refused save", async () => {
    const refused: ErrorWire = { code: "Internal", params: {}, reason: "full" };
    await showShell({ save: () => Promise.resolve(refused) });
    saveCacheFolder();
    await screen.findByText("full");
    expect(screen.queryByRole("dialog", { name: "Restart ax-devil?" })).toBeNull();
  });

  it("stays closed when a save succeeds after Settings was cancelled", async () => {
    let finish!: (outcome: ErrorWire | null) => void;
    await showShell({ save: () => new Promise((resolve) => (finish = resolve)) });
    saveCacheFolder();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => finish(null));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
