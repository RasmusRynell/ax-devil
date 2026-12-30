import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { FakeSettings } from "../client/fakeSettings";
import type { TaskRunRequest } from "../generated/api";
import { setup as playback } from "../playback/fakePlayback";
import { scenario } from "../session/fakeScenario";
import { FakeSocket } from "../session/fakeSession";
import { SessionProvider } from "../session/session";
import { bindViewer } from "../viewer/bound";
import { useRunPlugin } from "./RunDialog";
import type { PluginCommand } from "./listing";

afterEach(() => {
  cleanup();
  FakeSocket.reset();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

async function saveReport(on: "app" | "item") {
  const command: PluginCommand = {
    id: "demo.save-report",
    plugin: "demo",
    title: "Save report",
    on,
    runs: "demo.save",
    reader: {
      kind: "task",
      id: "demo.save",
      name: "Save",
      lanes: [],
      video: on === "item",
      options: [],
    },
  };
  function Launcher() {
    const runner = useRunPlugin([command], {
      front: on === "item" ? 1 : undefined,
      notify: () => {},
    });
    return (
      <>
        <button onClick={() => runner.run(command.id)}>{command.title}</button>
        {runner.dialog}
      </>
    );
  }
  vi.stubGlobal("WebSocket", FakeSocket);
  let request: TaskRunRequest | undefined;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path !== "/api/tasks/demo.save/run" || init.method !== "POST")
      return new Response(null, { status: 404 });
    request = JSON.parse(init.body as string) as TaskRunRequest;
    return Response.json({
      error: { code: "PluginInvalid", params: {}, reason: "The report folder is full" },
    });
  });
  render(
    <FakeSettings>
      <SessionProvider>
        <Launcher />
      </SessionProvider>
    </FakeSettings>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Save report" }));
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText("The report folder is full")).toBeTruthy();
  return request;
}

it("runs an application task without opening a video and shows the task's failure", async () => {
  await saveReport("app");
});

it("sends the active session and the playing playlist entry to a video task", async ({
  onTestFinished,
}) => {
  const playlist = scenario("playlist");
  FakeSocket.launch = { scenario: playlist, state: "initial" };
  const { stream } = await playback();
  const item = playlist.ids.list;
  const entry = playlist.ids["list/B"];
  onTestFinished(() => stream.close());
  onTestFinished(bindViewer({ viewer: 1, item, entry, stream }));

  const request = await saveReport("item");
  const [room] = FakeSocket.rooms.values();
  expect(request).toMatchObject({ session: room.id, item, entry });
});
