import { useRef } from "react";
import { afterEach, expect, it } from "vite-plus/test";
import { cleanup, render } from "@testing-library/react";
import { useSpanWindow } from "./useSpanWindow";

afterEach(cleanup);

function Harness({ ids, heights }: { ids: readonly string[]; heights: Record<string, number> }) {
  const scroller = useRef<HTMLDivElement>(null);
  const { ref, start, end, before, after } = useSpanWindow(
    ids.map((id) => id),
    scroller,
  );
  return (
    <div
      ref={(node) => {
        scroller.current = node;
        if (node) {
          Object.defineProperty(node, "clientHeight", { value: 320, configurable: true });
          node.getBoundingClientRect = () => new DOMRect(0, 0, 200, 320);
        }
      }}
    >
      <div
        ref={(node) => {
          ref.current = node;
          if (node) {
            node.getBoundingClientRect = () => new DOMRect(0, 0, 200, 1000);
          }
        }}
        data-start={start}
        data-end={end}
        style={{ paddingTop: before, paddingBottom: after }}
      >
        {ids.slice(start, end).map((id) => (
          <div
            key={id}
            data-span={id}
            ref={(node) => {
              if (node) {
                const h = heights[id] ?? 40;
                node.getBoundingClientRect = () => new DOMRect(0, 0, 200, h);
              }
            }}
          >
            {id}
          </div>
        ))}
      </div>
    </div>
  );
}

it("settles without looping when a shorter row sits in the overscan band", () => {
  const ids = Array.from({ length: 40 }, (_, i) => `row-${i}`);
  // Rows 0..14 are 40px (600px total). Row 15 is 20px: inside high=320+8*40=640, outside high=320+8*20=480.
  const heights: Record<string, number> = { "row-15": 20 };
  const { container } = render(<Harness ids={ids} heights={heights} />);
  const list = container.querySelector("[data-end]");
  expect(Number(list?.getAttribute("data-end"))).toBeGreaterThan(0);
});
