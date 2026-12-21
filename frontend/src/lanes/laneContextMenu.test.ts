import { describe, expect, it } from "vite-plus/test";
import { LANE_COMMANDS, laneContextEntries } from "./laneContextMenu";

const ALLOWED = { host: true, content: true, view: true, app: true };

describe("lane context menu", () => {
  it("offers Hide only to seats allowed to hide lanes", () => {
    const offersHide = (canHide: boolean) =>
      laneContextEntries(LANE_COMMANDS, ALLOWED, {}, canHide, false).some(
        (entry) => entry.kind === "action" && entry.label === "Hide",
      );
    expect(offersHide(true)).toBe(true);
    expect(offersHide(false)).toBe(false);
  });

  it("offers Export video only once the clicked lane's render catalog has loaded", () => {
    const exportEntry = (cold: boolean) =>
      laneContextEntries(LANE_COMMANDS, ALLOWED, {}, false, cold).find(
        (entry) => entry.kind === "action" && entry.id === "export-video",
      );
    expect(exportEntry(false)).toMatchObject({
      disabled: false,
      tip: "Export video with overlays",
    });
    expect(exportEntry(true)).toMatchObject({
      disabled: true,
      reason: "Export is available once the render catalog has loaded",
    });
  });
});
