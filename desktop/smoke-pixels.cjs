// The smoke test's pixel scenario: what the viewer's real renderer puts on screen for an 8x8 picture of 4x4-pixel black
// and white blocks, on a second backend of its own started like `ax-devil local --video V`. The picture is enlarged
// many times, so its block edges show whether neighbouring source pixels are blended, and the bars around it show the
// colour of the empty field.
const assert = require("node:assert/strict");
const path = require("node:path");
const { SHOWN, SMOKE_ROOT, capture, page, restoreTheme, setTheme } = require("./smoke-kit.cjs");
const { inBackendWindow } = require("./smoke-twice.cjs");

const CHECKER = path.join(SMOKE_ROOT, "fixtures/video/checker_h264_8x8.mp4");
/** How far a decoded black or white may be off 0 or 255. */
const SLACK = 24;

function rgb({ bitmap, width, scale }, x, y) {
  const at = (Math.round(y * scale) * width + Math.round(x * scale)) * 4;
  // The bitmap is blue, green, red, alpha.
  return [bitmap[at + 2], bitmap[at + 1], bitmap[at]];
}

module.exports.run = () =>
  inBackendWindow(["--video", CHECKER], async (window) => {
    const { wait } = page(window);
    await wait(`${SHOWN} >= 0`);
    const canvas = "document.querySelector('canvas').getBoundingClientRect().toJSON()";
    const [darkShot, lightShot] = await restoreTheme(async () => {
      await setTheme(window, "dark");
      const first = await capture(window, canvas);
      await setTheme(window, "light");
      return [first, await capture(window, canvas)];
    });
    const box = darkShot.bounds;
    assert.deepEqual(lightShot.bounds, box, "Changing theme preserves the canvas layout");
    const side = Math.min(box.width, box.height);
    const left = box.left + (box.width - side) / 2;
    const top = box.top + (box.height - side) / 2;
    assert.ok(side > 64, `The 8x8 picture is shown enlarged, ${side} pixels wide`);

    // Beside the square picture the canvas is the empty field.
    const bar =
      box.width > box.height
        ? [box.left + 2, box.top + box.height / 2]
        : [box.left + box.width / 2, box.top + 2];
    assert.deepEqual(rgb(darkShot, ...bar), [0x0e, 0x0f, 0x10], "Dark theme keeps the dark field");
    assert.deepEqual(rgb(lightShot, ...bar), [255, 255, 255], "Light theme has a white field");

    // Along a line through the top row of blocks, every pixel is black or white but the one or two at the edge: a
    // blended edge would pass through greys over a stretch as wide as a source pixel.
    const y = top + side / 4;
    const sample = (shot) => {
      const values = [];
      for (let x = Math.ceil(left) + 1; x < left + side - 1; x++) values.push(rgb(shot, x, y)[0]);
      return values;
    };
    const line = sample(darkShot);
    assert.deepEqual(sample(lightShot), line, "Switching themes preserves the picture");
    const dark = line.filter((value) => value <= SLACK).length;
    const bright = line.filter((value) => value >= 255 - SLACK).length;
    assert.ok(
      dark > 0 && bright > 0,
      `Both block colours are on the line (${dark} dark, ${bright} bright)`,
    );
    assert.ok(
      line.length - dark - bright <= 2,
      `Enlarged pixels stay hard: ${line.length - dark - bright} of ${line.length} pixels on the line are grey`,
    );
  });
