import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, render, screen } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../client/fakeSettings";
import { optionLabels, pickOption } from "../kit/dropdownTest";
import { ConnectionRows } from "./LiveFields";
import { formValues, startForm, type LiveForm } from "./liveForm";

afterEach(cleanup);

const values = formValues(DEFAULT_SETTINGS);

function show(settings = values, change: Partial<LiveForm> = {}) {
  const set = vi.fn();
  render(
    <ConnectionRows
      form={{ ...startForm(settings), ...change }}
      set={set}
      settings={settings}
      expansions={null}
      hidden={null}
      errors={{}}
      required={[]}
      resolutions={{ state: { phase: "idle" }, reload: () => {} }}
      sizes={[]}
      hostUsable={false}
    />,
  );
  return set;
}

const port = () => screen.getByLabelText("RTSP port") as HTMLInputElement;

describe("the RTSP route of the connection rows", () => {
  it("offers the configured route as the default and sends the one chosen", () => {
    const set = show();
    const route = screen.getByLabelText("RTSP route");
    expect(optionLabels(route)).toEqual(["Default (Direct)", "Direct", "Via web API"]);
    pickOption(route, "Via web API");
    expect(set).toHaveBeenCalledWith("rtsp_route", "web_api");
  });

  it("leaves the RTSP port out while the web API carries the stream, whether chosen or configured", () => {
    show();
    expect(port().disabled).toBe(false);
    cleanup();
    show(values, { rtsp_route: "web_api" });
    expect(port().disabled).toBe(true);
    cleanup();
    show({ ...values, "camera.rtsp_route": "web_api" });
    expect(port().disabled).toBe(true);
    expect(optionLabels(screen.getByLabelText("RTSP route"))[0]).toBe("Default (Via web API)");
    cleanup();
    show({ ...values, "camera.rtsp_route": "web_api" }, { rtsp_route: "direct" });
    expect(port().disabled).toBe(false);
  });
});
