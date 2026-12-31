import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import { pickOption } from "../kit/dropdownTest";
import { InitialSetupDialog } from "./InitialSetupDialog";
import type { SettingsApi } from "../client/settings";
import { deviceStore } from "../client/deviceSettings";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute("open", "");
  };
});
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await deviceStore.reset("ui.theme");
  await deviceStore.reset("ui.text_size");
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.textSize;
});

const firstRun = {
  ...DEFAULT_SETTINGS,
  values: { ...DEFAULT_SETTINGS.values, "ui.quick_setup_done": false },
};

function open(
  state: typeof firstRun,
  save: SettingsApi["apply"],
  { onClose = () => {}, onNotice = () => {} } = {},
) {
  render(
    <FakeSettings state={state} apply={save}>
      <InitialSetupDialog onClose={onClose} onNotice={onNotice} />
    </FakeSettings>,
  );
}

const pick = (group: string, option: string) =>
  fireEvent.click(
    within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name: option }),
  );

describe("initial setup dialog", () => {
  it("previews what the agent can see without granting access until setup is confirmed", async () => {
    vi.stubGlobal("axDevilWindow", { agent: {} });
    for (const [enabled, share] of [
      [true, false],
      [true, true],
      [false, true],
    ]) {
      const save = vi.fn(async () => null);
      open(firstRun, save);
      const access = screen.getByRole("switch", { name: "AI agent access" });
      const video = screen.getByRole("switch", { name: "Include video in AI screenshots" });
      expect(screen.getByRole("img", { name: /Video included/ }).querySelector("img")).toBeTruthy();
      if (!share) {
        fireEvent.click(video);
        fireEvent.click(access);
        fireEvent.click(access);
        expect(video).toHaveProperty("checked", false);
        const preview = screen.getByRole("img", { name: /Video hidden/ });
        expect(preview.querySelector("img")).toBeNull();
        expect(preview.textContent).toContain("Frame 13");
      }
      if (!enabled) {
        fireEvent.click(access);
        expect(screen.getByRole("img", { name: "No screenshot shared" })).toBeTruthy();
      }
      expect(video).toHaveProperty("disabled", !enabled);
      expect(deviceStore.read()["ui.agent_access"]).toBeUndefined();
      expect(deviceStore.read()["ui.agent_video"]).toBeUndefined();
      fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith({
          set: {
            "ui.quick_setup_done": true,
            "ui.agent_access": enabled,
            ...(!share ? { "ui.agent_video": false } : {}),
          },
        }),
      );
      cleanup();
    }
  });

  it("previews appearance immediately and saves the choices on confirmation", async () => {
    const save = vi.fn(async () => null);
    const onClose = vi.fn();
    open(firstRun, save, { onClose });
    expect(screen.queryByRole("switch")).toBeNull();
    pick("Theme", "Dark");
    pickOption(screen.getByRole("combobox", { name: "Text size" }), "Larger");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.textSize).toBe("larger");
    expect(save).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({
      set: { "ui.theme": "dark", "ui.text_size": "larger", "ui.quick_setup_done": true },
    });
  });

  it("offers the camera protocol and shows a stored choice when reopened", async () => {
    const save = vi.fn(async () => null);
    const onClose = vi.fn();
    open(firstRun, save, { onClose });
    pick("Camera protocol", "HTTP");
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const { set } = (save.mock.calls[0] as unknown as [{ set: Record<string, unknown> }])[0];
    expect(set["camera.protocol"]).toBe("http");

    cleanup();
    open({ ...firstRun, values: { ...firstRun.values, ...set } } as typeof firstRun, save);
    expect(screen.getByRole("radio", { name: "HTTP" })).toHaveProperty("checked", true);
  });

  it("ignores another submit or Escape while saving", async () => {
    let finish: (refused: null) => void = () => {};
    const save = vi.fn(() => new Promise<null>((resolve) => (finish = resolve)));
    const onClose = vi.fn();
    open(firstRun, save, { onClose });
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finish(null));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("records itself as done when closed with Escape, and then closes without a write", async () => {
    const save = vi.fn(async () => null);
    const onClose = vi.fn();
    open(firstRun, save, { onClose });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({ set: { "ui.quick_setup_done": true } });

    cleanup();
    save.mockClear();
    open(DEFAULT_SETTINGS as typeof firstRun, save, { onClose });
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(save).not.toHaveBeenCalled();
  });
});
