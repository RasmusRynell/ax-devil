import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { AccessContext, type Access } from "../client/access";
import { DEFAULT_SETTINGS, FakeSettings } from "../client/fakeSettings";
import { PathPickerProvider } from "../client/pickPath";
import type { SettingsState } from "../generated/api";
import type { CommandId } from "../generated/settings";
import { FakeSocket, openJoinLink, type Room } from "../session/fakeSession";
import { SessionProvider } from "../session/session";
import type { SettingsApi } from "../client/settings";
import { Shell } from "./Shell";

/** Stubs `WebSocket` with `FakeSocket` around each test and cleans up DOM, globals, storage, and desktop bridge. */
export function installFakeSession(extra?: { beforeEach?: () => void; afterEach?: () => void }) {
  beforeEach(() => {
    vi.stubGlobal("WebSocket", FakeSocket);
    extra?.beforeEach?.();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
    FakeSocket.reset();
    delete window.axDevilWindow;
    extra?.afterEach?.();
  });
}

/** The shell under the given settings, access and Session (the window's own by default), once it is seated. */
export async function showShell({
  shortcuts = {},
  values = {},
  guestOf,
  access = { owner: !guestOf },
  file,
  save,
}: {
  shortcuts?: Partial<Record<CommandId, string | null>>;
  values?: Partial<typeof DEFAULT_SETTINGS.values>;
  guestOf?: Room;
  access?: Access;
  /** Where the backend says its settings and log are, as it tells a caller who may see this machine's files. */
  file?: SettingsState["file"];
  save?: SettingsApi["apply"];
} = {}) {
  if (guestOf) openJoinLink(guestOf.link);
  const state = {
    ...DEFAULT_SETTINGS,
    file,
    values: { ...DEFAULT_SETTINGS.values, ...values },
    shortcuts: { ...DEFAULT_SETTINGS.shortcuts, ...shortcuts },
  };
  render(
    <AccessContext.Provider value={access}>
      <FakeSettings state={state} apply={save}>
        <PathPickerProvider>
          <SessionProvider>
            <Shell version="1.2.3" />
          </SessionProvider>
        </PathPickerProvider>
      </FakeSettings>
    </AccessContext.Provider>,
  );
  await screen.findByRole("heading", { name: "ax-devil" });
}

/** Shows the shell as `showShell` does and returns the fake room the app joined, for the test to drive. */
export const renderShell = async (options?: Parameters<typeof showShell>[0]) => {
  await showShell(options);
  return FakeSocket.rooms.get("room-1")!;
};
