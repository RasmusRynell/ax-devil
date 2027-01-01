import { describe, expect, it, vi } from "vite-plus/test";
import { installFakeFullscreen } from "./fakeFullscreen";
import { toggleAppFullscreen } from "./windowBridge";

const fake = installFakeFullscreen();

describe("application fullscreen in a browser", () => {
  it("makes the page fullscreen even from a lane's fullscreen, and leaves it again", async () => {
    const lane = document.body.appendChild(document.createElement("div"));
    await lane.requestFullscreen();
    toggleAppFullscreen();
    await vi.waitFor(() => expect(fake.element).toBe(document.documentElement));
    toggleAppFullscreen();
    await vi.waitFor(() => expect(fake.element).toBeNull());
    lane.remove();
  });
});
