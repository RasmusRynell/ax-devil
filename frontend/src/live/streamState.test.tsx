import { afterEach, describe, expect, it } from "vite-plus/test";
import { cleanup, renderHook } from "@testing-library/react";
import { useReportStatus, useStreamStatuses } from "./streamState";
import { REST, viewOf } from "./view";

afterEach(cleanup);

const live = viewOf({ ...REST, status: "ready", video: { status: "Live" } });
const stalled = viewOf({ ...live, video: { status: "Stalled", seconds: 4 } });

describe("stream status", () => {
  it("keeps what the panes of one item still showing it report when another closes", () => {
    const first = renderHook(() => useReportStatus(1, "cam", stalled));
    const second = renderHook(() => useReportStatus(2, "cam", live));
    const statuses = renderHook(() => useStreamStatuses());
    // The most urgent of the two.
    expect(statuses.result.current.get("cam")?.state).toBe("stalled");
    first.unmount();
    expect(statuses.result.current.get("cam")?.state).toBe("live");
    second.unmount();
    expect(statuses.result.current.has("cam")).toBe(false);
  });
});
