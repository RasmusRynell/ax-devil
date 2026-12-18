import { useMemo, useState } from "react";
import { LOADING_DELAY_MS, useDelayedLoading } from "../kit/delayedLoading";
import { fieldKey, type FieldId, type PinField } from "./fields";

/**
 * Keeps each pinned field's last resolved value for the same `scope` while a frame's pin
 * continuation is still in flight, up to `LOADING_DELAY_MS`. Once the delay elapses, drops held
 * values and reports `showLoading: true` so slow replies show "Loading…" instead of stale values.
 */
export function useHeldPinFields(
  pins: readonly FieldId[],
  pinFields: readonly PinField[] | undefined,
  scope: string,
): { pinFields: readonly PinField[] | undefined; showLoading: boolean } {
  const pending = pinFields !== undefined && pinFields.some((pin) => pin === undefined);
  const showLoading = useDelayedLoading(pending, LOADING_DELAY_MS, scope);
  const [held, setHeld] = useState<{
    scope: string;
    values: Map<string, Exclude<PinField, undefined>>;
  }>(() => ({ scope, values: new Map() }));

  let map = held.scope === scope ? held.values : new Map<string, Exclude<PinField, undefined>>();
  let changed = held.scope !== scope;
  if (pinFields !== undefined) {
    for (let i = 0; i < pins.length; i++) {
      const value = pinFields[i];
      if (value === undefined) continue;
      const key = fieldKey(pins[i]);
      if (map.get(key) !== value) {
        if (!changed) {
          map = new Map(map);
          changed = true;
        }
        map.set(key, value);
      }
    }
  }
  if (showLoading && map.size > 0) {
    map = new Map();
    changed = true;
  }
  if (changed) setHeld({ scope, values: map });

  const resolved = useMemo(() => {
    if (pinFields === undefined || !pending || showLoading) return pinFields;
    return pins.map((pin, i) => pinFields[i] ?? map.get(fieldKey(pin)));
  }, [pins, pinFields, pending, showLoading, map]);

  return { pinFields: resolved, showLoading };
}
