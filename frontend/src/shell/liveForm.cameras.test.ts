import { expect, it } from "vite-plus/test";
import { scenario } from "../session/fakeScenario";
import { camerasOf } from "../live/cameras";

const live = scenario("cameras");

it("groups streams of one host despite padding and different labels", () => {
  const [camera, ...others] = camerasOf(live.doc("padded").workspace.items);
  expect(others).toEqual([]);
  expect(camera?.name).toBe("Lobby");
  expect(camera?.streams.map(({ id }) => id)).toEqual([live.ids.a, live.ids.b]);
});
