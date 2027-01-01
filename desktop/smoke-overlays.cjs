// The smoke test's overlay scenarios on the real canvas: what the picture's marks are made of must not depend on the app
// theme or the page zoom, and what the pointer shows (outline, chip, object page) must sit on the marks that are drawn.
// Run on frame 0 of MINI-02 (one lane, DET), whose object 3 is the box 31,22 16×24 in the declared extent.
const { pressShortcut } = require("./shortcut-input.cjs");
const assert = require("node:assert/strict");
const {
  capture,
  colourCount,
  colourful,
  until,
  moveTo,
  page,
  pixelsInside,
  saveScreenshot,
  setView,
} = require("./smoke-kit.cjs");

const OBJECT = { x: 31, y: 22, width: 16, height: 24 };
const PICTURE = `document.querySelector('[data-cursor-id^="frame:"]').getBoundingClientRect().toJSON()`;

module.exports.overlays = async (window, { setTheme, extent }) => {
  const { js, wait } = page(window);
  const away = () => moveTo(window, 4, 4);
  const boxOf = ({ left, top, width, height }) => ({
    left: left + (OBJECT.x / extent.width) * width,
    right: left + ((OBJECT.x + OBJECT.width) / extent.width) * width,
    top: top + (OBJECT.y / extent.height) * height,
    bottom: top + ((OBJECT.y + OBJECT.height) / extent.height) * height,
  });

  // A theme or zoom is shown once the marks were drawn for it: the picture holds colour and stops changing.
  const drawn = async () => {
    let last;
    return until(
      async () => {
        const shot = await capture(window, PICTURE);
        const count = colourCount(shot, shot.bounds);
        if (count > 0 && count === last) return shot;
        last = count;
      },
      "the overlay marks to settle on the picture",
      5000,
    );
  };

  // The sidebar is closed: at 150% zoom a window of this size is narrow enough for it to fill the window.
  await js("document.querySelector('header [aria-label=Sidebar]').click()");
  await away();

  // (a) With one lane its name is in the header. Check the entire picture in both themes.
  await setTheme("light");
  const light = await drawn();
  await setTheme("dark");
  const dark = await drawn();
  assert.equal(light.scale, dark.scale);
  assert.deepEqual(light.bounds, dark.bounds, "Changing theme preserves the overlay layout");
  const area = pixelsInside(light, light.bounds);
  let differing = 0;
  for (let y = area.top; y < area.bottom; y++) {
    for (let x = area.left; x < area.right; x++) {
      const at = (y * light.width + x) * 4;
      for (let channel = at; channel < at + 3; channel++) {
        if (Math.abs(light.bitmap[channel] - dark.bitmap[channel]) > 2) {
          differing++;
          break;
        }
      }
    }
  }
  assert.equal(
    differing,
    0,
    "The picture's marks must look the same in the light and the dark theme",
  );
  await setTheme("light");

  // (b) A label keeps its size on screen when the page is zoomed: the id label above object 3 is as many device pixels
  // tall at 100% as at 150%. It is the tallest run of coloured pixels, in the first columns from the box's top-left
  // corner, that ends at the corner: the box's side below it is left out, and the columns are several because where the
  // label's text starts shifts by a pixel with the picture's size, so some column is always free of it.
  const labelHeight = (shot) => {
    const { scale, bounds } = shot;
    const { left, top } = boxOf(bounds);
    const [x, y] = [Math.round(left * scale), Math.round(top * scale)];
    let tallest = 0;
    for (const dx of [0, 1, 2, 3, 4, 5]) {
      let run = 0;
      for (let at = y - 60; at <= y; at++) {
        run = colourful(shot, x + dx, at) ? run + 1 : 0;
        tallest = Math.max(tallest, run);
      }
    }
    return tallest;
  };
  const heights = [];
  for (const zoom of [1, 1.5]) {
    await setView(window, [1100, 720], zoom);
    heights.push(labelHeight(await drawn()));
  }
  assert.ok(
    heights[0] >= 10 && heights[0] <= 30,
    `The label must be measured: ${heights[0]} device pixels`,
  );
  assert.ok(
    Math.abs(heights[0] - heights[1]) <= 1,
    `A label must be as tall at 150% zoom as at 100%: ${heights[1]} against ${heights[0]} device pixels`,
  );
  await setView(window, [1100, 720], 1);

  // (c) After a wheel zoom the outline of the hovered object lies on the box that is drawn. The box's edges are read
  // from the pixels with the pointer away, the outline's from the page once the pointer is over the object.
  const middle = (box) => [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
  let shot = await drawn();
  const [wheelX, wheelY] = middle(boxOf(shot.bounds));
  await moveTo(window, wheelX, wheelY);
  for (let notch = 0; notch < 3; notch++)
    window.webContents.sendInputEvent({
      type: "mouseWheel",
      x: Math.round(wheelX),
      y: Math.round(wheelY),
      deltaX: 0,
      deltaY: 100,
    });
  const before = shot.bounds.width;
  const canvasSize = () =>
    js(
      "(() => { const r = document.querySelector('canvas').getBoundingClientRect(); return [r.width, r.height]; })()",
    );
  const canvasBefore = await canvasSize();
  await wait(
    `document.querySelector('[data-cursor-id^="frame:"]').getBoundingClientRect().width > ${before} * 1.4`,
  );
  await away();
  // The zoomed picture's anchors reach past the cell; that must neither scroll the page nor shrink the canvas.
  assert.deepEqual(
    await js(
      "(() => { const main = document.querySelector('main'); return [main.scrollWidth - main.clientWidth, main.scrollHeight - main.clientHeight]; })()",
    ),
    [0, 0],
    "After a wheel zoom the page must not scroll in either direction",
  );
  assert.deepEqual(
    await canvasSize(),
    canvasBefore,
    "A wheel zoom must not change the canvas's size",
  );
  await wait("!document.querySelector('[data-outline]')");
  shot = await drawn();
  const expected = boxOf(shot.bounds);
  const edges = (box) => {
    const { scale } = shot;
    const [midX, midY] = middle(box).map((value) => Math.round(value * scale));
    const near = (from, to, along) => {
      for (let at = from; at !== to; at += Math.sign(to - from)) if (along(at)) return at;
      assert.fail(`No box edge between device pixels ${from} and ${to} at scale ${scale}`);
    };
    const slack = 10;
    const left = near(Math.round(box.left * scale) - slack, midX, (x) => colourful(shot, x, midY));
    const right = near(Math.round(box.right * scale) + slack, midX, (x) =>
      colourful(shot, x, midY),
    );
    const highX = Math.round((box.left + 0.8 * (box.right - box.left)) * scale);
    const top = near(Math.round(box.top * scale) - slack, midY, (y) => colourful(shot, highX, y));
    return { left: left / scale, right: (right + 1) / scale, top: top / scale };
  };
  const drawnEdges = edges(expected);
  const [hoverX, hoverY] = middle(expected);
  await moveTo(window, hoverX, hoverY);
  await wait(
    "document.querySelector('[data-outline=hover]') && document.querySelector('[role=tooltip]')",
  );
  const outline = await js(
    "(() => { const r = document.querySelector('[data-outline=hover]').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })()",
  );
  // The chip stays inside the viewer and clear of the object it names.
  const chip = await js(
    "(() => { const r = document.querySelector('[role=tooltip]').getBoundingClientRect(); const c = document.querySelector('canvas').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, within: r.left >= c.left && r.right <= c.right && r.top >= c.top && r.bottom <= c.bottom }; })()",
  );
  assert.ok(chip.within, "The hover chip must stay inside the viewer");
  assert.ok(
    chip.right <= outline.left ||
      outline.right <= chip.left ||
      chip.bottom <= outline.top ||
      outline.bottom <= chip.top,
    `The hover chip ${JSON.stringify(chip)} must not cover the hovered box ${JSON.stringify(outline)}`,
  );
  for (const edge of ["left", "right", "top"])
    assert.ok(
      Math.abs(drawnEdges[edge] - outline[edge]) <= 2.5,
      `After a wheel zoom the hover outline's ${edge} edge is at ${outline[edge]}, the drawn box's at ${drawnEdges[edge]}`,
    );

  // The chip in both themes.
  for (const theme of ["light", "dark"]) {
    await setTheme(theme);
    await moveTo(window, hoverX, hoverY);
    await wait("document.querySelector('[role=tooltip]')");
    await js("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
    await saveScreenshot(window, `drw012-chip-${theme}.webp`);
  }
  await setTheme("light");

  // (d) The chip names the object; a click picks it, and the media tools, opened afterwards, show its page with its
  // fields. Escape on the picture drops the outline and leaves the page; Back closes the page.
  assert.match(await js("document.querySelector('[role=tooltip]').textContent"), /^3/);
  for (const type of ["mouseDown", "mouseUp"])
    window.webContents.sendInputEvent({
      type,
      x: Math.round(hoverX),
      y: Math.round(hoverY),
      button: "left",
      clickCount: 1,
    });
  await wait("document.querySelector('[data-outline=selected]')");
  const PAGE = 'aside[aria-label="Media tools"] section[aria-label="Object page"]';
  const tools = () => pressShortcut(window, "Ctrl+B");
  tools();
  await wait(`document.querySelector('${PAGE} [aria-busy=false]')`);
  const text = await js(`document.querySelector('${PAGE}').innerText`);
  assert.match(text, /^Objects\n3\nperson\nscore 0\.51\n/);
  assert.match(
    text,
    /Classification \d+\n(?:.*\n)*?score\n0\.51\n/i,
    "The page must list the object's fields",
  );
  assert.doesNotMatch(text, /Loading|Not in this frame|not available/);
  assert.ok(
    await js("!!document.querySelector('[data-outline=selected]')"),
    "The selected object has an outline",
  );
  pressShortcut(window, "Escape");
  await wait("!document.querySelector('[data-outline=selected]')");
  assert.ok(
    await js(`!!document.querySelector('${PAGE}')`),
    "Escape on the picture keeps the page",
  );
  await js(`document.querySelector('${PAGE} button[aria-label^=Back]').click()`);
  await wait(`!document.querySelector('${PAGE}')`);
  tools();
  await wait("!document.querySelector('aside[aria-label=\"Media tools\"]')");
  return { point: [hoverX, hoverY] };
};
