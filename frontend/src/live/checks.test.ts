import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { NetworkRow } from "../generated/api";
import { scenario } from "../session/fakeScenario";
import { camerasOf, type Camera } from "./cameras";
import { useLoginChecks } from "./checks";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const refused: NetworkRow = {
  address: "10.0.0.2",
  scheme: "https",
  port: 443,
  identity: { model: "Q1656", serial: "S1", firmware: "11.8.1", product_type: "Box Camera" },
  uptime_s: 0,
  sign_in: { state: "Refused" },
};
const signedIn: NetworkRow = {
  ...refused,
  sign_in: { state: "SignedIn", login_index: 0, architecture: "", soc: "" },
};

const streams = scenario("streams");
const open = camerasOf(streams.doc("lobby-open").workspace.items);
const stopped = camerasOf(streams.doc("lobby-closed").workspace.items);
const states = scenario("live-states");
const resolving = (state: string) =>
  camerasOf(states.doc(state).workspace.items.filter(({ id }) => id === states.ids.c));

function checks(initial: readonly Camera[]) {
  const requests: unknown[] = [];
  const replies: ((response: Response) => void)[] = [];
  // Even an aborted request can finish after the next one.
  vi.stubGlobal("fetch", (_url: string, { body }: { body: string }) => {
    requests.push(JSON.parse(body));
    return new Promise<Response>((resolve) => replies.push(resolve));
  });
  const { result, rerender } = renderHook(
    ({ cameras, session, scan }) => useLoginChecks(cameras, session, scan),
    { initialProps: { cameras: initial, session: "first" as string | null, scan: 0 } },
  );
  return {
    result,
    requests,
    show: (cameras: readonly Camera[], session: string | null = "first", scan = 0) =>
      rerender({ cameras, session, scan }),
    answer: (index: number, row = refused) => act(async () => replies[index]!(Response.json(row))),
  };
}

describe("login checks", () => {
  it.each([
    ["removed", open, []],
    ["stopped", open, stopped],
    ["resolving", resolving("initial"), resolving("resolving")],
  ] as const)("drops a refusal that arrives after a stream is %s", async (_, before, after) => {
    const { result, show, answer } = checks(before);
    show(after);
    await answer(0);
    expect(result.current.size).toBe(0);
  });

  it("shows a current refusal and checks again when sign-in is re-enabled", async () => {
    const { result, show, answer } = checks(open);
    await answer(0);
    expect(result.current.get(streams.ids.lobby)).toEqual(refused);
    show(open, null);
    show(open);
    expect(result.current.size).toBe(0);
    await answer(1);
    expect(result.current.get(streams.ids.lobby)).toEqual(refused);
  });

  it("checks the new session even when it opens the same saved item", async () => {
    const { result, show, answer, requests } = checks(open);
    show(open, "second");
    await answer(0);
    expect(result.current.size).toBe(0);
    expect(requests.at(-1)).toEqual({ session: "second", item: streams.ids.lobby });
  });

  it("keeps a refusal during rescan but clears it for a new resolution", async () => {
    const { result, show, answer } = checks(camerasOf(streams.doc().workspace.items));
    await answer(0);
    // Both resolutions look the same in the window, as they do after a password-only edit.
    show(stopped);
    expect(result.current.size).toBe(0);
    await answer(1);
    show(stopped, "first", 1);
    expect(result.current.get(streams.ids.lobby)).toEqual(refused);
    await answer(2, signedIn);
    expect(result.current.get(streams.ids.lobby)).toEqual(signedIn);
  });

  it("keeps the restarted stream's result when older checks finish last", async () => {
    const { result, show, answer } = checks(open);
    show(stopped);
    show(open);
    await answer(2, signedIn);
    await answer(1);
    await answer(0);
    expect(result.current.get(streams.ids.lobby)).toEqual(signedIn);
  });
});
