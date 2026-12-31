import type { AgentRegion } from "../client/windowBridge";

/** A target or a normalized region of a picture, in viewport pixels. */
export function rectOf(node: Element, region?: AgentRegion) {
  const box = node.getBoundingClientRect();
  if (!region) return box;
  return new DOMRect(
    box.x + box.width * region.x,
    box.y + box.height * region.y,
    box.width * region.width,
    box.height * region.height,
  );
}

/** The hit test and the click use the same point. Keep a cropped picture region’s exact center. */
export function pointIn(r: DOMRect, region?: AgentRegion) {
  return {
    clientX: region ? r.x + r.width / 2 : (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2,
    clientY: region
      ? r.y + r.height / 2
      : (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2,
  };
}

/** Reject a covered control even inside an open shadow tree contributed by a plugin. */
export function visible(node: Element, region?: AgentRegion) {
  if (
    !node.isConnected ||
    !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  )
    return false;
  const r = rectOf(node, region);
  if (r.width < 2 || r.height < 2) return false;
  const { clientX: x, clientY: y } = pointIn(r, region);
  let hit = document.elementFromPoint(x, y);
  while (hit && !node.contains(hit) && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (inner === hit) break;
    hit = inner;
  }
  return !!hit && node.contains(hit);
}

/** Grid sizing can lag a pane resize until the next ResizeObserver delivery. */
export function resizing() {
  for (const grid of document.querySelectorAll<HTMLElement>("[data-lane-width]")) {
    const { clientWidth, clientHeight, dataset } = grid;
    if (!clientWidth || !clientHeight) continue;
    if (
      Math.abs(clientWidth - Number(dataset.laneWidth)) > 1 ||
      Math.abs(clientHeight - Number(dataset.laneHeight)) > 1
    )
      return true;
  }
  return false;
}
