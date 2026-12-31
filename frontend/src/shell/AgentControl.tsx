import { useEffect, useRef, useState } from "react";
import { deviceStore, useSavedDeviceValues } from "../client/deviceSettings";
import { useSettings } from "../client/settings";
import type { AgentBridge, AgentRequest } from "../client/windowBridge";
import { Button } from "../kit/Button";
import { Icon } from "../kit/Icon";
import { QUIET } from "../kit/look";
import { agentPointer } from "./agentPointer";
import { windowActions } from "./agentTargets";

/** This control lives only in a local Owner window. The manual popover stays above dialogs without taking focus. */
export function AgentControl({ bridge }: { bridge: AgentBridge }) {
  const { values, savedValues, recovered } = useSettings();
  const saved = useSavedDeviceValues();
  const video = savedValues["ui.agent_video"] === true && !recovered?.includes("ui.agent_video");
  const enabled =
    saved["ui.agent_access"] === true && values["ui.agent_access"] && values["ui.quick_setup_done"];
  const surface = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  const [error, setError] = useState("");
  const hideVideo = async () => {
    if (await deviceStore.set("ui.agent_video", false)) {
      bridge.stop();
      setError("Agent stopped. Could not save the video setting.");
    }
  };
  useEffect(() => {
    const layer = surface.current;
    if (!layer || !enabled) return;
    let controller: AbortController | undefined;
    let handle: ((request: AgentRequest) => Promise<object>) | undefined;
    let leaveCue: (() => void) | undefined;
    setError("");
    const status = (connected: boolean, finished: boolean) => {
      if (!connected && finished && leaveCue) leaveCue();
      else controller?.abort();
      leaveCue = undefined;
      handle = undefined;
      if (connected) {
        const session = new AbortController();
        controller = session;
        const pointer = agentPointer(layer, session.signal);
        const run = windowActions(pointer, session.signal);
        handle = async (request) => {
          const result = await run(request);
          if (session.signal.aborted) return result;
          if ("error" in result) leaveCue = undefined;
          else if ("completed" in result) leaveCue = () => pointer.leaveCue(() => session.abort());
          return result;
        };
      }
      setActive(connected);
    };
    const leave = bridge.listen(
      (request) => handle?.(request) ?? Promise.resolve({ error: "Agent stopped." }),
      status,
      setError,
    );
    return () => {
      controller?.abort();
      setActive(false);
      leave();
    };
  }, [bridge, enabled]);
  return (
    <div data-agent-private="" className="contents">
      {error && (
        <span role="alert" className="text-danger">
          {error}
        </span>
      )}
      {enabled && active && (
        <div className="flex shrink-0 items-center [-webkit-app-region:no-drag]">
          <button
            className={QUIET}
            type="button"
            disabled={!video}
            onClick={() => void hideVideo()}
            aria-label={video ? "Hide video from the agent" : "Video hidden from the agent"}
            title={
              video
                ? "Hide video in AI screenshots on this device"
                : "Video hidden in AI screenshots. Change in Settings."
            }
          >
            <Icon name={video ? "eye" : "eye-off"} />
            <span className="@max-title-full/title:sr-only">
              {video ? "Video shared" : "Video hidden"}
            </span>
          </button>
          <button
            className={`${QUIET} text-agent!`}
            type="button"
            onClick={() => bridge.stop()}
            aria-label="Stop agent"
            aria-keyshortcuts="Shift+Escape"
            title="Stop agent and turn off access (Shift+Esc)"
          >
            <Icon name="square-filled" />
            <span className="@max-title-stop/title:sr-only">Stop agent</span>
          </button>
        </div>
      )}
      <div
        ref={surface}
        data-agent-private=""
        popover="manual"
        className="pointer-events-none fixed inset-0 m-0 h-full w-full overflow-hidden border-0 bg-transparent p-0 backdrop:pointer-events-none backdrop:bg-transparent"
      >
        <div data-agent-ring="" hidden className="absolute rounded-control shadow-agent">
          <div className="absolute inset-0 rounded-control opacity-0 shadow-agent" />
        </div>
        <div
          data-agent-pulse=""
          className="absolute left-0 top-0 grid size-bar -translate-1/2 place-items-center rounded-pill bg-agent/25 opacity-0 shadow-agent"
        >
          <div className="size-m rounded-pill bg-agent ring-2 ring-agent-edge" />
        </div>
        <div data-agent-cursor="" hidden className="absolute left-0 top-0 z-10">
          <svg
            viewBox="0 0 24 28"
            className="block h-row origin-top-left fill-agent stroke-on-canvas drop-shadow-agent motion-safe:transition-transform"
            strokeLinejoin="round"
            strokeWidth="1.7"
          >
            <path d="M2 1.5 21 15 12.5 15.4 17.4 23.6 13.4 26 8.6 17.4 3.2 23Z" />
          </svg>
        </div>
        <div
          data-agent-hint=""
          hidden
          className="absolute left-1/2 bottom-subtitle flex w-max max-w-caption -translate-x-1/2 items-center gap-l rounded-popup border border-canvas-chip-line bg-canvas-chip px-l py-m text-heading font-medium text-on-canvas shadow-float has-[[data-agent-progress]:not(:empty)]:w-popover"
        >
          <div
            className="flex min-w-0 flex-1 items-center gap-m"
            aria-live="polite"
            aria-atomic="true"
          >
            <span
              data-agent-progress=""
              className="peer shrink-0 text-small text-agent-caption tabular-nums empty:hidden"
            />
            <Icon name="mouse-pointer-2" className="text-agent-caption peer-not-empty:hidden" />
            <div className="min-w-0 text-pretty wrap-anywhere tabular-nums">
              <span data-agent-text="" />
              <span
                data-agent-detail=""
                className="block text-small font-normal text-on-canvas-muted empty:hidden"
              />
            </div>
          </div>
          <div
            data-agent-wait=""
            hidden
            className="pointer-events-auto flex shrink-0 items-center gap-m"
          >
            <Button
              size="small"
              className="text-on-canvas-muted! enabled:hover:bg-canvas-hover!"
              data-agent-cancel=""
            >
              End review
            </Button>
            <Button size="small" primary data-agent-next="">
              Next
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
