import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AccessContext } from "../client/access";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import { PathPickerProvider } from "../client/pickPath";
import type { SettingsApi } from "../client/settings";
import type { SettingsState } from "../generated/api";
import { pickOption } from "../kit/dropdownTest";
import { SettingsDialog } from "./SettingsDialog";

beforeEach(() => {
  const decoder = (handler: string, display_name: string, live: boolean) => ({
    handler,
    display_name,
    extensions: [],
    options: [],
    live,
  });
  vi.stubGlobal("fetch", async () =>
    Response.json({
      decoders: [decoder("ADF_V1_FRAME", "ADF v1 frame", true), decoder("MOT", "MOT", false)],
      resolvers: [],
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openSettings({
  owner = true,
  values = {},
  file,
}: {
  owner?: boolean;
  values?: Partial<SettingsState["values"]>;
  file?: SettingsState["file"];
} = {}) {
  const apply = vi.fn<SettingsApi["apply"]>().mockResolvedValue(null);
  const restart = vi.fn();
  const state = { ...DEFAULT_SETTINGS, file, values: { ...DEFAULT_SETTINGS.values, ...values } };
  function Host() {
    const [open, setOpen] = useState(true);
    return open && <SettingsDialog onClose={() => setOpen(false)} onRestartNeeded={restart} />;
  }
  render(
    <AccessContext value={{ owner }}>
      <FakeSettings state={state} apply={apply}>
        <PathPickerProvider>
          <Host />
        </PathPickerProvider>
      </FakeSettings>
    </AccessContext>,
  );
  return { apply, restart };
}

// The other pages stay mounted, including fields with the same label.
function page(name: string) {
  fireEvent.click(screen.getByRole("tab", { name }));
  return within(screen.getByRole("tabpanel", { name }));
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
async function save() {
  click("OK");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

it("keeps server settings and credentials out of the dialog opened through a join link", () => {
  openSettings({ owner: false });
  expect(screen.getByRole("combobox", { name: "Theme" })).toBeTruthy();
  expect(screen.queryByRole("tab", { name: "Stream defaults" })).toBeNull();
  expect(screen.queryByLabelText("Broker password")).toBeNull();
  expect(screen.queryByLabelText("Cache folder")).toBeNull();
});

it("shows the configuration file and version when the Owner has them", () => {
  openSettings({ file: { path: "/home/me/settings.json", version: 3 } });
  const advanced = page("Advanced");
  expect(advanced.getByText("/home/me/settings.json")).toBeTruthy();
  expect(advanced.getByText("3")).toBeTruthy();
});

it("shows saved password references and warns when replacing them with plain text", () => {
  openSettings();
  for (const [tab, label, reference] of [
    ["Stream defaults", "Password", "$AX_DEVIL_TARGET_PASS"],
    ["Analytics", "Broker password", "$AX_DEVIL_MQTT_BROKER_PASS"],
  ]) {
    const panel = page(tab);
    const password = panel.getByLabelText(label) as HTMLInputElement;
    expect(password.value).toBe(reference);
    expect(password.type).toBe("text");
    expect(panel.queryByText(/^Saved as plain text/)).toBeNull();
    fireEvent.change(password, { target: { value: "replacement" } });
    expect(password.type).toBe("password");
    expect(password.getAttribute("aria-describedby")).toBe(
      panel.getByText(/^Saved as plain text/).id,
    );
  }
});

it("masks a saved literal and sends only the edited protocol, port and password references", async () => {
  const { apply } = openSettings({ values: { "camera.password": { state: "literal" } } });
  const panel = page("Stream defaults");
  const password = panel.getByLabelText("Password") as HTMLInputElement;
  expect(password.type).toBe("password");
  expect(password.value).toBe("");
  expect(password.placeholder).toMatch(/^•+$/);
  expect(panel.getByText(/^Saved as plain text/)).toBeTruthy();
  fireEvent.change(password, { target: { value: "$CAM_PASSWORD" } });
  expect(password.type).toBe("text");
  expect(password.getAttribute("aria-describedby")).toBeNull();
  expect(panel.queryByText(/^Saved as plain text/)).toBeNull();
  fireEvent.click(panel.getByRole("radio", { name: "HTTP" }));
  fireEvent.change(panel.getByLabelText("RTSP port"), { target: { value: "$PORT" } });
  await save();
  expect(apply).toHaveBeenCalledExactlyOnceWith({
    set: {
      "camera.protocol": "http",
      "camera.rtsp_port": "$PORT",
      "camera.password": "$CAM_PASSWORD",
    },
  });
});

it("returns to the refused field and keeps edits from other pages for the corrected save", async () => {
  const { apply } = openSettings();
  apply.mockResolvedValueOnce({
    code: "InvalidRequest",
    params: {},
    location: "camera.rtsp_port",
    reason: "Port out of range",
  });
  const port = page("Stream defaults").getByLabelText("RTSP port");
  fireEvent.change(port, { target: { value: "70000" } });
  fireEvent.click(page("General").getByLabelText("Show lane names"));
  click("OK");
  const panel = within(await screen.findByRole("tabpanel", { name: "Stream defaults" }));
  expect(panel.getByRole("alert").textContent).toBe("Port out of range");
  const edit = panel.getByLabelText("RTSP port");
  expect(edit).toHaveProperty("value", "70000");
  fireEvent.change(edit, { target: { value: "08554" } });
  await save();
  expect(apply).toHaveBeenLastCalledWith({
    set: { "camera.rtsp_port": 8554, "overlays.lane_names": false },
  });
});

it("offers only live decoders and lets the Owner save a custom decoder", async () => {
  const { apply } = openSettings();
  const field = page("Stream defaults").getByLabelText("RTSP decoder") as HTMLInputElement;
  await waitFor(() => expect(field.list?.options).toHaveLength(1));
  expect(field.list?.options[0]).toMatchObject({ value: "ADF_V1_FRAME", label: "ADF v1 frame" });
  fireEvent.change(field, { target: { value: "MY_PLUGIN_DECODER" } });
  await save();
  expect(apply).toHaveBeenCalledExactlyOnceWith({
    set: { "camera.rtsp_handler": "MY_PLUGIN_DECODER" },
  });
});

it("stages the chosen cache folder and requests a restart on save", async () => {
  vi.stubGlobal("axDevilWindow", { pickFolder: async () => "/mnt/cache" });
  const { apply, restart } = openSettings();
  const storage = page("Storage");
  click("Choose Cache folder");
  await waitFor(() =>
    expect(storage.getByLabelText("Cache folder")).toHaveProperty("value", "/mnt/cache"),
  );
  expect(apply).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  await save();
  expect(apply).toHaveBeenCalledExactlyOnceWith({ set: { "storage.cache_dir": "/mnt/cache" } });
  expect(restart).toHaveBeenCalledOnce();
});

describe("video cache", () => {
  function manual() {
    const { apply } = openSettings({ values: { "playback.video_cache": 1537 } });
    page("Playback");
    return apply;
  }
  const allowance = () => screen.getByRole("spinbutton", { name: "Total allowance (GiB)" });
  const mode = () => screen.getByRole("combobox", { name: "Video cache" });

  it("preserves the exact MiB behind rounded Manual text across Auto and a page switch", async () => {
    const apply = manual();
    expect(allowance()).toHaveProperty("value", "1.50");
    pickOption(mode(), "Auto");
    expect(screen.queryByRole("spinbutton")).toBeNull();
    page("General");
    page("Playback");
    expect(mode()).toHaveProperty("value", "Auto");
    pickOption(mode(), "Manual");
    expect(allowance()).toHaveProperty("value", "1.50");
    await save();
    expect(apply).not.toHaveBeenCalled();
  });

  it("increases a manual allowance by a quarter GiB", async () => {
    const apply = manual();
    fireEvent.keyDown(allowance(), { key: "ArrowUp" });
    expect(allowance()).toHaveProperty("value", "1.75");
    await save();
    expect(apply).toHaveBeenCalledExactlyOnceWith({ set: { "playback.video_cache": 1792 } });
  });

  it("rounds a typed GiB allowance to the nearest MiB", async () => {
    const apply = manual();
    fireEvent.change(allowance(), { target: { value: "1.51" } });
    await save();
    expect(apply).toHaveBeenCalledExactlyOnceWith({ set: { "playback.video_cache": 1546 } });
  });
});

describe("scan logins", () => {
  const logins = [{ id: "a1", user: "root", password: { state: "literal" as const } }];
  const values = { "scan.logins": logins };

  it("stages new logins without replacing saved passwords", async () => {
    const { apply } = openSettings({ values });
    const panel = page("Network scan");
    click("Add login");
    fireEvent.change(panel.getAllByLabelText("Username")[1], { target: { value: " ops " } });
    fireEvent.change(panel.getAllByLabelText("Password")[1], { target: { value: "$OPS" } });
    expect(apply).not.toHaveBeenCalled();
    await save();
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      set: { "scan.logins": [...logins, { user: "ops", password: "$OPS" }] },
    });
  });

  it("discards login removal on Cancel", () => {
    const { apply } = openSettings({ values });
    page("Network scan");
    click("Remove login");
    click("Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("keyboard shortcuts", () => {
  function openWithPendingSave() {
    const { apply } = openSettings();
    let resolve!: (value: null) => void;
    apply.mockReturnValueOnce(
      new Promise<null>((done) => {
        resolve = done;
      }),
    );
    return { apply, finish: () => act(async () => resolve(null)) };
  }

  function saveShortcut() {
    click("Keyboard shortcuts");
    const editor = screen.getByRole("dialog", { name: "Keyboard Shortcuts" });
    fireEvent.click(within(editor).getByRole("button", { name: "Clear Exit" }));
    fireEvent.click(within(editor).getByRole("button", { name: "OK" }));
    return editor;
  }

  it("saves shortcuts separately and sends only the staged setting on OK", async () => {
    const { apply } = openSettings();
    fireEvent.click(screen.getByLabelText("Show lane names"));
    saveShortcut();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull(),
    );
    expect(apply).toHaveBeenCalledExactlyOnceWith({ shortcutsSet: { exit: null } });
    await save();
    expect(apply).toHaveBeenLastCalledWith({ set: { "overlays.lane_names": false } });
  });

  it("keeps the editor open while saving and preserves its write when Settings is cancelled", async () => {
    const { apply, finish } = openWithPendingSave();
    const editor = saveShortcut();
    fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
    fireEvent(editor, new Event("cancel", { cancelable: true }));
    expect(screen.getByRole("dialog", { name: "Keyboard Shortcuts" })).toBe(editor);
    await finish();
    expect(screen.queryByRole("dialog", { name: "Keyboard Shortcuts" })).toBeNull();
    click("Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apply).toHaveBeenCalledExactlyOnceWith({ shortcutsSet: { exit: null } });
  });

  it("blocks opening shortcuts while Settings is saving", async () => {
    const { finish } = openWithPendingSave();
    fireEvent.click(screen.getByLabelText("Show lane names"));
    click("OK");
    expect(screen.getByRole("button", { name: "Keyboard shortcuts" })).toHaveProperty(
      "disabled",
      true,
    );
    await finish();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
