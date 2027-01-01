import { useState } from "react";
import { LOADING_DELAY_MS, useDelayedLoading } from "../kit/delayedLoading";
import type { PinFields } from "./fields";

/** Holds only still-pending pins of the same object until the loading delay expires. */
export function useHeldPinFields(
  pinFields: PinFields | undefined,
  scope: string,
): { pinFields: PinFields | undefined; showLoading: boolean } {
  const pending = pinFields !== undefined && [...pinFields.values()].includes(undefined);
  const showLoading = useDelayedLoading(pending, LOADING_DELAY_MS, scope);
  const [held, setHeld] = useState({ scope, pinFields, showLoading, shown: pinFields });
  let shown = held.shown;
  if (held.scope !== scope || held.pinFields !== pinFields || held.showLoading !== showLoading) {
    shown = pinFields;
    if (pending && !showLoading && held.scope === scope && held.shown) {
      const current = new Map(pinFields);
      for (const [key, field] of current)
        if (field === undefined) current.set(key, held.shown.get(key));
      shown = current;
    }
    setHeld({ scope, pinFields, showLoading, shown });
  }
  return { pinFields: shown, showLoading };
}
