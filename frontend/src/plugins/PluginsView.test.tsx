import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AccessContext } from "../client/access";
import { KeptStateProvider } from "../kit/keptState";
import type { PluginInfo, PluginsInfo } from "../generated/api";
import { PluginViewsProvider } from "./listing";
import { PluginsView } from "./PluginsView";

const NOTHING = { settings: [], values: {}, views: [], commands: [], readers: [] };
const MOT: PluginInfo = {
  source: { kind: "built_in" },
  status: {
    state: "loaded",
    id: "builtin.mot",
    name: "mot",
    version: "0.1.0",
    rows: [{ kind: "decoder", id: "MOT_FILE", name: "MOT", detail: ".txt" }],
    ...NOTHING,
  },
};
const ACME = {
  source: { kind: "installed", manifest: "/p/acme/ax-devil-plugin.json", folder: "/p/acme" },
  status: {
    state: "loaded",
    id: "acme",
    name: "Acme",
    version: "1.4.0",
    rows: [
      { kind: "decoder", id: "acme_tracks", name: "Acme tracks", detail: ".acme.jsonl" },
      { kind: "playlist_resolver", id: "acme_runs", name: "Acme runs", detail: "" },
      { kind: "task", id: "acme_export", name: "Export", detail: "" },
      {
        kind: "encoder",
        id: "acme_out",
        name: "acme_out",
        detail: "",
        skipped: "this version has no encoders",
      },
      { kind: "gadget", id: "", name: "gadget", detail: "", skipped: "unknown kind" },
    ],
    ...NOTHING,
    settings: [
      { key: "model", label: "Model file", kind: { kind: "Text" }, required: false },
      { key: "mode", label: "Mode", kind: { kind: "Text" }, required: false, default: "auto" },
    ],
    values: { mode: "auto" },
  },
} satisfies PluginInfo;
const BROKEN: PluginInfo = {
  source: { kind: "installed", manifest: "/p/broken/ax-devil-plugin.json", folder: "/p/broken" },
  status: { state: "failed", reason: "id: 'acme' is already taken by an installed plugin" },
};

/** A backend whose installed plugins `remove` takes away; `update` shows a plugin's version as 2.0.0 and refuses a failed one. */
function backend(plugins: PluginInfo[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/plugins/remove") {
        const { target } = JSON.parse(init?.body as string) as { target: string };
        plugins = plugins.filter(
          (plugin) => plugin.source.kind !== "installed" || plugin.source.manifest !== target,
        );
      }
      if (url === "/api/plugins/update") {
        const { target } = JSON.parse(init?.body as string) as { target: string };
        const plugin = plugins.find(
          (entry) => entry.source.kind === "installed" && entry.source.manifest === target,
        );
        if (plugin?.status.state === "failed") {
          return {
            ok: false,
            status: 400,
            json: async () => ({ code: "PluginInvalid", params: {}, reason: "not valid JSON" }),
          };
        }
        plugins = plugins.map((entry) =>
          entry === plugin && entry.status.state === "loaded"
            ? { ...entry, status: { ...entry.status, version: "2.0.0" } }
            : entry,
        );
      }
      const info: PluginsInfo = { plugins };
      return { ok: true, json: async () => info };
    }),
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = () =>
  render(
    <KeptStateProvider>
      <AccessContext value={{ owner: true }}>
        <PluginViewsProvider>
          <PluginsView />
        </PluginViewsProvider>
      </AccessContext>
    </KeptStateProvider>,
  );

describe("plugins view", () => {
  it("lists failed, installed and built-in plugins, says why one failed, shows what it skipped, updates and removes, and installs only a typed folder", async () => {
    const calls = backend([MOT, ACME, BROKEN]);
    view();

    const failed = await screen.findByRole("region", { name: "Failed" });
    expect(within(failed).getByRole("alert").textContent).toContain("'acme' is already taken");
    const installed = screen.getByRole("region", { name: "Installed" });
    expect(within(installed).getByText("Acme")).toBeTruthy();
    expect(within(installed).getByText("Acme tracks")).toBeTruthy();
    expect(within(installed).getByText(".acme.jsonl")).toBeTruthy();
    expect(within(installed).getByText("Acme runs")).toBeTruthy();
    expect(within(installed).getByText("Export")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Built-in" })).getByText("MOT")).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Built-in" })).queryByRole("button", {
        name: /Update|Remove/,
      }),
    ).toBeNull();

    // What a plugin lists but the app does not use is said, one line each.
    expect(
      within(installed).getByText("encoder acme_out: this version has no encoders"),
    ).toBeTruthy();
    expect(within(installed).getByText("gadget -: unknown kind")).toBeTruthy();

    // Update reads the manifest again: a good one shows its new version, a broken one says why.
    expect(within(installed).getByText("1.4.0")).toBeTruthy();
    fireEvent.click(within(installed).getByRole("button", { name: "Update Acme" }));
    await within(installed).findByText("2.0.0");
    expect(calls).toContain("POST /api/plugins/update");
    fireEvent.click(within(failed).getByRole("button", { name: "Update broken" }));
    await screen.findByText("not valid JSON");
    expect(within(failed).getByRole("button", { name: "Remove broken" })).toBeTruthy();

    fireEvent.click(within(failed).getByRole("button", { name: "Remove broken" }));
    await vi.waitFor(() => expect(screen.queryByRole("region", { name: "Failed" })).toBeNull());
    expect(calls).toContain("POST /api/plugins/remove");
    expect(screen.getByRole("region", { name: "Installed" })).toBeTruthy();

    // Sections fold and installed rows offer Copy Manifest Path, Update and Remove on right click.
    fireEvent.contextMenu(within(installed).getByText("Acme"));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Copy Manifest Path",
      "Update",
      "Remove",
    ]);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(within(installed).getByRole("button", { name: "Installed" }));
    expect(within(installed).queryByText("Acme")).toBeNull();

    // Installing needs a folder.
    const install = screen.getByRole("button", { name: "Install" }) as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "/p/new" } });
    expect(install.disabled).toBe(false);
  });

  it("saves only edited overrides, clears deleted ones and shows the settings returned by the server", async () => {
    const posted: unknown[] = [];
    let values: Record<string, unknown> = ACME.status.values;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/plugins/settings" && init?.method === "POST") {
          posted.push(JSON.parse(init.body as string));
          values = posted.length === 1 ? { model: "/models/m.onnx", mode: "" } : ACME.status.values;
        }
        const plugins = [{ ...ACME, status: { ...ACME.status, values } }];
        return { ok: true, json: async () => ({ plugins }) };
      }),
    );
    view();
    await screen.findByDisplayValue("auto");
    const save = () =>
      screen.getByRole("button", { name: "Save Acme settings" }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Model file"), { target: { value: " m.onnx " } });
    fireEvent.click(save());
    const model = await screen.findByDisplayValue("/models/m.onnx");
    expect(save().disabled).toBe(true);
    // The returned empty text is an override. Typing the default clears it.
    fireEvent.change(screen.getByLabelText("Mode"), { target: { value: "auto" } });
    expect(save().disabled).toBe(false);
    fireEvent.change(model, { target: { value: "" } });
    fireEvent.click(save());
    await vi.waitFor(() =>
      expect(posted).toEqual([
        { plugin: ACME.source.manifest, values: { model: "m.onnx" }, merge: true },
        { plugin: ACME.source.manifest, values: { model: null, mode: null }, merge: true },
      ]),
    );
  });

  it("keeps a refused install visible after the list reloads, and recovers when the request fails outright", async () => {
    let outcome: "refused" | "unreachable" = "refused";
    let listing: PluginsInfo | Promise<PluginsInfo> = { plugins: [MOT] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== "POST") return { ok: true, json: async () => listing };
        if (outcome === "unreachable") throw new TypeError("backend restarting");
        return {
          ok: false,
          status: 400,
          json: async () => ({
            code: "PluginInvalid",
            params: {},
            reason: "no manifest in /p/new",
          }),
        };
      }),
    );
    view();
    await screen.findByRole("region", { name: "Built-in" });
    const install = screen.getByRole("button", { name: "Install" }) as HTMLButtonElement;
    const folder = screen.getByLabelText("Folder");

    let answerReload = (_info: PluginsInfo) => {};
    listing = new Promise((resolve) => (answerReload = resolve));
    fireEvent.change(folder, { target: { value: "/p/new" } });
    fireEvent.click(install);
    await screen.findByText("no manifest in /p/new");
    answerReload({ plugins: [MOT, ACME] });
    await screen.findByText("Acme");
    expect(screen.getByText("no manifest in /p/new")).toBeTruthy();

    outcome = "unreachable";
    fireEvent.click(install);
    await screen.findByText("backend restarting");
    expect(install.disabled).toBe(false);
  });

  it("keeps an installed plugin listed when an older list fetch answers after the install", async () => {
    let answerOldList = (_info: PluginsInfo) => {};
    let first = true;
    let installed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          installed = true;
          return { ok: true, json: async () => ({ plugins: [MOT, ACME] }) };
        }
        if (!first)
          return { ok: true, json: async () => ({ plugins: installed ? [MOT, ACME] : [MOT] }) };
        first = false;
        const old = await new Promise<PluginsInfo>((resolve) => (answerOldList = resolve));
        return { ok: true, json: async () => old };
      }),
    );
    view();
    fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "/p/acme" } });
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await screen.findByRole("region", { name: "Installed" });

    await act(async () => answerOldList({ plugins: [] }));
    expect(screen.getByRole("region", { name: "Installed" })).toBeTruthy();
    expect(screen.getByText("Acme")).toBeTruthy();
  });
});
