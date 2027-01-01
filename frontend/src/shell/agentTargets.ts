import { clipToCell, pictureCell, rectOf, pointIn, visible, resizing } from "./agentGeometry";
import { pictureDetails, recordingDetails } from "../playback/frameReview";
import { reviewFrames } from "./agentReview";
import {
  type LocatedStep,
  compact,
  settable,
  invoke,
  nextPaint,
  seekTimeline,
  unshownFrame,
} from "./agentInput";
import { settingPath } from "./agentSettings";
import type { agentPointer } from "./agentPointer";
import { captureWithoutVideo } from "./agentCapture";
import type { AgentRegion, AgentRequest, AgentStep } from "../client/windowBridge";

// The existing frame anchors already follow letterboxing, pan, zoom and split panes.
// Interactive plugin canvases may also be pointed at without exposing desktop coordinates.
const FRAME = '[data-cursor-id^="frame:"]';
const PICTURE = `${FRAME},canvas`;
const CONTROLS = [
  PICTURE,
  "button",
  "a[href]",
  "summary",
  "select",
  "textarea",
  "input",
  "[role=button]",
  "[role=checkbox]",
  "[role=combobox]",
  "[role=link]",
  "[role=menuitem]",
  "[role=menuitemcheckbox]",
  "[role=menuitemradio]",
  "[role=option]",
  "[role=radio]",
  "[role=slider]",
  "[role=switch]",
  "[role=tab]",
  "[role=treeitem]",
  "label:has(input[type=checkbox],input[type=radio])",
  "[data-agent-target]",
].join(",");
const PRIVATE = "[inert],[hidden],[data-agent-private],[data-cursor-id^='window:']";
const field = "input:not([type=hidden],[type=password],[type=file]), textarea, select";
type Target = HTMLElement | SVGElement;
const textOf = (node: Target) => ("innerText" in node ? node.innerText : node.textContent);
const nameOf = (node: Target) => {
  const root = node.getRootNode() as Document | ShadowRoot;
  const named = node
    .getAttribute("aria-labelledby")
    ?.split(/\s+/)
    .map((id) => root.getElementById(id)?.innerText)
    .join(" ");
  const control = node.matches(field) ? (node as HTMLInputElement) : null;
  return (
    compact(named) ||
    compact(node.getAttribute("aria-label")) ||
    compact(control?.labels?.[0]?.innerText) ||
    (!control && compact(textOf(node))) ||
    compact(node.getAttribute("title")) ||
    compact(node.getAttribute("placeholder")) ||
    compact(node.dataset.agentTarget) ||
    (node.matches(FRAME) && "Video picture") ||
    compact(node.dataset.cursorId) ||
    node.localName
  );
};

function disabled(node: Target) {
  return (
    !!surrounding(node, ":disabled,[aria-disabled=true],[inert]") ||
    (node.matches("label") && !!node.querySelector("input:disabled"))
  );
}

function flag(value: string | null) {
  if (value === "true" || value === "false") return value === "true";
  return value ?? undefined;
}

// Plugin controls can live inside one or more open shadow trees.
function surrounding(node: Element, selector: string): Target | null {
  const match = node.closest<Target>(selector);
  if (match) return match;
  const root = node.getRootNode() as ShadowRoot | Document;
  return "host" in root ? surrounding(root.host, selector) : null;
}

function boundsOf(node: Target) {
  const { x, y, width, height } = node.getBoundingClientRect();
  return { x, y, width, height };
}

// Stale picture coordinates could select a different detection if the user steps or scrubs.
function pictureOf(node: Target) {
  if (!node.matches(PICTURE)) return;
  const pane = surrounding(node, "[data-chrome-idle]");
  const cell = pictureCell(node) ?? surrounding(node, "[data-lane-label]");
  const shown = pane?.querySelector<HTMLElement>('[data-cursor-id="transport:seek"]')?.dataset
    .shownFrame;
  return {
    frame: shown === undefined ? undefined : Number(shown),
    lane: cell?.dataset.laneLabel,
  };
}

function describe(node: Target, plugin: string | undefined, scroll: boolean) {
  const input = node.matches("input") ? (node as HTMLInputElement) : null;
  const choice = node.matches("select") ? (node as HTMLSelectElement) : null;
  const check = node.matches("label") ? node.querySelector("input") : input;
  const selected =
    node.getAttribute("aria-selected") ??
    node.getAttribute("aria-pressed") ??
    node.getAttribute("aria-checked");
  const range = input?.type === "range" || input?.type === "number";
  const bounds = node.matches(PICTURE) ? boundsOf(node) : undefined;
  const pointOnly = !!surrounding(node, "[data-agent-point-only]");
  const shortcut =
    node.dataset.agentShortcut ??
    (node.matches('[data-cursor-id^="row:"]')
      ? node.querySelector<HTMLElement>("[data-agent-shortcut]")?.dataset.agentShortcut
      : undefined);
  return {
    name: nameOf(node),
    shortcut,
    pointOnly: pointOnly || undefined,
    role: bounds
      ? "picture"
      : scroll
        ? "scroll"
        : (node.getAttribute("role") ?? input?.type ?? node.localName),
    plugin,
    pane: surrounding(node, "[data-cursor-pane]")?.dataset.cursorPane,
    ...pictureOf(node),
    bounds,
    enabled: !disabled(node),
    selected:
      flag(selected) ??
      (check?.matches("[type=checkbox],[type=radio]") ? check.checked : undefined),
    expanded: flag(node.getAttribute("aria-expanded")),
    settable: (!pointOnly && settable(node)) || undefined,
    value: pointOnly
      ? (node.getAttribute("aria-valuetext") ?? undefined)
      : range
        ? input.value
        : (compact(choice?.selectedOptions[0]?.label) ??
          node.getAttribute("aria-valuetext") ??
          undefined),
    min: range && !pointOnly ? input.min || undefined : undefined,
    max: range && !pointOnly ? input.max || undefined : undefined,
    options: choice
      ? Array.from(choice.options)
          .slice(0, 60)
          .map((o) => compact(o.label))
      : undefined,
  };
}

function snapshot(wanted?: Command, region?: AgentRegion) {
  const targets = new Map<Target, ReturnType<typeof describe>>();
  const context: string[] = [];
  const dialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
  function visit(root: ParentNode, plugin?: string) {
    for (const node of root.querySelectorAll<Target>("*")) {
      if (targets.size >= (wanted ? 2 : 300)) break;
      if (node.closest(PRIVATE) || (node.closest("[aria-hidden=true]") && !node.matches(FRAME)))
        continue;
      const mount =
        node.closest<HTMLElement>("[data-plugin-contribution]")?.dataset.pluginContribution ??
        plugin;
      if (node.shadowRoot) visit(node.shadowRoot, mount);
      if (wanted?.plugin && wanted.plugin !== mount) continue;
      // The app draws all lanes into one backing canvas. Only its per-picture anchors
      // correspond to user targets. Plugins may draw their own interactive canvases.
      if (!mount && node.matches("canvas")) continue;
      if (
        node.matches(
          "input[type=hidden],input[type=password],input[type=file],[autocomplete*=password]",
        )
      )
        continue;
      const simple = node.matches(CONTROLS);
      // A lane and frame can identify a picture without its generic control name.
      if (wanted && !wanted.target && !node.matches(FRAME)) continue;
      if (wanted?.target && simple && wanted.target !== nameOf(node)) continue;
      if (
        wanted &&
        !simple &&
        wanted.action !== "scroll" &&
        wanted.role !== "scroll" &&
        !(wanted.action === "activate" && wanted.button === "right")
      )
        continue;
      const scroll =
        !simple &&
        node.clientHeight > 0 &&
        node.scrollHeight > node.clientHeight + 1 &&
        /^(auto|scroll)$/.test(getComputedStyle(node).overflowY);
      const heading = !wanted && node.matches("h1,h2,h3,[role=status],[role=alert],output");
      if ((!simple && !scroll && !heading) || !visible(node, region)) continue;
      if (heading && context.length < 24) {
        const label = compact(textOf(node));
        if (label) context.push(label);
      }
      if (!simple && !scroll) continue;
      if (node.matches("input[type=checkbox],input[type=radio]") && node.closest("label")) continue;
      const info = describe(node, mount, scroll);
      if (!wanted || matches(info, wanted)) targets.set(node, info);
    }
  }
  visit(dialog ?? document);
  return { targets, context };
}

type Command = Exclude<AgentStep, { action: "say" | "wait" | "clear" }>;
interface TargetRef {
  node: Target;
  info: ReturnType<typeof describe>;
  anchor?: string;
}

function reference(node: Target, info: TargetRef["info"]): TargetRef {
  return { node, info, anchor: node.dataset.cursorId };
}

function matches(info: TargetRef["info"], step: Command) {
  return (
    (!step.target || step.target === info.name) &&
    (!step.plugin || step.plugin === info.plugin) &&
    (!step.role || step.role === info.role) &&
    (!step.lane || step.lane === info.lane) &&
    (step.frame === undefined || step.frame === info.frame) &&
    (!step.pane || step.pane === info.pane)
  );
}

// The node may have been replaced, reused by a virtual list, moved behind a dialog, or
// advanced to another frame while the pointer was travelling. Never redirect a pending click.
function live(ref: TargetRef, region?: AgentRegion) {
  const { node, info, anchor } = ref;
  if (!visible(node, region) || surrounding(node, PRIVATE) || node.dataset.cursorId !== anchor)
    return false;
  const plugin = surrounding(node, "[data-plugin-contribution]")?.dataset.pluginContribution;
  const now = describe(node, plugin, info.role === "scroll");
  return (
    now.name === info.name &&
    now.pointOnly === info.pointOnly &&
    now.shortcut === info.shortcut &&
    now.role === info.role &&
    now.plugin === info.plugin &&
    now.pane === info.pane &&
    now.frame === info.frame &&
    now.lane === info.lane
  );
}

const changed = { error: "Target changed. Observe again." };
const READY_MS = 750;

/** References belong to this connection. Look up named targets only as their step is reached. */
export function windowActions(pointer: ReturnType<typeof agentPointer>, signal: AbortSignal) {
  // References from an old attachment must not name a new window's first controls.
  let serial = crypto.getRandomValues(new Uint32Array(1))[0];
  const refs = new Map<number, TargetRef>();
  // A panel opened by start may still be populating when the next call arrives.
  let readyUntil = 0;
  async function picturesReady() {
    const end = performance.now() + READY_MS;
    while (resizing()) {
      if (performance.now() >= end) return false;
      await nextPaint();
      signal.throwIfAborted();
    }
    return true;
  }
  async function observe() {
    refs.clear();
    if (!(await picturesReady())) return { error: "Video is resizing. Observe again." };
    const { targets, context } = snapshot();
    const controls = Array.from(targets, ([node, info]) => {
      const ref = ++serial;
      refs.set(ref, reference(node, info));
      return { ref, ...info, ...(info.bounds && !info.plugin ? pictureDetails(node) : undefined) };
    });
    const panes = [...document.querySelectorAll<HTMLElement>("[data-cursor-pane]")]
      .filter((node) => controls.some((control) => control.pane === node.dataset.cursorPane))
      .map((node) => ({
        id: node.dataset.cursorPane,
        title: compact(node.ariaLabel),
        ...recordingDetails(node),
        active: node.ariaCurrent === "true",
        bounds: boundsOf(node),
      }));
    return {
      context,
      panes,
      controls,
      recommendedSteps: pointer.recommendedSteps(),
      viewport: { width: innerWidth, height: innerHeight },
    };
  }
  async function resolve(step: Command | LocatedStep, region?: AgentRegion) {
    if ("locate" in step) {
      const node = step.locate();
      if (!node || surrounding(node, PRIVATE) || surrounding(node, "[data-plugin-contribution]"))
        return changed;
      node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      return visible(node, region) ? reference(node, describe(node, undefined, false)) : changed;
    }
    if (step.ref !== undefined) {
      const ref = refs.get(step.ref);
      return ref && matches(ref.info, step) && live(ref, region) ? ref : changed;
    }
    // A plugin or Inspect can populate the new panel asynchronously. A known,
    // unique name proceeds immediately. Never retry a stale ref or a click.
    const find = () => [...snapshot(step, region).targets];
    let found = find();
    while (!found.length && performance.now() < readyUntil) {
      await nextPaint();
      signal.throwIfAborted();
      found = find();
    }
    if (found.length > 1)
      return {
        error: "Ambiguous target. Use an observed ref or specify its pane, plugin or role.",
      };
    if (!found.length) return { error: "Target not visible. Observe again." };
    return reference(...found[0]);
  }
  async function act(step: AgentStep | LocatedStep) {
    signal.throwIfAborted();
    if (step.action === "clear") {
      pointer.clear();
      return { cleared: true };
    }
    if (step.action === "wait") return { confirmed: await pointer.wait(step.caption) };
    if (step.action === "say") {
      pointer.say(step.caption);
      return { said: true };
    }
    await pointer.ready();
    const region =
      step.action === "activate" || step.action === "highlight" ? step.region : undefined;
    if (region && !(await picturesReady())) return changed;
    const ref = await resolve(step, region);
    if ("error" in ref) return ref;
    const { node, info } = ref;
    if (region && !info.bounds) return { error: "Picture region unavailable." };
    if (step.action !== "highlight" && info.pointOnly)
      return { error: "This control can only be highlighted." };
    if (step.action !== "highlight" && disabled(node)) return { error: "Control disabled." };
    if (step.action === "activate" && info.bounds && !region)
      return { error: "Choose a picture region." };
    if (
      (step.action === "set_value" && !info.settable) ||
      (step.action === "scroll" && info.role !== "scroll") ||
      (step.action === "activate" && info.role === "scroll" && step.button !== "right")
    )
      return { error: "Unsupported action for this control." };
    const timeline = seekTimeline(node);
    if (
      timeline &&
      step.action === "set_value" &&
      (!/^\d+$/.test(step.value.trim()) || Number(step.value) > Number(timeline.max))
    )
      return { error: `Choose a frame from 0 to ${timeline.max}.` };
    const rect = () => {
      const box = rectOf(node, region);
      return step.action === "highlight" ? clipToCell(node, box) : box;
    };
    const point = (r: DOMRect) =>
      step.action === "highlight"
        ? {
            clientX: Math.min(r.right - 3, innerWidth - 16),
            clientY: Math.min(r.bottom - 3, innerHeight - 22),
          }
        : pointIn(r, region);
    const shortcut =
      step.action === "activate" && step.button === "right" ? undefined : info.shortcut;
    const caption =
      step.caption ??
      (timeline && step.action === "set_value" ? `${info.name} ${Number(step.value)}` : info.name);
    const suffix = shortcut && `(${shortcut})`;
    const to = await pointer.move(
      rect,
      point,
      suffix && !caption.includes(suffix) ? `${caption} ${suffix}` : caption,
    );
    if (step.action !== "highlight") await pointer.pause().finished;
    if (!live(ref, region)) {
      pointer.clear();
      return changed;
    }
    if (step.action === "highlight") {
      const valid = () => live(ref, region) && (!("locate" in step) || step.locate() === node);
      await pointer.highlight(() => (valid() ? rect() : null), point);
      if (!valid()) return changed;
      return { pointing: info.name, shortcut, value: info.value };
    }
    const aligned = () => {
      const now = point(rect());
      return Math.hypot(now.clientX - to.clientX, now.clientY - to.clientY) <= 2;
    };
    if (!aligned() || disabled(node)) return changed;
    if (step.action !== "scroll") await pointer.press(to);
    signal.throwIfAborted();
    if (!live(ref, region) || disabled(node) || !aligned()) return changed;
    if ("locate" in step && step.locate() !== node) return changed;
    const error = invoke(step, node, point(rect()));
    if (!error) pointer.acted();
    await nextPaint();
    if (error) return { error };
    const pendingFrame = timeline ? await unshownFrame(timeline, signal) : undefined;
    return { invoked: info.name, shortcut, pendingFrame };
  }
  return async (request: AgentRequest): Promise<object> => {
    if (request.name === "capture_window") return captureWithoutVideo(signal);
    if (request.name === "observe") return observe();
    if (request.name === "compare" || request.name === "review_frames")
      return reviewFrames(request, act, pointer, signal);
    const plan = request.name === "show_setting" ? settingPath(request) : request;
    if ("error" in plan) return plan;
    const completed = [];
    for (const step of plan.steps) {
      if ("locate" in step && step.action === "activate" && step.locate()?.ariaSelected === "true")
        continue;
      const outcome = await act(step).catch(() => ({
        error: "Step interrupted. Check the current state before retrying.",
      }));
      signal.throwIfAborted();
      if ("error" in outcome)
        return { ...(await observe()), ...outcome, completed, failedStep: completed.length + 1 };
      completed.push(outcome);
      if ("confirmed" in outcome && !outcome.confirmed)
        return { completed, stopped: true, reason: "The user ended the review. Do not resume." };
      if ("pendingFrame" in outcome && outcome.pendingFrame !== undefined)
        return {
          ...(await observe()),
          completed,
          error: `Seek sent, but frame ${outcome.pendingFrame} is not displayed. No following steps ran. Check the picture before continuing.`,
        };
      if ("invoked" in outcome) readyUntil = performance.now() + READY_MS;
    }
    if ("setting" in plan)
      return { completed, page: plan.page, setting: plan.setting, hint: plan.hint };
    return { completed, ...(plan.observe ? await observe() : {}) };
  };
}
