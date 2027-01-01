// The smoke test's zoom-and-pan check, on the video the video scenario opened: dragging a zoomed picture must pan
// continuously across the whole drag, even after a double-click reset that would otherwise leave a DOM selection on
// the pointer anchor and trigger a native HTML5 dragstart/pointercancel.
const assert = require("node:assert/strict");
const { frames, page } = require("./smoke-kit.cjs");

module.exports.panZoom = async (window, middle, fittedWidth) => {
  const { js, wait } = page(window);
  const cx = Math.round(middle.x);
  const cy = Math.round(middle.y);
  const anchorRect = () =>
    js(
      "(() => { const r = document.querySelector('[data-cursor-id^=\"frame:\"]').getBoundingClientRect(); return { left: r.left, width: r.width }; })()",
    );
  const send = (type, x, y, extra = {}) =>
    window.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), ...extra });

  // Double-click the canvas first (reset gesture), then zoom in past 2x.
  send("mouseMove", cx, cy);
  for (const clickCount of [1, 2]) {
    send("mouseDown", cx, cy, { button: "left", clickCount });
    send("mouseUp", cx, cy, { button: "left", clickCount });
  }
  await frames({ js });
  for (let notch = 0; notch < 6; notch++) send("mouseWheel", cx, cy, { deltaX: 0, deltaY: 120 });
  await wait(
    `document.querySelector('[data-cursor-id^="frame:"]').getBoundingClientRect().width > ${fittedWidth} * 2`,
  );
  await frames({ js });

  const before = await anchorRect();
  const distance = 160;
  const steps = 16;
  send("mouseMove", cx - distance / 2, cy);
  send("mouseDown", cx - distance / 2, cy, { button: "left", clickCount: 1 });
  for (let step = 1; step <= steps; step++) {
    send("mouseMove", cx - distance / 2 + (distance * step) / steps, cy, {
      modifiers: ["leftButtonDown"],
    });
    await frames({ js });
  }
  send("mouseUp", cx + distance / 2, cy, { button: "left", clickCount: 1 });
  await frames({ js });

  const after = await anchorRect();
  const moved = after.left - before.left;
  assert.ok(
    moved > distance * 0.75,
    `Panning ${distance}px while zoomed in must follow the whole drag, but the picture only moved ${Math.round(moved)}px`,
  );

  // Double-click resets back to fitted.
  send("mouseMove", cx, cy);
  for (const clickCount of [1, 2]) {
    send("mouseDown", cx, cy, { button: "left", clickCount });
    send("mouseUp", cx, cy, { button: "left", clickCount });
  }
  await wait(
    `Math.abs(document.querySelector('[data-cursor-id^="frame:"]').getBoundingClientRect().width - ${fittedWidth}) <= 2`,
  );
};
