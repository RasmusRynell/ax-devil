import { createContext, useId, useMemo, useState } from "react";
import { Checkbox } from "../kit/Fields";
import { Form, FormInput, FormRow, FormSelect } from "../kit/Form";
import { Slider } from "../kit/Slider";
import { DEFAULT_DIFFERENCES, unchangedRows, type DifferenceOptions } from "../present";
import type { LaneFrame } from "./contract";
import type { LaneState } from "./lanes";

type Frames = readonly (LaneFrame | undefined)[];

/** Reuse both masks while sticky samples repeat, even when their opacity changes. */
export function differenceFilter(a: number, b: number, options: DifferenceOptions) {
  let cached:
    | { a: LaneFrame["columns"]; b: LaneFrame["columns"]; left: Uint8Array; right: Uint8Array }
    | undefined;
  return (frames: Frames): Frames => {
    const x = frames[a],
      y = frames[b];
    if (!x || !y) {
      cached = undefined;
      return frames;
    }
    if (cached?.a !== x.columns || cached.b !== y.columns) {
      cached = { a: x.columns, b: y.columns, ...unchangedRows(x.columns, y.columns, options) };
    }
    const result = frames.slice();
    result[a] = { ...x, unchanged: cached.left };
    result[b] = { ...y, unchanged: cached.right };
    return result;
  };
}

interface Controls {
  active: boolean;
  peers: [string, string][];
  peer: string;
  choose: (peer: string, enabled: boolean) => void;
  options: DifferenceOptions;
  change: (changes: Partial<DifferenceOptions>) => void;
}

/** A comparison belongs to the pair, not either lane's saved style. */
export const DiffContext = createContext<Controls | null>(null);

/** Offer a single comparison between visible overlays in this viewer. */
export function useDifferences(
  lanes: readonly LaneState[],
  shown: readonly number[],
  names?: ReadonlyMap<string, string>,
) {
  const [pair, setPair] = useState<{ left: string; right: string; enabled: boolean } | null>(null);
  const [options, setOptions] = useState(DEFAULT_DIFFERENCES);
  const available = shown.filter((i) => lanes[i].source !== null);
  const selected = (slot?: string) => available.find((i) => lanes[i].slot === slot);
  let a = selected(pair?.left);
  let b = selected(pair?.right);
  if (pair?.enabled && (a === undefined || b === undefined) && available.length === 2) {
    [a, b] = available;
  }
  const comparison = useMemo(
    () => (pair?.enabled && a !== undefined && b !== undefined ? { a, b, options } : null),
    [a, b, pair?.enabled, options],
  );
  const filter = useMemo(
    () =>
      comparison ? differenceFilter(comparison.a, comparison.b, comparison.options) : undefined,
    [comparison],
  );
  const controls = (index: number): Controls | null => {
    if (available.length < 2 || !available.includes(index)) return null;
    const slot = lanes[index].slot;
    const peers = available
      .filter((i) => i !== index)
      .map((i): [string, string] => {
        const other = lanes[i].label;
        return [lanes[i].slot, names?.get(other) ?? other];
      });
    const other = index === a ? b : index === b ? a : undefined;
    return {
      active: other !== undefined && !!filter,
      peers,
      peer: other === undefined ? peers[0][0] : lanes[other].slot,
      choose: (peer, enabled) => setPair({ left: slot, right: peer, enabled }),
      options,
      change: (changes) => setOptions((now) => ({ ...now, ...changes })),
    };
  };
  return { filter, controls, comparison, enabled: !!pair?.enabled, disable: () => setPair(null) };
}

/** Live controls for both lanes of the comparison. */
export function LaneMenuDiff({ active, peers, peer, choose, options, change }: Controls) {
  const box = useId(),
    confidence = useId();
  return (
    <div className="flex flex-col gap-s">
      <div className="flex flex-wrap gap-m">
        <Checkbox
          leading
          label="Differences only"
          help="Counts include all objects, even those hidden by lane filters."
          checked={active}
          onChange={(enabled) => choose(peer, enabled)}
        />
        <Checkbox
          leading
          label="Boxes"
          checked={options.boxes}
          onChange={(boxes) => change({ boxes })}
        />
        <Checkbox
          leading
          label="Class"
          checked={options.classification}
          onChange={(classification) => change({ classification })}
        />
        <Checkbox
          leading
          label="Confidence"
          checked={options.confidence}
          onChange={(confidence) => change({ confidence })}
        />
      </div>
      <Form>
        <FormSelect
          label="Compare with"
          value={peer}
          options={peers}
          onChange={(next) => choose(next, true)}
        />
        <FormSelect<DifferenceOptions["match"]>
          label="Match by"
          value={options.match}
          options={[
            ["spatial", "Box overlap"],
            ["id", "Object ID"],
          ]}
          help="Box overlap pairs objects at 50% IoU or higher, ignoring IDs."
          onChange={(match) => change({ match })}
        />
        {options.boxes && (
          <FormRow label="Minimum IoU" id={box}>
            <Slider
              id={box}
              label="Minimum IoU"
              help="Hide a pair only when its bounding boxes overlap by at least this much. 100% requires identical boxes."
              min={50}
              max={100}
              step={1}
              value={options.minimumOverlap}
              format={(v) => `${v}%`}
              onChange={(minimumOverlap) => change({ minimumOverlap })}
            />
          </FormRow>
        )}
        {options.confidence && (
          <FormRow label="Confidence gap" id={confidence}>
            <Slider
              id={confidence}
              label="Confidence gap"
              min={0}
              max={1}
              step={0.01}
              value={options.tolerance}
              onChange={(tolerance) => change({ tolerance })}
            />
          </FormRow>
        )}
        <FormInput
          label="Attributes"
          value={options.attributes}
          placeholder="Comma-separated names"
          onChange={(attributes) => change({ attributes })}
        />
      </Form>
    </div>
  );
}
