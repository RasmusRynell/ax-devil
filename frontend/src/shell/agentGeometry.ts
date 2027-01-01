import type { AgentRegion } from "../client/windowBridge";
import { intersection } from "../playback/viewport";

/** Match the frame anchor to the cell that clips it in this viewer. */
export function pictureCell(node: Element) {
  const lane = node.getAttribute("data-cursor-id")?.match(/^frame:.*:(\d+)$/)?.[1];
  if (lane === undefined) return;
  return node.closest("[data-lane-width]")?.querySelector<HTMLElement>(`[data-lane="${lane}"]`);
}

/** Whole pictures and highlight rings stay inside their lane, even when zoomed. */
export function clipToCell(node: Element, box: DOMRect) {
  const cell = pictureCell(node)?.getBoundingClientRect();
  return cell ? DOMRect.fromRect(intersection(box, cell) ?? {}) : box;
}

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
  // Regions are relative to the full picture. Never move a hidden click into the visible crop.
  const r = region ? rectOf(node, region) : clipToCell(node, node.getBoundingClientRect());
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
