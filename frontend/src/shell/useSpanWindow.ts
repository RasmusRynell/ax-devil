import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Rows drawn beyond the visible ones on each side, so scrolling never shows a gap. */
const OVERSCAN = 8;
/** Rows drawn before the first measurement, enough to measure one and fill any sidebar. */
const FIRST_PAINT = 60;
/** Maximum synchronous layout re-measures before stopping a boundary oscillation. */
const MAX_LAYOUT_PASSES = 8;

type Span = { start: number; end: number; before: number; after: number };

const same = (a: Span, b: Span) =>
  a.start === b.start &&
  a.end === b.end &&
  Math.abs(a.before - b.before) < 0.5 &&
  Math.abs(a.after - b.after) < 0.5;

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * Which of the rows `ids` a list has to draw when the rows differ in height, inside a scrolling `scroller` that
 * holds the list and more. Attach `ref` to the list; the rows are `[start, end)` and the list is padded by `before`
 * and `after`, the height of the rows left out. A row is measured once drawn (it carries `data-span`, set to its id), and
 * until then counts as the least height measured, so the heights follow the zoom. Measurements live in refs: the
 * caller renders again only when the rows to draw change.
 */
export function useSpanWindow(ids: readonly string[], scroller: RefObject<HTMLElement | null>) {
  const ref = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const least = useRef(0);
  const rows = useRef(ids);
  const layoutPasses = useRef(0);
  const [span, setSpan] = useState<Span>({
    start: 0,
    end: Math.min(ids.length, FIRST_PAINT),
    before: 0,
    after: 0,
  });

  const heightOf = (id: string | undefined) => (id && heights.current.get(id)) || least.current;

  const update = useCallback(
    (fromLayout = false) => {
      const list = ref.current;
      const box = scroller.current;
      if (!list || !box) return;
      const measured = [...list.querySelectorAll<HTMLElement>("[data-span]")].map(
        (element) => [element.dataset.span ?? "", element.getBoundingClientRect().height] as const,
      );
      measured.forEach(([id, height]) => {
        if (height > 0) heights.current.set(id, height);
      });
      const all = rows.current;
      // Compute the minimum across all known row heights in `all`, not just the currently drawn slice,
      // so a shorter row sitting in the overscan band cannot shrink `least` and oscillate in and out.
      let smallest = Infinity;
      for (const id of all) {
        const h = heights.current.get(id);
        if (h !== undefined && h > 0 && h < smallest) smallest = h;
      }
      least.current = Number.isFinite(smallest) ? smallest : least.current;
      const first: Span = { start: 0, end: Math.min(all.length, FIRST_PAINT), before: 0, after: 0 };
      if (least.current === 0 || box.clientHeight === 0) {
        setSpan((now) => {
          if (same(now, first)) {
            layoutPasses.current = 0;
            return now;
          }
          if (fromLayout && ++layoutPasses.current > MAX_LAYOUT_PASSES) return now;
          return first;
        });
        return;
      }
      // The viewport in the list's own coordinates, whose top edge is where the first row starts.
      const seen = box.getBoundingClientRect().top - list.getBoundingClientRect().top;
      const low = seen - OVERSCAN * least.current;
      const high = seen + box.clientHeight + OVERSCAN * least.current;
      let start = 0;
      let before = 0;
      while (start < all.length && before + heightOf(all[start]) <= low)
        before += heightOf(all[start++]);
      let end = start;
      let bottom = before;
      while (end < all.length && bottom < high) bottom += heightOf(all[end++]);
      let after = 0;
      for (let at = end; at < all.length; at++) after += heightOf(all[at]);
      const next = { start, end, before, after };
      setSpan((now) => {
        if (same(now, next)) {
          layoutPasses.current = 0;
          return now;
        }
        if (fromLayout && ++layoutPasses.current > MAX_LAYOUT_PASSES) return now;
        return next;
      });
    },
    [scroller],
  );

  // Rows come and go and change height with each render; measure what is drawn.
  useLayoutEffect(() => {
    if (!sameIds(rows.current, ids)) {
      layoutPasses.current = 0;
    }
    rows.current = ids;
    update(true);
  });
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const onExternal = () => {
      layoutPasses.current = 0;
      update(false);
    };
    box.addEventListener("scroll", onExternal, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onExternal);
    observer?.observe(box);
    return () => {
      box.removeEventListener("scroll", onExternal);
      observer?.disconnect();
    };
  }, [scroller, update]);

  /** Scrolls the scroller just far enough to bring row `index` into view, drawn or not. */
  const reveal = (index: number) => {
    const list = ref.current;
    const box = scroller.current;
    if (!list || !box || least.current === 0) return;
    const origin =
      list.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    let top = origin;
    for (let at = 0; at < index; at++) top += heightOf(rows.current[at]);
    const bottom = top + heightOf(rows.current[index]);
    if (top < box.scrollTop) box.scrollTop = top;
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight;
    layoutPasses.current = 0;
    update(false);
  };

  const start = Math.min(span.start, ids.length);
  const end = Math.min(span.end, ids.length);
  return { ref, start, end, before: span.before, after: span.after, reveal };
}
