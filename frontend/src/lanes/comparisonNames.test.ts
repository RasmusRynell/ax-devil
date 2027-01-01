import { expect, it } from "vite-plus/test";
import { comparisonNames } from "./comparisonNames";

it("distinguishes runs above a common folder and projections of the same file without exposing the path", () => {
  const overlay = (run: string, label: string, handler: string) => ({
    path: `C:\\private\\${run}\\output\\frames.xml`,
    label,
    handler,
    options: {},
  });
  const names = comparisonNames({
    type: "Video",
    path: "video.mp4",
    label: null,
    overlays: [
      overlay("baseline", "frames", "tracks"),
      overlay("candidate", "frames (2)", "tracks"),
      overlay("candidate", "frames (3)", "detections"),
    ],
  });
  expect([...names.values()]).toEqual([
    "frames · baseline",
    "frames (2) · candidate · tracks",
    "frames (3) · candidate · detections",
  ]);
});
