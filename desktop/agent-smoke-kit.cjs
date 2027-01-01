const assert = require("node:assert/strict");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const events = require("node:events");
const { createInterface } = require("node:readline");
const { nativeImage } = require("electron");
const {
  page,
  setView,
  setTheme,
  saveScreenshot,
  frames,
  SHOWN,
  until,
} = require("./smoke-kit.cjs");
const { listWindows } = require("./agent-link.cjs");
const { clickVisible } = require("./settings-smoke-kit.cjs");
const { pressShortcut } = require("./shortcut-input.cjs");

// Saving consent starts publication in each renderer. A premature connect can attach to the
// first window while the second is still opening, so only repeat the side-effect-free probe.
function waitForWindows(count) {
  return until(
    async () => (await listWindows()).length === count,
    `${count} advertised agent windows`,
  );
}

// Send the same JSON-RPC requests a chat host sends. A notification never consumes a request's reply.
async function withChat(window, run) {
  const { js, wait } = page(window);
  await wait("window.axDevilWindow?.agent !== undefined");
  const { mcpServers } = JSON.parse(await js("window.axDevilWindow.agent.configuration()"));
  const { command, args, env } = mcpServers["ax-devil"];
  const child = spawn(command, args, {
    // Like a chat client, rely on the copied configuration for a non-default state directory.
    env: { ...process.env, XDG_STATE_HOME: undefined, ...env },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const done = events.once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let next = 0;
  const rpc = async (method, params, notify = false) => {
    const id = notify ? undefined : ++next;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
    if (notify) return;
    for (;;) {
      const row = await lines.next();
      assert.ok(!row.done, "The MCP process exited before answering");
      const reply = JSON.parse(row.value);
      if (reply.id === undefined) continue;
      assert.equal(reply.id, id);
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      return reply.result;
    }
  };
  async function call(name, args = {}, failure) {
    const result = await rpc("tools/call", { name, arguments: args });
    const item = result.content[0];
    if (failure) {
      assert.ok(result.isError, `Expected ${name} to fail`);
      assert.match(item.text, failure);
      if (item.text.startsWith("{")) return JSON.parse(item.text);
      return;
    }
    assert.ok(!result.isError, item.text);
    return item.type === "image"
      ? nativeImage.createFromBuffer(Buffer.from(item.data, "base64"))
      : JSON.parse(item.text);
  }
  try {
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "ax-devil smoke", version: "1" },
    });
    await rpc("notifications/initialized", {}, true);
    await run(call);
  } finally {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill(), 5000);
    try {
      assert.equal((await done)[0], 0);
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Simulate a terminal-only chat without a registered stdio client. */
async function once(args, input) {
  const command = promisify(execFile)(process.execPath, [require.resolve("./mcp.cjs"), ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    timeout: 30000,
  });
  if (input) command.child.stdin.end(input);
  return JSON.parse((await command).stdout);
}

// A paused tour must not advance itself or execute the rest of a cancelled batch.
async function checkReview(window, call) {
  const { js, wait } = page(window);
  const choices = 'document.querySelector("[data-agent-wait]:not([hidden])")';
  const next = 'document.querySelector("[data-agent-next]")';
  const question = { action: "wait", caption: "Ready to continue?" };
  const speed = await call("show_setting", { setting: "Agent speed", caption: "Pointer speed" });
  assert.match(speed.hint, /left to slow down/);
  const [dialog] = await Promise.all([
    call("perform", { steps: [question, { action: "say", caption: "Continuing" }] }),
    (async () => {
      await wait(choices);
      await clickVisible(window, next);
    })(),
  ]);
  assert.equal(dialog.completed[0].confirmed, true, "The question works inside a modal");
  pressShortcut(window, "Escape");
  await wait("!document.querySelector('dialog[open]')");
  await setView(window, [960, 600], 1.5);
  const [visit] = await Promise.all([
    call("review_frames", { frames: [3, 105, 9] }),
    (async () => {
      await wait(`${choices} && ${SHOWN} === 3`);
      await js(`${next}.click()`);
      for (const theme of ["light", "dark"]) {
        await setTheme(window, theme);
        await wait('!document.querySelector("[data-agent-hint]").getAnimations().length');
        await frames({ js });
        assert.ok(
          await js(`(() => {
          const hint = document.querySelector("[data-agent-hint]");
          const b = hint.getBoundingClientRect();
          return !!${choices} && b.left >= 0 && b.top >= document.querySelector('[aria-label="Stop agent"]').getBoundingClientRect().bottom && b.right <= innerWidth &&
            b.bottom <= innerHeight && hint.scrollWidth <= hint.clientWidth;
        })()`),
          "A synthetic click cannot dismiss the question",
        );
        await saveScreenshot(window, `agent-review-${theme}.webp`);
      }
      // The next stop can have a longer frame number. Keep the button under the user's pointer.
      const nextX = () => js(`${next}.getBoundingClientRect().left`);
      const before = await nextX();
      pressShortcut(window, "Enter", { character: true });
      await wait(`${choices} && ${SHOWN} === 105`);
      assert.equal(await nextX(), before, "Next moved between review stops");
      await clickVisible(window, 'document.querySelector("[data-agent-cancel]")');
    })(),
  ]);
  assert.ok(visit.stopped);
  assert.equal(await js(SHOWN), 105);
  await setView(window, [1200, 780], 1);
  // Frame 11 stays visible for the 2050 ms sticky interval, through frame 72 at 30 fps.
  await call("review_frames", { frames: [3, 3], mode: "bookmark" });
  const diff = await call("compare", { mode: "bookmark" });
  assert.deepEqual(diff.ranges, [{ first: 0, last: 72 }]);
  assert.deepEqual(diff.existing, [3]);
  assert.equal(diff.added.length, 72);
  const rows = "document.querySelectorAll('button[data-cursor-id^=\"bookmark:\"]')";
  await wait(`${rows}.length === 73`);
  assert.deepEqual((await call("compare", { mode: "bookmark" })).added, []);
  assert.equal(await js(`${rows}.length`), 73);
  const [last] = await Promise.all([
    call("compare", { mode: "review" }),
    (async () => {
      await wait(`${choices} && ${next}.textContent === "Done"`);
      await frames({ js });
      await saveScreenshot(window, "agent-difference.webp");
      await clickVisible(window, next);
    })(),
  ]);
  assert.equal(last.shown.length, 1);
  assert.ok(!last.stopped);
}

// Zoom around the right edge until the second picture's center is behind its neighbor.
async function checkCroppedPicture(window, call, step) {
  const { js, wait } = page(window);
  const pictures = async () => (await call("observe", { view: "objects" })).controls;
  const [, right] = await pictures();
  const { x, y, width, height } = right.bounds;
  const clientX = x + width * 0.85;
  const clientY = y + height / 2;
  const at = `document.elementFromPoint(${clientX}, ${clientY})`;
  const box = `${at}.getBoundingClientRect()`;
  await js(`(() => {
    const picture = ${at};
    for (let i = 0; i < 9; i++) picture.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, deltaY: -100, clientX: ${clientX}, clientY: ${clientY}
    }));
  })()`);
  await wait(`${box}.width > ${width * 3}`);
  const zoomed = (await pictures()).find((p) => p.lane === right.lane);
  assert.ok(zoomed, "A partially visible picture must stay in the observation");
  assert.ok(zoomed.bounds.x + zoomed.bounds.width / 2 < x);
  const region = { x: 0.8, y: 0.45, width: 0.1, height: 0.1 };
  await step("highlight", { lane: right.lane, frame: right.frame, region });
  await wait(
    `document.querySelector('[data-agent-ring]:not([hidden])')?.getBoundingClientRect().left > ${x}`,
  );
  await step(
    "activate",
    { ref: zoomed.ref, region: { ...region, x: 0.45 } },
    /changed|unavailable/,
  );
  await js(`${at}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await wait(`Math.abs(${box}.width - ${width}) < 2`);
}

function checkPictures(image, width, lanes, shared) {
  const scale = image.getSize().width / width;
  for (const { bounds, lane } of lanes) {
    const box = Object.fromEntries(
      Object.entries(bounds).map(([k, v]) => [k, Math.round(v * scale)]),
    );
    const pixels = image.crop(box).toBitmap();
    let black = 0;
    let colored = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const [b, g, r] = [pixels[i], pixels[i + 1], pixels[i + 2]];
      if (!(r || g || b)) black++;
      if (Math.max(r, g, b) - Math.min(r, g, b) > 90) colored++;
    }
    // Only the ADF lane has a detection on frame 3. The CVAT sample ends at frame 1.
    if (lane === "events_v1") assert.ok(colored > 100, "Overlay missing from the capture");
    const ratio = black / (pixels.length / 4);
    assert.ok(shared ? ratio < 0.1 : ratio > 0.9, `Unexpected black fraction: ${ratio}`);
  }
}

async function checkPermissions(call) {
  for (const setting of ["AI agent access", "Include video in AI screenshots"]) {
    const shown = await call("show_setting", { setting });
    assert.equal(shown.completed.at(-1).pointing, setting);
    await call(
      "perform",
      { steps: [{ action: "activate", target: setting }] },
      /only be highlighted/,
    );
  }
}

module.exports = {
  waitForWindows,
  withChat,
  once,
  checkReview,
  checkPictures,
  checkCroppedPicture,
  checkPermissions,
};
