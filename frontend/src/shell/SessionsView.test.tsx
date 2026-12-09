import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AccessContext } from "../client/access";
import { ChangesProvider } from "../client/resource";
import { FakeSocket } from "../session/fakeSession";
import { SessionProvider } from "../session/session";
import { EMPTY_VIEW } from "../session/views";
import { SessionsView } from "./SessionsView";
import { ShareControl } from "./ShareControl";

const writeText = vi.fn(async () => {});

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => [{ id: "ann", ownerPresent: true, participants: 1, seat: "owner" }],
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  FakeSocket.reset();
  writeText.mockClear();
});

describe("sessions view", () => {
  it("starts sharing, copies the join link, lets guests explore, and stopping makes the window private again", async () => {
    render(
      <AccessContext value={{ owner: true, fullAccess: false }}>
        <SessionProvider>
          <ShareControl onStartSharing={() => {}} />
          <SessionsView />
        </SessionProvider>
      </AccessContext>,
    );
    expect(await screen.findByRole("button", { name: "Continue Session ann" })).toBeTruthy();
    // Connecting to a server is the desktop shell's: a plain browser is not offered it.
    expect(screen.queryByRole("button", { name: "Connect to server" })).toBeNull();

    const own = () => within(screen.getByRole("region", { name: "Session" }));
    fireEvent.click(own().getByRole("button", { name: "Start sharing" }));
    await screen.findByRole("button", { name: "Stop sharing" });
    const session = own();
    expect(session.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Guest 1 (you)",
    ]);
    const link = (session.getByLabelText("Join link") as HTMLInputElement).value;
    expect(link).toContain("#join=");
    fireEvent.click(session.getByRole("button", { name: "Copy join link" }));
    expect(writeText).toHaveBeenCalledWith(link);

    // Guests explore only while the owner allows it; the backend's answer is what the box shows.
    fireEvent.click(session.getByRole("checkbox", { name: "Let guests explore on their own" }));
    await act(async () => {});
    expect(FakeSocket.rooms.get("room-1")?.access).toBe("explore");
    expect(
      (
        session.getByRole("checkbox", {
          name: "Let guests explore on their own",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);

    // Guests see plugin views only while the owner enables it.
    const pluginViewsBox = session.getByRole("checkbox", {
      name: "Let guests view plugins",
    }) as HTMLInputElement;
    expect(pluginViewsBox.checked).toBe(false);
    fireEvent.click(pluginViewsBox);
    await act(async () => {});
    expect(FakeSocket.rooms.get("room-1")?.pluginViews).toBe(true);
    expect(pluginViewsBox.checked).toBe(true);
    expect(FakeSocket.latest.received).toContainEqual({
      type: "command",
      seq: expect.any(Number),
      cmd: { type: "control", control: { type: "setPluginViews", enabled: true } },
    });
    fireEvent.click(pluginViewsBox);
    await act(async () => {});
    expect(FakeSocket.rooms.get("room-1")?.pluginViews).toBe(false);
    expect(pluginViewsBox.checked).toBe(false);

    // The owner sees which guest explores, and none once exploring is off (everyone follows then).
    const room = FakeSocket.rooms.get("room-1")!;
    act(() => {
      room.seat(null, false);
      room.seat(null, false).view = room.presenter;
      room.share();
    });
    const exploring = session.getAllByText("Exploring");
    expect(exploring.map((tag) => tag.closest("li")?.textContent)).toEqual(["Guest 3Exploring"]);
    expect(screen.getByRole("button", { name: "Session" }).title).toBe("2 watching, 1 exploring");
    fireEvent.click(session.getByRole("checkbox", { name: "Let guests explore on their own" }));
    await act(async () => {});
    expect(session.queryByText("Exploring")).toBeNull();

    // The cursor option is this person's own, sent to the backend.
    fireEvent.click(screen.getByRole("button", { name: "Session" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Share my cursor" }));
    expect(FakeSocket.latest.received).toContainEqual({
      type: "cursorOptions",
      show: true,
      share: false,
    });

    // A backend other machines cannot reach has no link, and says why.
    act(() =>
      FakeSocket.latest.emit({
        type: "seat",
        rev: 1,
        docRev: 0,
        presenterRev: 0,
        access: "owner",
        can: { view: true, content: true, host: true, control: true },
        mode: "following",
        sharing: {
          access: "explore",
          linkProblem: "cannot listen on 0.0.0.0:7340: in use",
          pluginViews: false,
        },
        view: EMPTY_VIEW,
        viewsDone: 0,
      }),
    );
    expect(session.getByRole("button", { name: "Copy join link" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(session.getByText("cannot listen on 0.0.0.0:7340: in use")).toBeTruthy();

    fireEvent.click(session.getByRole("button", { name: "Stop sharing" }));
    expect(await own().findByRole("button", { name: "Start sharing" })).toBeTruthy();
  });

  it("continues another Session as an Owner seat with its full controls, and Leave goes back to one of its own", async () => {
    const room = FakeSocket.host("watch");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => [{ id: room.id, ownerPresent: true, participants: 1, seat: "owner" }],
      })),
    );
    render(
      <AccessContext value={{ owner: true, fullAccess: false }}>
        <SessionProvider>
          <SessionsView />
        </SessionProvider>
      </AccessContext>,
    );
    fireEvent.click(await screen.findByRole("button", { name: `Continue Session ${room.id}` }));
    expect(await screen.findByRole("button", { name: "Stop sharing" })).toBeTruthy();
    expect(room.seats.filter((seat) => seat.owner)).toHaveLength(2);
    fireEvent.click(screen.getByRole("checkbox", { name: "Let guests explore on their own" }));
    await act(async () => {});
    expect(room.access).toBe("explore");

    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByRole("button", { name: "Start sharing" })).toBeTruthy();
    expect(room.seats.filter((seat) => seat.owner)).toHaveLength(1);
  });

  it("stays in its own Session when continuing another is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => [{ id: "gone", ownerPresent: true, participants: 1, seat: "owner" }],
      })),
    );
    render(
      <AccessContext value={{ owner: true, fullAccess: false }}>
        <SessionProvider>
          <SessionsView />
        </SessionProvider>
      </AccessContext>,
    );
    const own = await screen.findByRole("button", { name: "Start sharing" });
    fireEvent.click(await screen.findByRole("button", { name: "Continue Session gone" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That session is no longer available.",
    );
    expect(own.isConnected).toBe(true);
    expect(FakeSocket.rooms.get("room-1")?.seats).toHaveLength(1);
    expect(FakeSocket.sockets[0]!.received.some((message) => message.type === "leave")).toBe(false);
  });

  it("shows a Guest whose presentation it is and offers Follow presenter while it explores", async () => {
    const room = FakeSocket.host("explore");
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    render(
      <SessionProvider>
        <ShareControl onStartSharing={() => {}} />
        <SessionsView />
      </SessionProvider>,
    );
    expect((await screen.findByText(/Presenting:/)).textContent).toBe("Presenting: Guest 1");
    expect(screen.queryByRole("button", { name: "Follow presenter" })).toBeNull();
    expect(screen.getByRole("button", { name: "Leave" })).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();

    act(() => {
      room.seats[1]!.view = room.presenter;
      room.share();
    });
    fireEvent.click(await screen.findByRole("button", { name: "Follow presenter" }));
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Follow presenter" })).toBeNull();
  });
  it("opens the Guest's join link in the app and closes the menu, with nothing said if no app takes the link", async () => {
    const room = FakeSocket.host("explore");
    const secret = `${room.id}.${room.secret}`;
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    const assign = vi.fn();
    const { origin, pathname } = window.location;
    vi.stubGlobal("location", { href: window.location.href, origin, pathname, assign });
    render(
      <SessionProvider>
        <ShareControl onStartSharing={() => {}} />
      </SessionProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Session" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in app" }));

    const joinLink = `${origin}${pathname}#join=${encodeURIComponent(secret)}`;
    expect(assign).toHaveBeenCalledExactlyOnceWith(
      `ax-devil://open?url=${encodeURIComponent(joinLink)}`,
    );
    // A browser says nothing of whether an app took the link, and neither does the page.
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reads the list again when a setting changes, since Full access follows one and decides which Sessions it shows", async () => {
    const fetched = vi.fn(async (_url: string) => ({ ok: true, json: async () => [] }));
    vi.stubGlobal("fetch", fetched);
    const listed = () => fetched.mock.calls.filter(([url]) => url === "/api/sessions").length;
    render(
      <AccessContext value={{ owner: true, fullAccess: false }}>
        <ChangesProvider>
          <SessionProvider>
            <SessionsView />
          </SessionProvider>
        </ChangesProvider>
      </AccessContext>,
    );
    await screen.findByRole("button", { name: "Start sharing" });
    expect(listed()).toBe(1);
    await act(async () =>
      FakeSocket.latest.emit({ type: "changed", topic: "settings", revision: 2 }),
    );
    expect(listed()).toBe(2);
  });
});
