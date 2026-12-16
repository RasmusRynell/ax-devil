import { expect, it, vi } from "vite-plus/test";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { HandlersInfo } from "../generated/api";
import { SessionProvider } from "../session/session";
import { OfflineAdd } from "./OfflineAdd";
import { OfflinePreview } from "./OfflinePreview";
import { FakeSocket } from "../session/fakeSession";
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

it("duplicates a playlist with a different folder without adding it to the workspace", async () => {
  const change = vi.fn(async () => {});
  const recipe = {
    type: "Playlist" as const,
    resolver: "mot_challenge",
    label: "Train",
    settings: { root: "/train" },
  };
  render(
    <SessionProvider>
      <OfflinePreview
        setup={{ id: "train", favorite: false, name: "Train", recipe }}
        change={change}
        close={() => {}}
      />
    </SessionProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Duplicate" }));
  fireEvent.change(await screen.findByLabelText("Dataset folder"), { target: { value: "/test" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(change).toHaveBeenCalledWith({
      type: "duplicate",
      recipe: { ...recipe, label: "Train (copy)", settings: { root: "/test" } },
    }),
  );
  expect(FakeSocket.latest.received.filter((message) => message.type === "command")).toEqual([]);
});

it("offers a single video, then the resolvers in order; a resolver opens Add Playlist with it chosen", async () => {
  const onRun = vi.fn();
  render(
    <SessionProvider>
      <OfflineAdd onRun={onRun} />
    </SessionProvider>,
  );
  await screen.findByRole("button", { name: "Folder Pair" });
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "Single video",
    "Folder Pair",
    "MOT Challenge",
  ]);
  expect(screen.getByRole("button", { name: "Folder Pair" }).title).toBe(
    "Pairs videos with overlays.",
  );
  expect(screen.getByRole("button", { name: "MOT Challenge" }).title).toBe(
    "Reads sequences.\nFrom Acme Tracks.",
  );

  fireEvent.click(screen.getByRole("button", { name: "Single video" }));
  expect(onRun).toHaveBeenCalledWith("add-video");

  fireEvent.click(screen.getByRole("button", { name: "MOT Challenge" }));
  const source = (await screen.findByLabelText("Playlist source")) as HTMLInputElement;
  expect(source.value).toBe("MOT Challenge");
});
