import type { ErrorWire } from "../generated/api";
import { readStoredSeat } from "../session/storedSeat";
import { credential, sendable } from "./access";
import { reasonOf } from "./errors";

/**
 * `fetch` for this page's own backend: `path` stays relative, a server password held by this tab goes out as
 * `Authorization: Bearer`, and a join link goes out as `X-Join-Link` alongside `X-Seat-Token` once seated (so
 * regenerating the join link does not cut off seated Guests). A credential the header cannot carry is not sent:
 * the backend answers as to anyone without a credential, and the Session connection reports the rejection.
 */
export function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const held = credential();
  if (held?.kind === "password" && sendable(held.password)) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${held.password}`);
    return fetch(path, { ...init, headers });
  }
  if (held?.kind === "join") {
    const headers = new Headers(init.headers);
    const link = `${held.session}.${held.secret}`;
    let sent = false;
    if (sendable(link)) {
      headers.set("X-Join-Link", link);
      sent = true;
    }
    const seat = readStoredSeat();
    if (seat && seat.session === held.session && sendable(seat.token)) {
      headers.set("X-Seat-Token", seat.token);
      sent = true;
    }
    if (sent) return fetch(path, { ...init, headers });
  }
  return fetch(path, init);
}

/** Throws why the backend refused `response`: its own reason when it sent one, else its status. */
export async function failWith(response: Response): Promise<never> {
  const error = (await response.json().catch(() => null)) as ErrorWire | null;
  throw new Error(error?.code ? reasonOf(error) : `The backend answered ${response.status}`);
}
