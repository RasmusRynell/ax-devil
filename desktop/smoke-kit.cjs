// What the desktop smoke test and its remote-server scenario share: driving a window's page, finding controls by
// their cursor ids, and a few checks on the page itself.
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: pollInterval } = require("node:timers/promises");
const { isDeepStrictEqual } = require("node:util");

// Fixtures and screenshots live under the repository, or under `AX_DEVIL_SMOKE_ROOT` when the app is packaged.
const {
  SCREENSHOTS,
  SMOKE_ROOT,
  saveFailure,
  saveScreenshot,
  toWebp,
} = require("./smoke-shot.cjs");
// How long one scenario may run before the launch fails naming it; a scenario that needs longer exports `timeoutMs`.
const { SCENARIO_TIMEOUT_MS, START_TIMEOUT_MS } = require("./smoke-budget.cjs");
// How long the start of every launch (the first page and Initial Setup) may take before the launch fails naming it.

// AX_DEVIL_SMOKE_SLOWDOWN=4 runs every page's scripts that many times slower, and makes the start and scenario timeouts and the launch
// deadline that much longer; the waits inside a scenario keep their own limits.
const slowdown = () => Math.max(1, Number(process.env.AX_DEVIL_SMOKE_SLOWDOWN) || 1);

/**
 * The folder the app under test keeps its state in, from the environment the app got (`scripts/isolated` and
 * `scripts/smoke-packaged.sh` both set `XDG_STATE_HOME` to a private folder in the temporary one). A scenario that
 * writes a fixture there refuses any other folder, so a run outside them never touches a user's own files.
 */
function isolatedState() {
  const given = process.env.XDG_STATE_HOME;
  const refuse = (why) =>
    new Error(
      `The smoke test writes state only in a private folder: ${why}; run it through scripts/isolated`,
    );
  if (!given || !path.isAbsolute(given)) throw refuse("XDG_STATE_HOME is not an absolute path");
  let state, temporary;
  try {
    state = fsSync.realpathSync.native(given);
    temporary = fsSync.realpathSync.native(os.tmpdir());
  } catch {
    throw refuse(`${given} does not exist`);
  }
  const inside = path.relative(temporary, state);
  if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside))
    throw refuse(`${given} is not inside ${os.tmpdir()}`);
  return state;
}

// Runs expressions in a window's page; `wait` polls one until it is truthy. Results are copied out of the page, so
// an expression must not evaluate to a DOM node.
const page = (window) => {
  const js = (expression) => window.webContents.executeJavaScript(expression);
  const wait = (expression) =>
    until(
      () => js(`Boolean(${expression})`),
      async () =>
        `${expression}\n${await js("document.body.innerText")}\n${await saveFailure(window)}`,
    );
  return { js, wait };
};

// Use the same entry points as a person, regardless of which view a preceding scenario left open.
async function showSources(window, display) {
  const { js, wait } = page(window);
  await js("document.querySelector('header [aria-label=Sidebar][aria-pressed=false]')?.click()");
  await wait("document.querySelector('nav [aria-label=Sources]')");
  await js("document.querySelector('nav [aria-label=Sources][aria-pressed=false]')?.click()");
  const mode = display === "Live" ? "live" : "offline";
  const radio = `document.querySelector('aside input[type=radio][value=${mode}]')`;
  await wait(radio);
  await js(`${radio}.click()`);
  await wait(`${radio}?.checked`);
  if (display === "Live") return;
  const button = `document.querySelector('aside [aria-label=${display}]')`;
  await wait(button);
  await js(`${button}.click()`);
  await wait(`${button}?.ariaPressed === "true"`);
}

// Toggle hidden items in the current Sources list.
async function toggleHiddenItems(window) {
  const { js, wait } = page(window);
  await js("document.querySelector('aside [aria-label=\"Sort and filter\"]').click()");
  const option = `[...document.querySelectorAll('[role=menuitemcheckbox]')].find((item) => item.textContent === 'Show Hidden Items')`;
  await wait(option);
  await js(`${option}.click()`);
  await wait("!document.querySelector('[role=menu]')");
}

// Open Add Video from File in both occupied and empty workspaces.
async function openAddVideo(window) {
  const { js, wait } = page(window);
  await js(
    "document.querySelector('[role=menu]') && document.querySelector('[aria-expanded=true]').click()",
  );
  await js(
    "[...document.querySelectorAll('[data-top]')].find((b) => b.textContent === 'File').click()",
  );
  const item =
    "[...document.querySelectorAll('[role=menuitem]')].find((b) => b.textContent.startsWith('Add Video'))";
  await wait(item);
  await js(`${item}.click()`);
}

// Waits until the window has drawn the state it is in.
const frames = (driver) =>
  driver.js("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");

// The open dialog's width and height, once drawn, for a check that a change inside it leaves its size alone.
async function dialogSize(driver) {
  await frames(driver);
  return driver.js(
    "(() => { const box = document.querySelector('dialog[open]').getBoundingClientRect(); return `${box.width}x${box.height}`; })()",
  );
}

// Sizes or repositions a window and zooms its page, then waits until the page reports the geometry the fit checks
// assume: the window's size divided by the zoom, in CSS pixels. Both changes reach the page some time after the calls
// return, and below 640 CSS pixels the layout changes (the sidebar fills the window), so measuring earlier sees an
// intermediate layout.
async function setView(window, target, zoom) {
  const { js } = page(window);
  const [width, height] = Array.isArray(target) ? target : [target.width, target.height];
  if (Array.isArray(target)) window.setSize(width, height);
  else window.setBounds(target);
  window.webContents.setZoomFactor(zoom);
  const expected = [width / zoom, height / zoom];
  let seen;
  await until(
    async () => {
      seen = await js("[innerWidth, innerHeight]");
      return seen.every((size, axis) => Math.abs(size - expected[axis]) <= 1);
    },
    () =>
      `the page must be ${expected.join("x")} CSS pixels at ${width}x${height} and ${zoom * 100}% zoom, but is ${seen.join("x")}`,
  );
  await frames({ js });
}

// The docked transport is always visible and interactive; verify it is present when a video pane is shown.
async function showChrome(window) {
  const { js } = page(window);
  const video = await js(
    "(() => { const r = document.querySelector('[data-chrome-idle]')?.getBoundingClientRect(); return r && r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()",
  );
  if (!video) return;
  const shown = () =>
    js(
      "(() => { const t = document.querySelector('[data-keeps-chrome=transport]'); return !!t && Number(getComputedStyle(t).opacity) === 1 && getComputedStyle(t).pointerEvents !== 'none'; })()",
    );
  await until(shown, "the transport is shown");
  await frames({ js });
}

// Read the page and the pixels as a pair. Resizing can move a pane while Chromium captures it.
async function capture(window, geometry) {
  const { js } = page(window);
  const measure = () => js(`JSON.stringify([innerWidth, innerHeight, ${geometry}])`);
  let before = await measure();
  for (let i = 0; i < 20; i++) {
    await frames({ js });
    const image = await window.webContents.capturePage();
    const after = await measure();
    if (after === before) {
      const [cssWidth, , bounds] = JSON.parse(after);
      const { width, height } = image.getSize();
      return { bitmap: image.toBitmap(), width, height, scale: width / cssWidth, bounds };
    }
    before = after;
  }
  throw new Error(`Layout kept changing during capture: ${geometry}`);
}

// Only whole bitmap pixels inside the CSS rectangle. Rounding outwards can sample the adjacent
// sidebar divider, and a zoomed picture can extend past the bitmap. Right and bottom are exclusive.
function pixelsInside({ width, height, scale }, { x, y, right, bottom }) {
  return {
    left: Math.max(0, Math.ceil(x * scale)),
    top: Math.max(0, Math.ceil(y * scale)),
    right: Math.min(width, Math.floor(right * scale)),
    bottom: Math.min(height, Math.floor(bottom * scale)),
  };
}

// Whether a captured pixel carries colour: the grey picture, white text and dark name tags do not.
function colourful({ bitmap, width }, x, y) {
  const at = (y * width + x) * 4;
  const b = bitmap[at];
  const g = bitmap[at + 1];
  const r = bitmap[at + 2];
  return Math.max(r, g, b) - Math.min(r, g, b) >= 80;
}

// The frame number the transport shows.
const SHOWN = `Number.parseInt(document.querySelector("input[aria-label=Frame]")?.value ?? "")`;

// Pauses and steps the viewer to this frame.
async function goToFrame(window, target) {
  const { js, wait } = page(window);
  // Autoplay starts when the first frame is presented. Reopening an entry may already be paused.
  await wait(`${SHOWN} >= 0`);
  await js("document.querySelector('[aria-label=Pause]')?.click()");
  await wait("document.querySelector('[aria-label=Play]:enabled')");
  for (;;) {
    const at = await js(SHOWN);
    if (at === target) return;
    await js(
      `document.querySelector('[aria-label="${at < target ? "Forward" : "Back"} 1 frame"]').click()`,
    );
    await wait(`${SHOWN} !== ${at}`);
  }
}

// The labels can arrive after their viewer. Read all lanes together so they belong to the same entry.
async function laneCellsLabelled(window, labels) {
  const { js } = page(window);
  let seen;
  await until(
    async () => {
      seen = await js(
        `[...document.querySelectorAll('main [data-lane]')].map(cell => cell.ariaLabel)`,
      );
      return isDeepStrictEqual(seen, labels);
    },
    () => `expected lanes ${JSON.stringify(labels)}, got ${JSON.stringify(seen)}`,
  );
}

// How many pixels of a lane cell carry colour.
function colourCount(shot, cell) {
  const { left, top, right, bottom } = pixelsInside(shot, cell);
  let count = 0;
  for (let y = top; y < bottom; y++)
    for (let x = left; x < right; x++) if (colourful(shot, x, y)) count++;
  return count;
}

// Check all lanes in one settled screenshot. Skip the name chips at the top of each picture.
async function waitForBoxes(window, count, frame) {
  const pictures = `({ frame: ${SHOWN}, cells: [...document.querySelectorAll('main [data-cursor-id^="frame:"]')]
    .map(element => element.getBoundingClientRect().toJSON()) })`;
  let seen;
  await until(
    async () => {
      const shot = await capture(window, pictures);
      const pixels = shot.bounds.cells.map((rect) =>
        colourCount(shot, { ...rect, y: rect.y + rect.height / 4 }),
      );
      seen = `frame ${shot.bounds.frame}, coloured pixels per lane [${pixels.join(", ")}]`;
      return shot.bounds.frame === frame && pixels.length === count && pixels.every((n) => n > 0);
    },
    () => `boxes in all ${count} lanes on frame ${frame}, saw ${seen}`,
    5000,
  );
}

// A real mouse pointer at a CSS pixel of the page (the window's coordinates are the page's times its zoom).
async function moveTo(window, x, y) {
  const zoom = window.webContents.getZoomFactor();
  window.webContents.sendInputEvent({
    type: "mouseMove",
    x: Math.round(x * zoom),
    y: Math.round(y * zoom),
  });
}

// A button in the sidebar, by its text.
const button = (label) =>
  `[...document.querySelectorAll('aside button')].find((b) => b.textContent === '${label}')`;
// The center and box of the element with this cursor id.
const center = (id) =>
  `(() => {
    const r = document.querySelector('[data-cursor-id="${id}"]')?.getBoundingClientRect();
    if (!r?.width || !r.height) return;
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  })()`;
// The name tag of a remote cursor.
const tag = (name) =>
  `[...document.querySelectorAll('[aria-hidden=true] span')].find((s) => s.textContent === '${name}')`;

// Collects what a window's page reports as a Content Security Policy violation: Chromium logs each one as a console error.
function watchCsp(window) {
  const violations = [];
  window.webContents.on("console-message", ({ message }) => {
    if (/Content Security Policy/i.test(message)) violations.push(message);
  });
  return violations;
}

// Reloads a window's page and waits until it has loaded again.
async function reload(window) {
  const loaded = new Promise((resolve) => window.webContents.once("did-finish-load", resolve));
  window.webContents.reload();
  await loaded;
}

// The expression can return undefined while its target is absent. Wait for two matching
// measurements a frame apart so a resize cannot leave the input at stale coordinates.
async function settled(window, expression) {
  const { js } = page(window);
  let last = JSON.stringify(await js(expression));
  for (let i = 0; i < 100; i++) {
    await frames({ js });
    const now = JSON.stringify(await js(expression));
    if (now !== undefined && now === last) return JSON.parse(now);
    last = now;
  }
  throw new Error(`Timed out: ${expression} did not settle`);
}

// A negative assertion needs proof the renderer processed the input, even if the UI stays unchanged.
async function afterInput(window, event, send) {
  const { js, wait } = page(window);
  await js(`window.smokeInputReceived = false;
    window.addEventListener(${JSON.stringify(event)}, () => { window.smokeInputReceived = true; },
      { once: true, capture: true })`);
  await send();
  await wait("window.smokeInputReceived");
  await js("delete window.smokeInputReceived");
  await frames({ js });
}

// A real left click at the center of the element with this cursor id.
async function click(window, id) {
  const at = await settled(window, center(id));
  const zoom = window.webContents.getZoomFactor();
  const x = Math.round(at.x * zoom);
  const y = Math.round(at.y * zoom);
  await afterInput(window, "pointerup", () => {
    for (const type of ["mouseMove", "mouseDown", "mouseUp"])
      window.webContents.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
  });
}

// Polls until `find` returns something.
async function until(find, what, timeout = 10000) {
  const end = performance.now() + timeout;
  do {
    const found = await find();
    if (found) return found;
    await pollInterval(20);
  } while (performance.now() < end);
  throw new Error(`Timed out: ${typeof what === "function" ? await what() : what}`);
}

// Switches Electron's theme to `theme` ("light" or "dark") and waits until the page has drawn it.
async function setTheme(window, theme) {
  const { nativeTheme } = require("electron");
  const driver = page(window);
  nativeTheme.themeSource = theme;
  await driver.wait(`matchMedia('(prefers-color-scheme: ${theme})').matches`);
  await frames(driver);
}

// Runs `run` and restores Electron's theme afterwards, even if `run` throws.
async function restoreTheme(run) {
  const { nativeTheme } = require("electron");
  const before = nativeTheme.themeSource;
  try {
    return await run();
  } finally {
    nativeTheme.themeSource = before;
  }
}

// Replaces Electron's `dialog[method]` for the duration of `run` and restores the original afterwards.
async function withDialog(method, handler, run) {
  const { dialog } = require("electron");
  const original = dialog[method].bind(dialog);
  dialog[method] = handler;
  try {
    return await run();
  } finally {
    dialog[method] = original;
  }
}

// Removes a scenario's temporary folder. On Windows a video stays open until the stream that reads it has ended,
// which follows the item's removal a moment later, so a locked file is tried again for up to 11 s before it fails.
const removeTemp = (folder) =>
  fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

// The part of the smoke test running, for a timeout to name, and when it began. `begin` ends it, logging how long it
// took and the time so far, and starts the next.
let running = "start";
let began = Date.now();
const started = began;
function begin(next) {
  const now = Date.now();
  console.log(`smoke: ${running} took ${now - began} ms (${now - started} ms in all)`);
  [running, began] = [next, now];
}

// Run inside the page so neither the driver nor an assertion sees the Owner credential.
const ownerFetch = `((path, init = {}) => fetch(path, {
  ...init, headers: { ...init.headers, Authorization: 'Bearer ' + JSON.parse(sessionStorage.getItem('ax-devil.credential')).password }
}))`;

module.exports = {
  toggleHiddenItems,
  showSources,
  ownerFetch,
  begin,
  removeTemp,
  current: () => running,
  SCENARIO_TIMEOUT_MS,
  START_TIMEOUT_MS,
  saveFailure,
  saveScreenshot,
  slowdown,
  SMOKE_ROOT,
  SCREENSHOTS,
  toWebp,
  button,
  capture,
  center,
  colourCount,
  colourful,
  click,
  afterInput,
  dialogSize,
  frames,
  goToFrame,
  isolatedState,
  laneCellsLabelled,
  moveTo,
  openAddVideo,
  page,
  pixelsInside,
  reload,
  restoreTheme,
  settled,
  setTheme,
  SHOWN,
  setView,
  showChrome,
  tag,
  until,
  waitForBoxes,
  watchCsp,
  withDialog,
};
