import { fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vite-plus/test";
import { AccessContext } from "../client/access";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import type { CatalogInfoWire, LaneStatusWire } from "../generated/api";
import type { SettingsApi } from "../client/settings";
import type { CadenceWire } from "../stream/protocol";
import { LANE_SETTINGS } from "./fakeOpened";
import { LaneMenu } from "./LaneMenu";
import { LaneSet, type LaneSettings, type LaneState } from "./lanes";

/** What the lane menu's tests share: a lane of two classes, the catalogs on offer, and a menu rendered over fake settings. */

export const CATALOGS = [
  { id: "built-in:standard", name: "Standard", description: "" },
  { id: "built-in:tracking", name: "Tracking", description: "" },
  { id: "user:night.json", name: "Standard", description: "" },
];

export const READY: Extract<LaneStatusWire, { status: "Ready" }> = {
  status: "Ready",
  bases: ["Frame"],
  default_basis: "Frame",
  filter: [
    { id: "pedestrian", label: "Pedestrian", default_enabled: true },
    { id: "static", label: "Static person", default_enabled: false },
  ],
  warnings: [],
  samples: 12,
  data_revision: 1,
  alignment: null,
  mean_sample_bytes: 100,
  ingest: { state: "Complete" },
};

export const ALL_FEATURES = 0b1_1111_1111;

export interface Backend {
  catalogs?: CatalogInfoWire[];
  /** The Personal setting `overlays.default_catalog`. */
  defaultCatalog?: string;
}

/** Feed each edit back through the same LaneSet as playback before the next interaction. */
export function setup(
  lane: Partial<LaneState> = {},
  status: LaneStatusWire = READY,
  save: SettingsApi["apply"] = vi.fn(async () => null),
  cadence: CadenceWire | null = null,
  { catalogs = CATALOGS, defaultCatalog = "" }: Backend = {},
) {
  const onApplyAll = vi.fn();
  const state: LaneState = {
    label: "DPM",
    slot: "DPM",
    source: 0,
    status,
    settings: LANE_SETTINGS,
    policyRevision: 1,
    pending: false,
    look: { themes: ["night"], features: ALL_FEATURES },
    catalogRevision: 1,
    ...lane,
  };
  const lanes = new LaneSet();
  lanes.open([state], state.settings);
  let shown = state;
  const onChange = vi.fn((edit: Partial<LaneSettings>) => {
    lanes.set(0, edit);
    rendered.rerender(menu());
  });
  const menu = () => (
    <AccessContext.Provider value={{ owner: true }}>
      <FakeSettings
        apply={save}
        state={{
          ...DEFAULT_SETTINGS,
          values: { ...DEFAULT_SETTINGS.values, "overlays.default_catalog": defaultCatalog },
        }}
      >
        <LaneMenu
          lane={{ ...shown, settings: lanes.states[0].settings }}
          catalogs={catalogs}
          cadence={cadence}
          onChange={onChange}
          onApplyAll={onApplyAll}
        />
      </FakeSettings>
    </AccessContext.Provider>
  );
  const rendered = render(menu());
  const show = (change: Partial<LaneState>) => {
    shown = { ...state, ...change };
    if (change.settings) lanes.set(0, change.settings);
    rendered.rerender(menu());
  };
  return { onChange, onApplyAll, save, show, ...rendered };
}

/** Opens a tab by name; the Filter tab's name carries its count of changed controls. */
export const tab = (name: string) =>
  fireEvent.click(screen.getByRole("tab", { name: new RegExp(`^${name}( \\d+)?$`) }));
export const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
