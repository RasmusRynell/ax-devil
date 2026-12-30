import { expect, it, vi } from "vite-plus/test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { installFakeSession, showShell } from "./shellHarness";

installFakeSession();

it("returns focus on Escape while playlist sources load and keeps it there when they arrive", async () => {
  let answer!: (response: Response) => void;
  vi.stubGlobal("fetch", (url: string) =>
    url === "/api/handlers"
      ? new Promise<Response>((resolve) => (answer = resolve))
      : Promise.resolve(Response.json([])),
  );
  await showShell();
  const opener = screen.getByRole("button", { name: "Settings" });
  opener.focus();
  fireEvent.keyDown(opener, { key: "N", ctrlKey: true, shiftKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Add Playlist" });
  // jsdom opens the dialog without moving focus into it.
  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  cancel.focus();
  expect(document.activeElement).toBe(cancel);

  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
  expect(screen.queryByRole("dialog")).toBeNull();

  await act(async () => answer(Response.json({ decoders: [], resolvers: [] })));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});
