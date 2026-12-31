import type { AgentStep } from "../client/windowBridge";

/** A built-in path resolves each control only after the previous step has painted. */
export type LocatedStep = Extract<AgentStep, { action: "activate" | "highlight" | "set_value" }> & {
  locate: () => HTMLElement | null;
};

const editable =
  "input:is([type=text],[type=search],[type=number],[type=range],:not([type])),textarea,select";

/** Normalize labels identically when describing and resolving a control or option. */
export const compact = (value: string | null | undefined) =>
  value?.replace(/\s+/g, " ").trim().slice(0, 160);

/** The native fields the agent may edit using the same events as the user. */
export function settable(node: Element) {
  return node.matches(editable) && !node.matches("[readonly],[aria-readonly=true]");
}

/** Timeline in the same player as a frame edit or step. */
export function seekTimeline(node: Element) {
  if (
    !node.matches(
      '[data-cursor-id="transport:frame"],[data-cursor-id="transport:seek"],[data-cursor-id^="transport:step-"],[data-cursor-id="transport:next-difference"],[data-cursor-id="transport:previous-difference"]',
    )
  )
    return;
  return node
    .closest("[data-chrome-idle]")
    ?.querySelector<HTMLInputElement>('[data-cursor-id="transport:seek"]');
}

/** Allow control state and layout to update between actions. */
export const nextPaint = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** A bookmark uses the picture on screen. Stop the batch if a paused seek never presents it. */
export async function unshownFrame(timeline: HTMLInputElement, signal: AbortSignal) {
  const { pausedFrame } = timeline.dataset;
  if (pausedFrame === undefined) return;
  const deadline = performance.now() + 5000;
  while (timeline.isConnected && timeline.dataset.pausedFrame === pausedFrame) {
    if (timeline.dataset.shownFrame === pausedFrame) return;
    if (timeline.dataset.failedFrame === pausedFrame || performance.now() >= deadline) break;
    await nextPaint();
    signal.throwIfAborted();
  }
  return Number(pausedFrame);
}

function setValue(node: HTMLElement | SVGElement, value: string) {
  if (!settable(node)) return false;
  const select = node.matches("select") ? (node as HTMLSelectElement) : null;
  if (select) {
    const matches = Array.from(select.options).filter(
      (o) => compact(o.label) === value && !o.matches(":disabled"),
    );
    if (matches.length !== 1) return false;
    select.focus({ preventScroll: true });
    select.selectedIndex = matches[0].index;
  } else {
    const numeric = node.matches("input[type=number],input[type=range]");
    if (numeric && (!value.trim() || !Number.isFinite(Number(value)))) return false;
    // Use the native setter so controlled React inputs see the edit too.
    const prototype = node.matches("textarea")
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    node.focus({ preventScroll: true });
    if (!Reflect.set(prototype, "value", value, node)) return false;
  }
  node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  node.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  node.blur();
  return true;
}

/** Deliver one already checked action to the exact control under the pointer. */
export function invoke(
  step: Exclude<AgentStep, { action: "say" | "wait" | "clear" }>,
  node: HTMLElement | SVGElement,
  point: { clientX: number; clientY: number },
) {
  if (step.action === "scroll") {
    node.scrollBy({
      top: node.clientHeight * (step.direction === "up" ? -0.85 : 0.85),
      behavior: "instant",
    });
  } else if (step.action === "set_value") {
    if (!setValue(node, step.value)) return "This control cannot take that value.";
  } else {
    const right = step.action === "activate" && step.button === "right";
    node.dispatchEvent(
      new PointerEvent(right ? "contextmenu" : "click", {
        ...point,
        button: right ? 2 : 0,
        pointerType: "mouse",
        detail: 1,
        view: window,
        bubbles: true,
        composed: true,
        cancelable: true,
      }),
    );
  }
  return null;
}
