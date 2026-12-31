import { describe, expect, it, vi } from "vite-plus/test";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AccessContext } from "../client/access";
import { ChangesProvider } from "../client/resource";
import type { RemoteAccessRequest, RemoteAccessState, SessionSummary } from "../generated/api";
import { FakeSocket, openJoinLink } from "../session/fakeSession";
import { SessionProvider } from "../session/session";
import { SessionsView } from "./SessionsView";
import { ShareControl } from "./ShareControl";
import { installFakeSession } from "./shellHarness";

const writeText = vi.fn(async () => {});

function listSession(id: string) {
  const sessions: SessionSummary[] = [{ id, ownerPresent: true, participants: 1, seat: "owner" }];
  const remote: RemoteAccessState = { enabled: false, controllable: false, configured: false };
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(url === "/api/sessions" ? sessions : remote),
  );
}

installFakeSession({
  beforeEach: () => {
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    listSession("ann");
  },
  afterEach: () => writeText.mockClear(),
});

describe("sessions view", () => {
  it("starts sharing, copies the join link, lets guests explore, and stopping makes the window private again", async () => {
    render(
      <AccessContext value={{ owner: true }}>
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

    // Guests see plugin views only when the owner turns them on.
    const pluginViewsBox = session.getByRole("checkbox", {
      name: "Let guests view plugins",
    }) as HTMLInputElement;
    expect(pluginViewsBox.checked).toBe(false);
    fireEvent.click(pluginViewsBox);
    await act(async () => {});
    expect(FakeSocket.rooms.get("room-1")?.pluginViews).toBe(true);
    expect(pluginViewsBox.checked).toBe(true);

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
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Share My Cursor" }));
    expect(FakeSocket.latest.received).toContainEqual({
      type: "cursorOptions",
      show: true,
      share: false,
    });

    // A backend other machines cannot reach has no link, and says why.
    room.linkProblem = "cannot listen on 0.0.0.0:7340: in use";
    act(() => room.share());
    expect(session.getByRole("button", { name: "Copy join link" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(session.getByText("cannot listen on 0.0.0.0:7340: in use")).toBeTruthy();

    fireEvent.click(session.getByRole("button", { name: "Stop sharing" }));
    expect(await own().findByRole("button", { name: "Start sharing" })).toBeTruthy();
  });

  it("continues another Session as an Owner and can still Leave after a reload", async () => {
    const room = FakeSocket.host("watch");
    listSession(room.id);
    const app = (
      <AccessContext value={{ owner: true }}>
        <SessionProvider>
          <SessionsView />
        </SessionProvider>
      </AccessContext>
    );
    const page = render(app);
    fireEvent.click(await screen.findByRole("button", { name: `Continue Session ${room.id}` }));
    expect(await screen.findByRole("button", { name: "Stop sharing" })).toBeTruthy();
    expect(room.seats.filter((seat) => seat.owner)).toHaveLength(2);
    fireEvent.click(screen.getByRole("checkbox", { name: "Let guests explore on their own" }));
    await act(async () => {});
    expect(room.access).toBe("explore");

    page.unmount();
    render(app);
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByRole("button", { name: "Start sharing" })).toBeTruthy();
    expect(room.seats.filter((seat) => seat.owner)).toHaveLength(1);
  });

  it("stays in its own Session when continuing another is refused", async () => {
    listSession("gone");
    render(
      <AccessContext value={{ owner: true }}>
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

  it("lets a Guest follow the presenter and leave without asking for an Owner seat", async () => {
    FakeSocket.serverPassword = "owner";
    const disconnect = vi.fn(async () => {});
    vi.stubGlobal("axDevilWindow", { disconnect });
    const room = FakeSocket.host("explore");
    openJoinLink(room.link);
    render(
      <SessionProvider>
        <ShareControl onStartSharing={() => {}} />
        <SessionsView />
      </SessionProvider>,
    );
    expect((await screen.findByText(/Presenting:/)).textContent).toBe("Presenting: Guest 1");
    expect(screen.queryByRole("button", { name: "Follow presenter" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();

    act(() => {
      room.seats[1]!.view = room.presenter;
      room.share();
    });
    fireEvent.click(await screen.findByRole("button", { name: "Follow presenter" }));
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Follow presenter" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect((await screen.findByRole("alert")).textContent).toContain("You left the session.");
    expect(room.seats).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(disconnect).toHaveBeenCalledOnce();
    expect(FakeSocket.sockets).toHaveLength(1);
  });

  it("opens the Guest's join link in the app and closes the menu, with nothing said if no app takes the link", async () => {
    const room = FakeSocket.host("explore");
    openJoinLink(room.link);
    const assign = vi.fn();
    const { origin, pathname } = window.location;
    vi.stubGlobal("location", { href: window.location.href, origin, pathname, assign });
    render(
      <SessionProvider>
        <ShareControl onStartSharing={() => {}} />
      </SessionProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Session" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in App" }));

    const joinLink = `${origin}${pathname}#join=${encodeURIComponent(room.link)}`;
    expect(assign).toHaveBeenCalledExactlyOnceWith(
      `ax-devil://open?url=${encodeURIComponent(joinLink)}`,
    );
    // A browser says nothing of whether an app took the link, and neither does the page.
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("toggles remote access, shows the owner link, and regenerates or disables it", async () => {
    let state: RemoteAccessState = {
      enabled: false,
      controllable: true,
      configured: false,
    };
    let generation = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/remote-access" && init?.method === "POST") {
        const { action } = JSON.parse(init.body as string) as RemoteAccessRequest;
        // Enabling an already open listener preserves its current Owner password.
        if ((action === "enable" && !state.enabled) || action === "regenerate") {
          generation += 1;
          state = {
            ...state,
            enabled: true,
            link: `http://192.168.1.10:7340/#password=secret-${generation}`,
          };
        } else if (action === "disable") {
          state = { ...state, enabled: false, link: undefined };
        }
      }
      return Response.json(url === "/api/remote-access" ? state : []);
    });
    render(
      <AccessContext value={{ owner: true }}>
        <ChangesProvider>
          <SessionProvider>
            <SessionsView />
          </SessionProvider>
        </ChangesProvider>
      </AccessContext>,
    );
    fireEvent.click(await screen.findByRole("tab", { name: "Remote access" }));
    const toggle = (await screen.findByRole("switch", {
      name: "Allow remote access",
    })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.queryByLabelText("Remote access link")).toBeNull();

    fireEvent.click(toggle);
    const link = (await screen.findByLabelText("Remote access link")) as HTMLInputElement;
    expect(link.value).toBe("http://192.168.1.10:7340/#password=secret-1");
    expect(toggle.checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Regenerate remote access link" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Remote access link") as HTMLInputElement).value).toBe(
        "http://192.168.1.10:7340/#password=secret-2",
      ),
    );

    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByLabelText("Remote access link")).toBeNull());
    expect(toggle.checked).toBe(false);
  });

  it("hides Regenerate when remote access uses a configured Settings password", async () => {
    const remote: RemoteAccessState = {
      enabled: true,
      controllable: true,
      configured: true,
      link: "http://192.168.1.10:7340",
    };
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url === "/api/remote-access" ? remote : []),
    );
    render(
      <AccessContext value={{ owner: true }}>
        <ChangesProvider>
          <SessionProvider>
            <SessionsView />
          </SessionProvider>
        </ChangesProvider>
      </AccessContext>,
    );
    fireEvent.click(await screen.findByRole("tab", { name: "Remote access" }));
    const link = (await screen.findByLabelText("Remote access link")) as HTMLInputElement;
    expect(link.value).toBe("http://192.168.1.10:7340");
    expect(screen.queryByRole("button", { name: "Regenerate remote access link" })).toBeNull();
  });
});
