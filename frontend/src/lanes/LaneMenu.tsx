import { createContext, useContext, useId, useState } from "react";
import type { CatalogInfoWire } from "../generated/api";
import { Button } from "../kit/Button";
import { Checkbox } from "../kit/Fields";
import { IconButton } from "../kit/IconButton";
import { Tabs } from "../kit/Tabs";
import type { RegisteredVideoMount } from "../plugins/registry";
import { judgedRevision, type LaneSettings, type LaneState } from "./lanes";
import { EXPORT_TIP, EXPORT_WAITS, HIDE_LANE_TIP } from "./laneContextMenu";
import { changedControls, LaneMenuFilter } from "./LaneMenuFilter";
import { LaneMenuLook } from "./LaneMenuLook";
import { DiffContext, LaneMenuDiff } from "./LaneMenuDiff";
import { LaneMenuTiming } from "./LaneMenuTiming";
import type { CadenceWire } from "../stream/protocol";
import { SECTION_HELP } from "./sectionHelp";

const TABS = ["Look", "Filter", "Timing", "Diff"] as const;

/** The video overlays a lane can show over its picture: which are on for it, and a way to turn one on or off. */
export interface LaneViews {
  views: readonly RegisteredVideoMount[];
  shown: ReadonlySet<string>;
  toggle: (view: string) => void;
}

/** What the lane menu offers of video views for the lane it is open for; none outside a viewer that offers them. */
export const LaneViewsContext = createContext<LaneViews | null>(null);

/**
 * What the user can change about one lane and its comparison: how it looks
 * (catalog, theme, features), which objects it shows (classes, an expression) and how samples are matched to frames
 * (sync, sticky). Each change goes to `onChange` as the part of the lane's settings that differs. `onHide` is absent
 * for a seat that may not change the workspace; `onApplyAll` when the viewer has no other lane to copy to.
 */
export function LaneMenu({
  lane,
  name = lane.label,
  catalogs,
  cadence,
  live = false,
  onChange,
  onHide,
  onApplyAll,
  onReload,
  onExport,
  onClose,
}: {
  lane: LaneState;
  name?: string;
  /** The catalogs the backend offers for the lane to draw with. */
  catalogs: readonly CatalogInfoWire[];
  /** How evenly the video's frames are spaced, shown with the lane's timing. */
  cadence: CadenceWire | null;
  /** A live lane has no recording to align, so its timing has no alignment. */
  live?: boolean;
  onChange: (change: Partial<LaneSettings>) => void;
  onHide?: () => void;
  /** Gives the viewer's other lanes this lane's settings, but not its visibility. */
  onApplyAll?: () => void;
  /** Asks the backend for the lane's catalog again and compiles what it answers. */
  onReload?: () => void;
  /** Exports this lane's video; `waits` while its render catalog has not loaded. Absent where nothing is exported. */
  onExport?: { run: () => void; waits: boolean };
  /** Closes the containing popover when shown inside one. */
  onClose?: () => void;
}) {
  const [tab, setTab] = useState<(typeof TABS)[number]>("Look");
  const panel = useId();
  const plugins = useContext(LaneViewsContext);
  const diff = useContext(DiffContext);
  const current = !diff && tab === "Diff" ? "Look" : tab;
  // The Filter tab counts the controls that differ from their defaults, as `Filter 2`.
  const changed = changedControls(lane);
  const names = TABS.filter((name) => name !== "Diff" || diff).map((name) =>
    name === "Filter" && changed > 0 ? `Filter ${changed}` : name,
  );
  return (
    <div className="flex w-lane-menu max-w-full flex-col gap-m">
      <div className="flex items-center justify-between gap-s">
        <span title={name} dir="rtl" className="min-w-0 truncate text-left font-semibold text-fg">
          <bdi>{name}</bdi>
        </span>
        {onClose && <IconButton icon="x" label="Close" onClick={onClose} />}
      </div>
      <Tabs
        label="Lane settings"
        tabs={names}
        active={{ [names[1]]: changed > 0, Diff: !!diff?.active }}
        help={{ [names[1]]: SECTION_HELP.filter }}
        value={names[TABS.indexOf(current)]}
        onChange={(name) => setTab(TABS[names.indexOf(name)])}
        panelId={panel}
      />
      <div id={panel} role="tabpanel" aria-label={current}>
        {current === "Diff" && diff && <LaneMenuDiff {...diff} />}
        {current === "Look" && (
          <LaneMenuLook lane={lane} catalogs={catalogs} onChange={onChange} onReload={onReload} />
        )}
        {tab === "Filter" && <LaneMenuFilter lane={lane} onChange={onChange} />}
        {tab === "Timing" && (
          <LaneMenuTiming lane={lane} cadence={cadence} live={live} onChange={onChange} />
        )}
      </div>
      {plugins && (
        <div
          role="group"
          aria-label="Views"
          className="flex flex-col gap-s border-t border-line pt-m"
        >
          {plugins.views.map((plugin) => (
            <Checkbox
              key={plugin.fullId}
              label={plugin.title}
              checked={plugins.shown.has(plugin.fullId)}
              onChange={() => plugins.toggle(plugin.fullId)}
            />
          ))}
        </div>
      )}
      {(onApplyAll || onHide || onExport) && (
        <div className="flex flex-wrap gap-s border-t border-line pt-m">
          {onApplyAll && (
            <Button
              disabled={judgedRevision(lane, catalogs) === undefined}
              title="Copy these settings to the other lanes of this viewer; each keeps its visibility"
              onClick={onApplyAll}
            >
              Apply to all lanes
            </Button>
          )}
          {onExport && (
            <Button
              disabled={onExport.waits}
              title={onExport.waits ? EXPORT_WAITS : EXPORT_TIP}
              onClick={onExport.run}
            >
              Export video
            </Button>
          )}
          {onHide && (
            <Button icon="eye-off" title={HIDE_LANE_TIP} onClick={onHide}>
              Hide lane
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
