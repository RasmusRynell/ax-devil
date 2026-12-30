/**
 * Whether the login saved with a stream gets into its camera. The backend answers from the stream's own resolved
 * login and sends nothing to a host the user has not started or confirmed (no content then), and asks a camera at
 * most once in a while, so asking again is cheap.
 */

import { useEffect, useRef, useState } from "react";
import { ask } from "../client/ask";
import type { NetworkRow } from "../generated/api";
import type { Camera, Stream } from "./cameras";

/** What signing in with each stream's own login found, by item; a stream the backend knows nothing of has none. */
export type Checks = ReadonlyMap<string, NetworkRow>;

const NONE: Checks = new Map();

type Check = {
  session: string;
  generation: number;
  open: boolean;
  scan: number;
  controller: AbortController;
};

/**
 * Checks each resolved stream with a recipe, again when it is resolved anew, started, stopped or rescanned.
 * A null session disables checks.
 */
export function useLoginChecks(
  cameras: readonly Camera[],
  session: string | null,
  scan: number,
): Checks {
  const [checks, setChecks] = useState<Checks>(NONE);
  const asked = useRef(new Map<string, Check>());
  useEffect(() => {
    const active = asked.current;
    return () => {
      for (const { controller } of active.values()) controller.abort();
      active.clear();
    };
  }, []);
  useEffect(() => {
    const wanted = new Map<string, Stream>();
    if (session)
      for (const stream of cameras.flatMap(({ streams }) => streams)) {
        if (stream.state === "ready" && stream.recipe) wanted.set(stream.id, stream);
      }
    const obsolete = new Set<string>();
    for (const [item, prior] of asked.current) {
      const stream = wanted.get(item);
      // A refresh keeps a refusal in force. Even a password-only edit gets a new generation.
      if (stream && prior.session === session && prior.generation === stream.generation) {
        if (prior.open === stream.open && prior.scan === scan) continue;
      } else obsolete.add(item);
      prior.controller.abort();
      asked.current.delete(item);
    }
    if (obsolete.size)
      setChecks((now) => new Map([...now].filter(([item]) => !obsolete.has(item))));
    if (!session) return;
    for (const [item, { generation, open }] of wanted) {
      if (asked.current.has(item)) continue;
      const controller = new AbortController();
      asked.current.set(item, { session, generation, open, scan, controller });
      void ask("POST /api/live/check", {
        request: { session, item },
        signal: controller.signal,
      }).then(
        (answer) => {
          // A stop and restart can reuse the same generation, but never the same request.
          if (controller.signal.aborted || !answer.ok) return;
          setChecks((now) => {
            const next = new Map(now);
            if (answer.value) next.set(item, answer.value);
            else next.delete(item);
            return next;
          });
        },
        () => undefined, // The request was aborted.
      );
    }
  }, [cameras, session, scan]);
  return session ? checks : NONE;
}
