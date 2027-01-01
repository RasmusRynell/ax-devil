import { useEffect, useState } from "react";
import { apiFetch, failWith } from "../client/api";
import { linesOf } from "../client/lines";
import type { CameraProperty, LiveConnection } from "../generated/api";
import { reasonText } from "./words";

type Sound = Extract<CameraProperty, { kind: "sound" }>;
interface Properties {
  status: string;
  health: Map<string, boolean | null>;
  sound: Map<string, Sound>;
}

function empty(status: string): Properties {
  return { status, health: new Map(), sound: new Map() };
}

function update(state: Properties, event: CameraProperty): Properties {
  switch (event.kind) {
    case "listening":
      return empty("Waiting for camera properties…");
    case "failed":
      return empty(reasonText(event.reason));
    case "interrupted":
      return empty(`Interrupted: ${reasonText(event.reason)}`);
    case "health":
      return {
        ...state,
        status: "",
        health: new Map(state.health).set(event.condition, event.active),
      };
    case "sound": {
      const sound = new Map(state.sound);
      if (!sound.has(event.input) && sound.size >= 64) return empty("Too many audio inputs");
      sound.set(event.input, event);
      return { ...state, status: "", sound };
    }
  }
}

/** Current properties only: a new subscription, gap or disconnect invalidates every previous value. */
export function useCameraEvents(connection: LiveConnection) {
  const body = JSON.stringify(connection);
  const [state, setState] = useState(() => empty("Connecting…"));
  useEffect(() => {
    const stop = new AbortController();
    async function follow() {
      try {
        const response = await apiFetch("/api/live/events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal: stop.signal,
        });
        if (!response.ok) return await failWith(response);
        for await (const line of linesOf(response)) {
          if (stop.signal.aborted) return;
          const event = JSON.parse(line) as CameraProperty;
          setState((current) => update(current, event));
          if (event.kind === "failed") return;
        }
        if (!stop.signal.aborted) setState(empty("Camera event stream closed"));
      } catch (error) {
        if (!stop.signal.aborted)
          setState(empty(error instanceof Error ? error.message : String(error)));
      }
    }
    setState(empty("Connecting…"));
    void follow();
    return () => stop.abort();
  }, [body]);
  return state;
}
