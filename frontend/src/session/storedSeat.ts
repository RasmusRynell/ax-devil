import type { Credential } from "../client/access";
import type { Entry } from "./connection";

/** The tab's seat (its session and resume token), so a reload within the grace period takes it back. Another tab has its own. */
export const STORED_SEAT = "ax-devil.seat";
export interface StoredSeat {
  session: string;
  token: string;
  entry: Entry["kind"];
}

/** A resume token authenticates on its own. Never carry it across roles or into a different Join Link's session. */
export function readStoredSeat(held: Credential | null): StoredSeat | null {
  const stored = window.sessionStorage.getItem(STORED_SEAT);
  if (!stored) return null;
  const seat = JSON.parse(stored) as StoredSeat;
  if (held?.kind === "join")
    return seat.entry === "join" && seat.session === held.session ? seat : null;
  return seat.entry === "own" || seat.entry === "attach" ? seat : null;
}
