import { expect, it, vi } from "vite-plus/test";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FakeSettings } from "../client/fakeSettings";
import { pickOption } from "../kit/dropdownTest";
import { FakeSocket } from "../session/fakeSession";
import { SessionProvider } from "../session/session";
import { FavoriteEditor, type FavoriteDraft } from "./FavoriteEditor";
import { installFakeSession } from "./shellHarness";

installFakeSession();

function open(draft: FavoriteDraft) {
  const change = vi.fn(async () => {});
  const requests = vi.fn(async () =>
    Response.json({
      decoders: [],
      resolvers: [
        {
          id: "mot_challenge",
          display_name: "MOT Challenge",
          description: "Reads sequences.",
          fields: [
            { key: "root", label: "Dataset folder", kind: { kind: "Folder" }, required: true },
          ],
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", requests);
  render(
    <FakeSettings>
      <SessionProvider>
        <FavoriteEditor draft={draft} change={change} onClose={() => {}} />
      </SessionProvider>
    </FakeSettings>,
  );
  return { change, requests };
}

it("duplicates a playlist under a new name without touching the original or launching it", async () => {
  const recipe = {
    type: "Playlist" as const,
    resolver: "mot_challenge",
    label: "Train",
    settings: { root: "/train" },
  };
  const { change } = open({
    kind: "duplicate",
    favorite: { id: "train", name: "Train", launch: { type: "item", recipe } },
  });
  fireEvent.change(await screen.findByLabelText("Dataset folder"), { target: { value: "/test" } });
  fireEvent.click(screen.getByRole("button", { name: "Save favorite" }));
  await waitFor(() =>
    expect(change).toHaveBeenCalledWith({
      type: "create",
      name: "Train (copy)",
      launch: {
        type: "item",
        recipe: { ...recipe, label: "Train (copy)", settings: { root: "/test" } },
      },
    }),
  );
  expect(FakeSocket.latest.received.filter((message) => message.type === "command")).toEqual([]);
});

it("saves a camera reference without sending a literal password or querying the camera", async () => {
  const { change, requests } = open({ kind: "Live" });
  const fill = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  pickOption(await screen.findByLabelText("Overlay mode"), "None");
  fill("Name", "Gate");
  fill("Host", "gate.example");
  fill("Password", "literal");
  const save = screen.getByRole("button", { name: "Save favorite" });
  fireEvent.click(save);
  expect(change).not.toHaveBeenCalled();
  fill("Password", "$CAMERA_PASSWORD");
  fireEvent.click(save);
  await waitFor(() =>
    expect(change.mock.calls).toMatchObject([
      [
        {
          type: "create",
          name: "Gate",
          launch: {
            type: "item",
            recipe: { type: "Live", host: "gate.example", password: "$CAMERA_PASSWORD" },
          },
        },
      ],
    ]),
  );
  expect(requests.mock.calls.flat()).not.toContainEqual(expect.stringMatching(/^\/api\/live\//));
});
