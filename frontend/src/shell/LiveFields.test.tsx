import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../client/fakeSettings";
import { optionLabels, pickOption } from "../kit/dropdownTest";
import { ConnectionRows, OverlayGroup } from "./LiveFields";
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
  const toggle = screen.queryByRole("button", { name: "Advanced connection" });
  if (toggle?.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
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

describe("camera discovery failure reasons", () => {
  it("shows the failure reason inline for resolutions and data sources", () => {
    render(
      <>
        <ConnectionRows
          form={startForm(values)}
          set={vi.fn()}
          settings={values}
          expansions={null}
          hidden={null}
          errors={{}}
          required={[]}
          resolutions={{ state: { phase: "failed", text: "Login rejected" }, reload: () => {} }}
          sizes={[]}
          hostUsable
        />
        <OverlayGroup
          form={{ ...startForm(values), overlay: "mqtt" }}
          set={vi.fn()}
          settings={values}
          expansions={null}
          hidden={null}
          errors={{}}
          required={[]}
          handlers={null}
          handlersFailure={null}
          onRetryHandlers={vi.fn()}
          lists={{
            mqtt: {
              asked: { state: { phase: "failed", text: "Login rejected" }, reload: () => {} },
              fresh: true,
              choices: [],
              recommendations: [],
            },
            datahub: {
              asked: { state: { phase: "idle" }, reload: () => {} },
              fresh: false,
              choices: [],
              recommendations: [],
            },
          }}
          hostUsable
          onMode={vi.fn()}
          onRefresh={vi.fn()}
        />
      </>,
    );

    expect((screen.getByLabelText("Data source") as HTMLInputElement).value).toBe(
      "Could not load data sources: Login rejected",
    );
    fireEvent.click(screen.getByRole("button", { name: "Advanced connection" }));
    fireEvent.keyDown(screen.getByLabelText("Resolution"), { key: "ArrowDown" });
    expect(
      screen.getByRole("option", { name: "Could not read resolutions: Login rejected" }),
    ).toBeTruthy();
  });
});
