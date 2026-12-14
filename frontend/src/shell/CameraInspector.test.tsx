import { afterEach, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CameraInspector } from "./CameraInspector";

const LENS = {
  id: "2",
  capabilities: ["zoom", "focus"],
  magnification: 1.5,
  max_magnification: 2.4,
  focus_position: 0.63,
  zoom_moving: false,
  focus_moving: false,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("subscribes only on the Events tab and stops when leaving it", async () => {
  const subscriptions: AbortSignal[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/live/events" && init.signal) {
      subscriptions.push(init.signal);
      return new Response(new ReadableStream());
    }
    return Response.json({ lenses: [LENS] });
  });
  render(<CameraInspector name="Lobby" connection={{ host: "10.0.0.9" }} onClose={vi.fn()} />);
  await screen.findByText("1.5× of 2.4×");
  expect(subscriptions).toHaveLength(0);
  fireEvent.click(screen.getByRole("tab", { name: "Events" }));
  expect(subscriptions).toHaveLength(1);
  fireEvent.click(screen.getByRole("tab", { name: "Optics" }));
  expect(subscriptions[0]?.aborted).toBe(true);
});

it("moves the lens only on an explicit action after Adjust, and Enter in a field sets it", async () => {
  const adjusted: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/live/optics/adjust") {
        adjusted.push((JSON.parse(init?.body as string) as { action: unknown }).action);
        return new Response(null, { status: 204 });
      }
      return Response.json({ lenses: [LENS] });
    }),
  );
  const onClose = vi.fn();
  render(<CameraInspector name="Lobby" connection={{ host: "10.0.0.9" }} onClose={onClose} />);
  expect(await screen.findByText("1.5× of 2.4×")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Adjust" }));
  const zoom = screen.getByRole("textbox", { name: "Zoom (1–2.4)" });
  fireEvent.change(zoom, { target: { value: "3" } });
  fireEvent.keyDown(zoom, { key: "Enter" });
  fireEvent.change(zoom, { target: { value: "2" } });
  expect(adjusted).toEqual([]);
  fireEvent.keyDown(zoom, { key: "Enter" });
  await waitFor(() => expect(adjusted).toEqual([{ kind: "zoom", value: 2 }]));
  expect(onClose).not.toHaveBeenCalled();
});
