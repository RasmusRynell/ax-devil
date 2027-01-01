import { deviceStore } from "../client/deviceSettings";
import { DEFAULT_VALUES } from "../client/settings";

type Point = { clientX: number; clientY: number };
const translate = ({ clientX, clientY }: Point) => `translate3d(${clientX}px,${clientY}px,0)`;
const MAX_FLIGHT_MS = 1470;
const HIGHLIGHT_MS = 935;
const PAUSE_MS = 500;
const PRESS_MS = 215;
const STILL_CLICK_MS = 720;
const playbackRate = () =>
  Number(deviceStore.readSaved()["ui.agent_speed"] ?? DEFAULT_VALUES["ui.agent_speed"]) / 100;

// A critically damped spring, brought to rest exactly at the end of the slider's
// travel time. The correction cancels the remaining velocity without a bounce.
const spring = (t: number) => 1 - (1 + 5 * t) * Math.exp(-5 * t);
const terminalSpeed = 25 * Math.exp(-5);
const samples = 60;
const progress = Array.from({ length: samples + 1 }, (_, i) => {
  const t = i / samples;
  return (spring(t) + terminalSpeed * t * t * (1 - t)) / spring(1);
});

function flightPath(from: Point, to: Point, distance: number) {
  const dx = to.clientX - from.clientX;
  const dy = to.clientY - from.clientY;
  // Keep short hops straight. Bow longer reaches slightly towards the window
  // centre, with a quadratic control point inside the viewport.
  const x = from.clientX + dx / 2;
  const y = from.clientY + dy / 2;
  const side = dx * (innerHeight / 2 - y) > dy * (innerWidth / 2 - x) ? 1 : -1;
  const bend = (side * Math.min(28, Math.max(0, distance - 100) * 0.045)) / distance;
  const bowX = Math.max(0, Math.min(innerWidth, x - 2 * dy * bend)) - x;
  const bowY = Math.max(0, Math.min(innerHeight, y + 2 * dx * bend)) - y;
  const points = progress.map((p) => ({
    clientX: from.clientX + dx * p + 2 * (1 - p) * p * bowX,
    clientY: from.clientY + dy * p + 2 * (1 - p) * p * bowY,
  }));
  const frames = () => points.map((point) => ({ transform: translate(point) }));
  function retarget(next: Point, elapsed: number) {
    // Ease just the displacement into the remaining frames. Rebuilding the whole
    // path from the start would teleport the pointer when a panel resizes.
    const at = Math.min(samples - 1, Math.ceil(elapsed * samples));
    for (let i = at + 1; i <= samples; i++) {
      const t = (i - at) / (samples - at);
      const change = t * t * (3 - 2 * t);
      points[i].clientX += (next.clientX - to.clientX) * change;
      points[i].clientY += (next.clientY - to.clientY) * change;
    }
    to = next;
    return frames();
  }
  return { frames, retarget };
}

/** One pointer per attachment. Motion is local to the app and never moves the system mouse. */
export function agentPointer(layer: HTMLElement, signal: AbortSignal) {
  const ring = layer.querySelector<HTMLElement>("[data-agent-ring]")!;
  const cursor = layer.querySelector<HTMLElement>("[data-agent-cursor]")!;
  const arrow = cursor.querySelector("svg")!;
  const pulse = layer.querySelector<HTMLElement>("[data-agent-pulse]")!;
  const hint = layer.querySelector<HTMLElement>("[data-agent-hint]")!;
  const text = hint.querySelector<HTMLElement>("[data-agent-text]")!;
  const counter = hint.querySelector<HTMLElement>("[data-agent-progress]")!;
  const detail = hint.querySelector<HTMLElement>("[data-agent-detail]")!;
  const choices = hint.querySelector<HTMLElement>("[data-agent-wait]")!;
  const next = choices.querySelector<HTMLButtonElement>("[data-agent-next]")!;
  const cancel = choices.querySelector<HTMLButtonElement>("[data-agent-cancel]")!;
  let stopWaiting: (() => void) | undefined;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let speed = 1;
  const duration = (ms: number) => ms / speed;
  // Leave room for target readiness and transport in clients with a one-minute request timeout.
  const recommendedSteps = () => {
    const travel = reduced.matches ? 0 : MAX_FLIGHT_MS;
    const press = reduced.matches ? STILL_CLICK_MS : PRESS_MS;
    const longest = travel + Math.max(HIGHLIGHT_MS, 2 * PAUSE_MS + press);
    return Math.min(12, Math.floor(51000 / (longest / playbackRate() + 1500)));
  };
  // Use the same clock and cancellation as the flight. The second pause runs while
  // the app paints or decodes. Only the next movement needs to wait for it.
  const pause = () => layer.animate([], duration(PAUSE_MS));
  let rest: Animation | undefined;
  function acted() {
    rest = pause();
  }
  async function ready() {
    if (rest) await rest.finished;
    signal.throwIfAborted();
  }
  let position: Point | undefined;
  let follow = 0;
  let dismiss = 0;
  let dialog: Element | null = null;
  let target: DOMRect | undefined;

  function show() {
    signal.throwIfAborted();
    const modal = [...document.querySelectorAll("dialog[open]")].at(-1) ?? null;
    if (modal !== dialog && layer.matches(":popover-open")) layer.hidePopover();
    if (!layer.matches(":popover-open")) layer.showPopover();
    dialog = modal;
  }
  function unmark(fade = false) {
    cancelAnimationFrame(follow);
    if (ring.hidden) return;
    for (const animation of ring.getAnimations({ subtree: true })) animation.cancel();
    if (fade && !reduced.matches) {
      ring.animate([{ opacity: 1 }, { opacity: 0 }], 160).onfinish = () => {
        ring.hidden = true;
      };
    } else ring.hidden = true;
  }
  function clear() {
    stopWaiting?.();
    unmark();
    rest = undefined;
    target = undefined;
    clearTimeout(dismiss);
    for (const animation of layer.getAnimations({ subtree: true })) animation.cancel();
    if (layer.matches(":popover-open")) layer.hidePopover();
    cursor.hidden = hint.hidden = true;
    text.textContent = "";
  }
  signal.addEventListener("abort", clear, { once: true });

  // The chat or terminal command has returned. Keep only the local explanation, with no live
  // connection. User input, a new session or the timeout dismisses it.
  function leaveCue(end: () => void) {
    if (ring.hidden) cursor.hidden = true;
    if (ring.hidden && hint.hidden) return end();
    clearTimeout(dismiss);
    const release = window.setTimeout(end, 8000);
    signal.addEventListener("abort", () => clearTimeout(release), { once: true });
    for (const event of ["pointerdown", "keydown", "wheel"])
      window.addEventListener(event, end, { capture: true, signal, once: true });
  }

  // A small dialog may occupy the normal subtitle band. Prefer the margin below
  // it, then the top edge. Re-evaluate when changing zoom, text size or target.
  function placeCaption() {
    if (hint.hidden) return;
    hint.style.bottom = "";
    hint.classList.remove("top-m", "top-subtitle", "bottom-m");
    hint.classList.add("bottom-subtitle");
    const box = hint.getBoundingClientRect();
    // At a highlight the arrow extends beyond the bottom-right of the outline.
    const tail = arrow.clientHeight;
    const overlaps = (rect?: DOMRect, margin = 0) =>
      rect &&
      rect.left < box.right &&
      rect.right + margin > box.left &&
      rect.top < box.bottom &&
      rect.bottom + margin > box.top;
    const modal = dialog?.getBoundingClientRect();
    if (!overlaps(modal) && !overlaps(target, tail)) return;
    hint.classList.remove("bottom-subtitle");
    hint.classList.add("bottom-m");
    const lower = hint.getBoundingClientRect();
    if ((modal && modal.bottom > lower.top) || (target && target.bottom + tail > lower.top)) {
      // At high zoom a dialog can fill the window. Use the space above its buttons
      // when available, leaving both the title and the action row visible.
      const submit = dialog?.querySelector("button[type=submit]")?.getBoundingClientRect();
      const gap = innerHeight - lower.bottom;
      if (submit && target && submit.top - 2 * gap - lower.height > target.bottom + tail) {
        hint.style.bottom = `${innerHeight - submit.top + 2 * gap}px`;
        return;
      }
      hint.classList.remove("bottom-m");
      hint.classList.add(modal ? "top-m" : "top-subtitle");
    }
  }
  const resize = new ResizeObserver(placeCaption);
  resize.observe(layer);
  resize.observe(hint);
  signal.addEventListener("abort", () => resize.disconnect(), { once: true });
  function say(caption: string, gestureMs = 0) {
    show();
    clearTimeout(dismiss);
    const fresh = hint.hidden || text.textContent !== caption;
    hint.hidden = false;
    if (fresh) text.textContent = caption;
    for (const animation of hint.getAnimations()) animation.cancel();
    placeCaption();
    if (fresh)
      hint.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 130, easing: "ease-out" });
    dismiss = window.setTimeout(
      () => {
        const fade = hint.animate([{ opacity: 1 }, { opacity: 0 }], 180);
        fade.onfinish = () => {
          hint.hidden = true;
        };
      },
      Math.max(3000, caption.length * 52, gestureMs + 700),
    );
  }

  // These controls are private to the user. No timer, tool invocation or synthetic
  // click may advance a review, even if the highlighted target disappears.
  async function wait(
    caption: string,
    review?: { current: number; total: number; detail?: string },
  ) {
    await ready();
    const previous = document.activeElement;
    // A native modal makes everything outside it inert, including top-layer
    // popovers. Keep the private controls in its focus scope until answered.
    const activeModal = () => [...document.querySelectorAll("dialog:modal")].at(-1);
    const modal = activeModal();
    const home = layer.parentElement!;
    if (modal) modal.append(layer);
    say(caption);
    clearTimeout(dismiss);
    const last = review !== undefined && review.current === review.total;
    counter.textContent = review ? `${review.current} of ${review.total}` : "";
    detail.textContent = review?.detail ?? "";
    choices.hidden = false;
    next.textContent = last ? "Done" : "Next";
    cancel.hidden = last;
    placeCaption();
    const answer = new Promise<boolean>((resolve) => {
      const events = new AbortController();
      const mounted = new MutationObserver(() => {
        if (!layer.isConnected || !layer.matches(":popover-open") || modal !== activeModal())
          finish(false);
      });
      mounted.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["open"],
      });
      const finish = (accepted: boolean) => {
        events.abort();
        mounted.disconnect();
        stopWaiting = undefined;
        if (choices.contains(document.activeElement) && previous instanceof HTMLElement)
          previous.focus({ preventScroll: true });
        choices.hidden = hint.hidden = true;
        counter.textContent = detail.textContent = "";
        if (modal) {
          home.append(layer);
          if (accepted && !signal.aborted) show();
        }
        resolve(accepted);
      };
      stopWaiting = () => finish(false);
      const options = { signal: events.signal };
      next.addEventListener(
        "click",
        (e) => {
          if (e.isTrusted) finish(true);
        },
        options,
      );
      cancel.addEventListener(
        "click",
        (e) => {
          if (e.isTrusted) finish(false);
        },
        options,
      );
      window.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Escape" && event.isTrusted && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          }
        },
        { ...options, capture: true },
      );
      next.focus({ preventScroll: true });
      if (document.activeElement !== next) finish(false);
    });
    const confirmed = await answer;
    signal.throwIfAborted();
    if (!confirmed) clear();
    return confirmed;
  }

  async function move(rect: () => DOMRect, point: (box: DOMRect) => Point, caption: string) {
    show();
    // Sample once per gesture so changing speed never tears down an attachment or its refs.
    speed = playbackRate();
    unmark(true);
    cursor.hidden = false;
    target = rect();
    let to = point(target);
    const start = layer.previousElementSibling?.getBoundingClientRect();
    const from = position ?? {
      clientX: start ? start.x + start.width / 2 : innerWidth / 2,
      clientY: start ? start.y + start.height / 2 : innerHeight / 2,
    };
    const bottom = to.clientY + arrow.clientHeight > innerHeight;
    const right = to.clientX + arrow.clientWidth > innerWidth;
    // Rotate around the hotspot to keep the tail inside the app at an edge.
    arrow.style.rotate = bottom ? (right ? "180deg" : "-90deg") : right ? "90deg" : "0deg";
    cursor.style.transform = translate(to);
    const distance = Math.hypot(to.clientX - from.clientX, to.clientY - from.clientY);
    const travel =
      reduced.matches || distance <= 1
        ? 0
        : duration(Math.min(MAX_FLIGHT_MS, 370 + 33 * Math.sqrt(distance)));
    say(caption, travel + duration(2 * PAUSE_MS + (reduced.matches ? STILL_CLICK_MS : PRESS_MS)));
    if (travel) {
      const path = flightPath(from, to, distance);
      const flight = cursor.animate(path.frames(), travel);
      // Closing a panel can reflow the picture on the next paint. Follow the same
      // node during travel. A late move at the point of contact cancels the click.
      const track = () => {
        const box = rect();
        const next = point(box);
        if (
          box.width &&
          box.height &&
          (next.clientX !== to.clientX || next.clientY !== to.clientY)
        ) {
          target = box;
          to = next;
          const elapsed = Number(flight.currentTime) / travel;
          (flight.effect as KeyframeEffect).setKeyframes(path.retarget(next, elapsed));
          cursor.style.transform = translate(to);
          placeCaption();
        }
        follow = requestAnimationFrame(track);
      };
      follow = requestAnimationFrame(track);
      try {
        await flight.finished;
      } finally {
        cancelAnimationFrame(follow);
      }
    }
    signal.throwIfAborted();
    position = to;
    return to;
  }

  async function highlight(rect: () => DOMRect | null, point: (box: DOMRect) => Point) {
    const track = () => {
      const box = rect();
      if (!box || signal.aborted) {
        clear();
        return;
      }
      if (
        !target ||
        ring.hidden ||
        target.x !== box.x ||
        target.y !== box.y ||
        target.width !== box.width ||
        target.height !== box.height
      ) {
        target = box;
        placeCaption();
        position = point(box);
        cursor.style.transform = translate(position);
        const inset = 3;
        const left = Math.max(box.left, inset),
          top = Math.max(box.top, inset);
        Object.assign(ring.style, {
          left: `${left}px`,
          top: `${top}px`,
          width: `${Math.max(0, Math.min(innerWidth - inset, box.right) - left)}px`,
          height: `${Math.max(0, Math.min(innerHeight - inset, box.bottom) - top)}px`,
        });
        ring.hidden = false;
      }
      follow = requestAnimationFrame(track);
    };
    unmark();
    track();
    if (ring.hidden) return;
    if (reduced.matches) {
      await ring.animate([{ opacity: 0.45 }, { opacity: 1 }], duration(HIGHLIGHT_MS)).finished;
      return;
    }
    // The outline stays on the exact target. Only its echo expands, even on a wide row.
    const expand = (size: number) => 1 + 20 / Math.max(20, size);
    const scale = `${expand(ring.offsetWidth)} ${expand(ring.offsetHeight)}`;
    await ring.firstElementChild!.animate(
      [
        { opacity: 1, scale: "1" },
        { opacity: 0, scale },
      ],
      { duration: duration(HIGHLIGHT_MS), easing: "ease-out" },
    ).finished;
  }

  async function press(point: Point) {
    for (const animation of pulse.getAnimations()) animation.cancel();
    pulse.style.left = `${point.clientX}px`;
    pulse.style.top = `${point.clientY}px`;
    const click = pulse.animate(
      reduced.matches
        ? [{ opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0 }]
        : [
            { opacity: 1, scale: "0.45" },
            { opacity: 1, scale: "1", offset: 0.28 },
            { opacity: 0, scale: "1.85" },
          ],
      {
        duration: reduced.matches
          ? duration(STILL_CLICK_MS)
          : Math.min(1850, Math.max(420, duration(1050))),
        easing: "ease-out",
      },
    );
    // A stationary pointer still needs a visible click before a dialog covers it.
    if (reduced.matches) await click.finished;
    else {
      await arrow.animate([{ scale: "1" }, { scale: "0.72" }], {
        duration: duration(PRESS_MS),
        easing: "ease-out",
      }).finished;
      // Let the release and ripple finish while the next control is opening.
      arrow.animate([{ scale: "0.72" }, { scale: "1" }], {
        duration: duration(415),
        easing: "ease-out",
      });
    }
    signal.throwIfAborted();
  }
  return {
    ready,
    move,
    pause,
    press,
    acted,
    highlight,
    say,
    wait,
    clear,
    leaveCue,
    recommendedSteps,
  };
}
