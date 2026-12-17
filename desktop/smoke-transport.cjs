// The smoke test's transport scenario, on the video the video scenario opened: what the browser does with the seek
// bar's track, and with controls that have faded out.
const assert = require("node:assert/strict");
const { center, page, settled, showChrome, until } = require("./smoke-kit.cjs");

const SHOWN = `Number.parseInt(document.querySelector("input[aria-label=Frame]")?.value ?? "")`;
const TRANSPORT = "document.querySelector('[data-keeps-chrome=transport]')";

/**
 * A press on the seek bar's track goes to the frame under the pointer: the ends of the track are the first and the last
 * frame, and the middle of it is the middle of the video.
 */
async function seekTrack(window) {
  const { js } = page(window);
  await showChrome(window);
  const aligned = await js(`(() => {
    const bar = document.querySelector('[data-cursor-id="transport:seek"]');
    const rail = bar?.previousElementSibling;
    if (!bar || !rail) return false;
    const b = bar.getBoundingClientRect();
    const r = rail.getBoundingClientRect();
    return Math.abs((b.top + b.bottom) / 2 - (r.top + r.bottom) / 2) <= 1;
  })()`);
  assert.equal(
    aligned,
    true,
    "The seek bar and its cached-frames rail share the same vertical center",
  );
  const bar = await settled(window, center("transport:seek"));
  const last = await js(`Number(document.querySelector('[data-cursor-id="transport:seek"]').max)`);
  const near = Math.max(2, Math.round(last * 0.05));
  for (const [what, x, frame, allowed] of [
    ["last", bar.right - 1, last, 0],
    ["first", bar.left + 1, 0, 0],
    ["middle", (bar.left + bar.right) / 2, Math.round(last / 2), near],
  ]) {
    for (const type of ["mouseMove", "mouseDown", "mouseUp"])
      window.webContents.sendInputEvent({
        type,
        x: Math.round(x),
        y: bar.y,
        button: "left",
        clickCount: 1,
      });
    await until(
      async () => Math.abs((await js(SHOWN)) - frame) <= allowed,
      `a press at the ${what} of the track shows frame ${frame} of ${last}`,
    );
  }
}

/**
 * The docked transport sits below the video without overlapping it and stays visible and interactive without hover.
 */
async function dockedControls(window) {
  const { js } = page(window);
  assert.equal(
    await js(`Number(getComputedStyle(${TRANSPORT}).opacity)`),
    1,
    "The docked transport stays visible",
  );
  assert.notEqual(
    await js(`getComputedStyle(${TRANSPORT}).pointerEvents`),
    "none",
    "The docked transport stays interactive",
  );
  const separate = await js(`(() => {
    const t = ${TRANSPORT}.getBoundingClientRect();
    const c = document.querySelector('canvas').getBoundingClientRect();
    return t.top >= c.bottom - 1;
  })()`);
  assert.ok(separate, "The docked transport sits below the video canvas without overlapping it");
}

module.exports.transport = async (window) => {
  await seekTrack(window);
  await dockedControls(window);
};
