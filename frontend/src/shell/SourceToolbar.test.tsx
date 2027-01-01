import { expect, it, vi } from "vite-plus/test";
import { fireEvent, render, screen } from "@testing-library/react";
import type { HandlersInfo } from "../generated/api";
import { SessionProvider } from "../session/session";
import { SourceToolbar } from "./SourceToolbar";
import { installFakeSession } from "./shellHarness";

const HANDLERS: HandlersInfo = {
  decoders: [],
  resolvers: [
    {
      id: "folder_pair",
      display_name: "Folder Pair",
      description: "Pairs videos\n  with overlays.",
      fields: [],
    },
    {
      id: "mot_challenge",
      display_name: "MOT Challenge",
      description: "Reads sequences.",
      plugin: "Acme Tracks",
      fields: [{ key: "root", label: "Dataset folder", kind: { kind: "Folder" }, required: true }],
    },
  ],
};

installFakeSession({
  beforeEach: () =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => HANDLERS })),
    ),
});

it("offers the resolver descriptions and opens Add Playlist with the chosen one", async () => {
  render(
    <SessionProvider>
      <SourceToolbar
        orders={[["workspace", "Workspace order"]]}
        order="workspace"
        query=""
        onOrder={() => {}}
        onQuery={() => {}}
        filters={[]}
        checked={[]}
        filtered={false}
        onFilter={() => {}}
      />
    </SessionProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add source" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Playlist Resolvers" }));
  const resolver = screen.getByRole("menuitem", { name: "MOT Challenge" });
  expect(resolver.title).toBe("Reads sequences.\nFrom Acme Tracks.");
  fireEvent.click(resolver);
  const source = (await screen.findByLabelText("Playlist source")) as HTMLInputElement;
  expect(source.value).toBe("MOT Challenge");
});
