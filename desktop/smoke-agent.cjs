// Real stdio, device consent, and a plugin that loads while a chat is connected.
const assert = require("node:assert/strict");
const {
  withChat,
  once,
  checkReview,
  checkPictures,
  checkCroppedPicture,
  checkPermissions,
} = require("./agent-smoke-kit.cjs");
const path = require("node:path");
const { openSettings, settingsPage, clickVisible } = require("./settings-smoke-kit.cjs");
const { pressShortcut } = require("./shortcut-input.cjs");
const { inBackendWindow, VIDEO } = require("./smoke-twice.cjs");
const {
  click,
  frames,
  goToFrame,
  isolatedState,
  moveTo,
  ownerFetch,
  page,
  reload,
  restoreTheme,
  saveScreenshot,
  setTheme,
  setView,
  SHOWN,
  SMOKE_ROOT,
  until,
} = require("./smoke-kit.cjs");

const stopButton = `document.querySelector('[aria-label="Stop agent"]')`;
const hide = `document.querySelector('[aria-label="Hide video from the agent"]')`;
const hidden = `document.querySelector('[aria-label="Video hidden from the agent"]')`;
const idle = `!${stopButton} && !${hide} && !${hidden}`;
const pointer = `document.querySelector('[data-agent-ring]:not([hidden])')`;

async function chooseWindow(window, call) {
  window.focus();
  await until(() => window.isFocused(), "window focused");
  const { windows } = await call("connect");
  assert.ok(await page(window).js(idle), "Listing windows does not attach an agent");
  assert.equal(windows.length, 2);
  const local = windows.find((entry) => entry.focused);
  assert.ok(local && !local.busy);
  const view = await call("connect", { window: local.id });
  assert.equal(view.window, local.id);
  assert.ok(view.controls.some((c) => c.role === "picture"));
  await page(window).wait(stopButton);
  return local.id;
}

const access = `window.axDevilWindow.deviceValues().values["ui.agent_access"]`;
async function enable(window) {
  const { wait } = page(window);
  await wait(`${access}===false`);
  await openSettings(window);
  await settingsPage(window, "AI agent");
  const choice = `document.querySelector('dialog [data-agent-setting="ui.agent_access"] label')`;
  await wait(`${choice}?.querySelector("input")?.checked === false`);
  await clickVisible(window, choice);
  await clickVisible(window, `document.querySelector('dialog[open] button[type=submit]')`);
  await wait(`!document.querySelector('dialog[open]') && ${access}===true`);
}

async function checkCapture(window, call) {
  const { js, wait } = page(window);
  const label = "Include video in AI screenshots";
  const capture = async (shared) => {
    await frames({ js });
    const view = await call("observe", { view: "objects" });
    assert.equal(view.videoShared, shared);
    await wait(`${stopButton} && ${shared ? hide : hidden}`);
    assert.equal(view.controls.length, 2);
    const image = await call("capture_window");
    checkPictures(image, view.viewport.width, view.controls, shared);
  };
  await capture(true);
  await clickVisible(window, hide);
  await wait(hidden);
  await capture(false);
  const option = `[...document.querySelectorAll("dialog label")].find(l=>l.textContent.includes("${label}"))`;
  for (const share of [true, false]) {
    const show = () => call("show_setting", { setting: "Agent speed" });
    const { completed } = await show();
    assert.deepEqual(
      completed.map((item) => item.invoked ?? item.pointing),
      ["Settings", "AI agent", "Agent speed"],
    );
    await wait(pointer);
    const speed = `document.querySelector('input[aria-label="Agent speed"]')`;
    assert.equal(await js(`${speed}.ariaValueText`), share ? "1×" : "8×");
    if (share) {
      assert.equal((await show()).completed.length, 1, "Already looking at this page");
      const slider = (await call("observe", { view: "window" })).controls.find(
        (control) => control.name === "Agent speed",
      );
      assert.ok(slider.pointOnly && !slider.settable && slider.value === "1×");
      for (const action of [{ action: "set_value", value: "10" }, { action: "activate" }])
        await call(
          "perform",
          { steps: [{ ...action, target: slider.name }] },
          /only be highlighted/,
        );
      await js(`${speed}.focus()`);
      pressShortcut(window, "Right");
      await wait(`${speed}.ariaValueText === "1.15×"`);
      // Exercise the remaining multi-step paths at maximum speed, including panel reflow.
      pressShortcut(window, "End");
      await wait(`${speed}.ariaValueText === "8×"`);
    }
    await wait(`${option}?.querySelector("input")?.checked === ${!share}`);
    if (share) await checkPermissions(call);
    await clickVisible(window, option);
    await clickVisible(window, `document.querySelector('dialog[open] button[type=submit]')`);
    await wait(`!document.querySelector("dialog[open]") && ${share ? hide : hidden}`);
    await capture(share);
  }
}

async function exercise(window, other, call) {
  await setView(window, [1200, 780], 1);
  const { js, wait } = page(window);
  const otherPage = page(other);
  const plugin = (action, body) =>
    js(`${ownerFetch}('/api/plugins/${action}',{
    method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify(body))}
  }).then(r=>r.ok)`);
  const find = async (name) => {
    await frames({ js });
    const { controls } = await call("observe");
    const control = controls.find((c) => c.name === name);
    assert.ok(control, `Missing ${name} in ${controls.map((c) => c.name).join(", ")}`);
    return control;
  };
  const steps = (actions, failure) => call("perform", { steps: actions, observe: true }, failure);
  const step = (action, args, failure) =>
    call("perform", { steps: [{ action, ...args }] }, failure);
  const act = async (target) => step("activate", { target });
  const firstId = await chooseWindow(window, call);
  await withChat(other, (second) => second("connect", { window: firstId }, /already in use/));
  await call(
    "perform",
    { steps: [{ action: "activate", target: "Media tools", ref: 1 }] },
    /ref or target/,
  );
  await goToFrame(window, 3);
  await checkCapture(window, call);
  await checkCroppedPicture(window, call, step);
  await call("start", { target: "Missing panel" });
  await step("activate", { target: "Forward 1 frame" }, /First click failed/);
  assert.equal(await js(SHOWN), 3);
  assert.equal((await call("start", { target: "Media tools" })).pending, "Media tools");
  const opened = await call("observe", { view: "overview" });
  assert.equal(opened.first.invoked, "Media tools");
  assert.equal(opened.panes.find((pane) => pane.active).sourceCodec, "h264");
  assert.ok(opened.controls.every((control) => !control.detections));
  await wait(
    `[...document.querySelectorAll('aside [role=option]')].some(row=>row.textContent.includes('car-4'))`,
  );
  const picture = await find("Video picture");
  assert.equal(picture.frame, 3);
  const region = { x: 0.11, y: 0.25, width: 0.25, height: 0.5 };
  const detection = { lane: picture.lane, frame: picture.frame, region };
  await step("highlight", { lane: picture.lane, region }, /ref or target/);
  await step("highlight", { ...detection, caption: "Inspect this detection" });
  await wait(pointer);
  await click(window, "transport:step-forward");
  await wait(`${SHOWN} === 4 && !${pointer}`);
  await step("activate", { ref: picture.ref, region }, /Target changed/);
  await step("activate", detection, /not visible/);
  // With reduced motion a panel resize can race the click.
  const emulation = window.webContents.debugger;
  const attached = emulation.isAttached();
  if (!attached) emulation.attach("1.3");
  try {
    await emulation.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await steps([
      { action: "set_value", target: "Frame", role: "text", value: "3" },
      { action: "activate", target: "Sidebar", role: "button" },
      { action: "activate", target: "Video picture", lane: picture.lane, frame: 3, region },
    ]);
    await wait(
      `document.querySelector('section[aria-label="Object page"]')?.textContent.includes('car-4')`,
    );
  } finally {
    await emulation.sendCommand("Emulation.setEmulatedMedia", { features: [] });
    if (!attached) emulation.detach();
  }
  const advanced = await steps([
    { action: "activate", target: "Media tools" },
    { action: "set_value", target: "Frame", role: "text", value: "12" },
    { action: "activate", target: "Forward 1 frame" },
  ]);
  assert.equal(advanced.controls.find((c) => c.name === "Video picture").frame, 13);
  assert.equal(await js(SHOWN), 13);
  await step("set_value", { target: "Frame", role: "text", value: "999999" }, /Choose a frame/);
  const next = await find("Forward 1 frame");
  await js("window.focusBeforePointing = document.activeElement; true");
  await step("highlight", { ref: next.ref, caption: "Step one frame" });
  assert.equal(next.shortcut, ".");
  assert.equal(
    await js(`document.querySelector('[data-agent-hint]').innerText.trim()`),
    "Step one frame (.)",
  );
  await wait(pointer);
  assert.equal(await js("document.activeElement === window.focusBeforePointing"), true);
  assert.ok(!(await otherPage.js(pointer)));
  await click(window, "transport:step-forward");
  await wait(`${SHOWN} === 14`);
  await step("clear");
  await wait(`!${pointer}`);
  const demo = path.join(SMOKE_ROOT, "fixtures/plugins/derived-demo");
  assert.ok(await plugin("install", { path: demo }));
  let installed = true;
  try {
    const menu = { action: "activate", target: "Plugins", role: "menuitem" };
    const sidebar = {
      action: "activate",
      target: "Derived demo",
      plugin: "derived-demo.derived-view",
    };
    const panel = `document.querySelector('[data-testid="derived-demo-state"]')`;
    await steps([
      menu,
      sidebar,
      { action: "set_value", target: "Frame", role: "text", value: "24" },
    ]);
    await wait(`${panel} && ${SHOWN} === 24`);
    assert.equal(await js(`document.querySelector('[data-agent-text]').textContent`), "Frame 24");
    const expanded = await steps([{ action: "activate", target: "Sidebar" }]);
    assert.deepEqual(
      expanded.controls.find((c) => c.role === "picture").bounds,
      (await find("Video picture")).bounds,
      "The returned picture bounds must match the next capture after the sidebar closes",
    );

    // Reopen the same item on the right. A scoped command follows the pane we clicked,
    // even when both viewers show exactly the same lanes and have identical buttons.
    await steps([
      { action: "activate", target: "Sidebar" },
      { action: "activate", target: "Sources" },
      { action: "activate", target: "List" },
    ]);
    const row = `[...document.querySelectorAll('[role=treeitem]')].find(r=>r.textContent.startsWith(${JSON.stringify(path.basename(VIDEO))}))`;
    await wait(row);
    await js(`${row}.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,ctrlKey:true}))`);
    const viewers = `[...document.querySelectorAll('[data-cursor-pane]')]`;
    await wait(
      `${viewers}.length === 2 && ${viewers}.every(p=>p.querySelector('[data-cursor-id^="frame:"]'))`,
    );
    const split = await call("observe");
    const [left, right] = split.panes.sort((a, b) => a.bounds.x - b.bounds.x);
    assert.ok(right.active && !left.active);
    const interrupted = await steps(
      [
        { action: "say", caption: "Choose the left viewer." },
        { action: "activate", target: "Forward 1 frame" },
        { action: "activate", target: "Plugins", role: "menuitem" },
      ],
      /Ambiguous/,
    );
    assert.equal(interrupted.failedStep, 2);
    assert.equal(interrupted.completed.length, 1);
    assert.ok(!interrupted.controls.some((c) => c.name === "Count samples"));
    const first = interrupted.controls.find((c) => c.role === "picture" && c.pane === left.id);
    await steps([
      { action: "activate", ref: first.ref, region },
      { action: "activate", target: "Back 1 frame", pane: left.id },
    ]);
    await wait(`${SHOWN} === 23`);
    const stepped = await call("observe", { view: "media" });
    assert.equal(stepped.panes.find((p) => p.active).id, left.id);
    const close = stepped.controls.find((c) => c.name === "Close this pane" && c.pane === right.id);
    await step("activate", { ref: close.ref });
    await wait(`${viewers}.length === 1`);
    await steps([
      { action: "activate", target: "Plugins", role: "menuitem" },
      { action: "activate", target: "Count samples" },
    ]);
    await wait("document.querySelector('dialog[open] [role=combobox]')");
    // The title bar is behind the dialog, so the user must be able to stop from the keyboard.
    pressShortcut(window, "Shift+Escape");
    await wait(`${idle} && ${access}===false`);
    await call("observe", {}, /disconnected/);
    await call("connect", {}, /No available window/);
    await otherPage.wait(`${access}===false`);
    await wait("document.querySelector('dialog[open] [role=combobox]')");
    pressShortcut(window, "Escape");
    await wait("!document.querySelector('dialog[open]')");
    await enable(window);
    await chooseWindow(window, call);
    await wait(hidden);
    // The human cursor still rests on the first lane. A context menu on the other one must
    // use that lane even though both pictures are drawn into a single canvas.
    const pictures = (await call("observe")).controls.filter((c) => c.role === "picture");
    assert.deepEqual(
      pictures.map((p) => p.lane),
      ["events_v1", "sample"],
    );
    const { x, y, width, height } = pictures[0].bounds;
    await moveTo(window, x + width / 2, y + height / 2);
    await frames({ js });
    await step("activate", { ref: pictures[1].ref, region, button: "right" });
    await act("Count samples");
    await wait("document.querySelector('dialog[open] [role=combobox]')?.value === 'sample'");
    const cancel = await find("Cancel");
    await step("highlight", { ref: cancel.ref, caption: "Close the plugin dialog" });
    await wait(pointer);
    await setView(window, [960, 600], 1.5);
    for (const theme of ["dark", "light"]) {
      await setTheme(window, theme);
      await frames({ js });
      const aligned = await js(`(() => {
        const button=[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='Cancel');
        const b=button.getBoundingClientRect();
        const r=document.querySelector('[data-agent-ring]').getBoundingClientRect();
        const h=document.querySelector('[data-agent-hint]').getBoundingClientRect();
        const arrow=document.querySelector('[data-agent-cursor] svg').getBoundingClientRect();
        return Math.abs(b.left-r.left)<1 && Math.abs(b.top-r.top)<1 && h.left>=0 && h.right<=innerWidth &&
          (arrow.bottom<=h.top || arrow.top>=h.bottom || arrow.left>=h.right || arrow.right<=h.left) &&
          h.top>=0 && h.bottom<=innerHeight && button.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)) &&
          [...document.querySelectorAll('dialog[open] button, dialog[open] input')].every(el => {
            const box = el.getBoundingClientRect();
            return box.bottom<=h.top || box.top>=h.bottom || box.right<=h.left || box.left>=h.right;
          });
      })()`);
      await saveScreenshot(window, `agent-plugin-${theme}.webp`);
      assert.ok(aligned, "The pointer tracks the plugin dialog and leaves the button clickable");
    }
    assert.ok(!(await call("capture_window")).isEmpty());
    // The existing Count samples fixture expects a frame-indexed lane.
    await step("set_value", { ref: (await find("Save to")).ref, value: isolatedState() });
    await act("Run");
    await wait("!document.querySelector('dialog[open]')");
    await setView(window, [1200, 780], 1);
    await steps([menu, sidebar]);
    await wait(panel);
    await js(`window.oldPanel=${panel};true`);
    assert.ok(await plugin("update", { target: "derived-demo" }));
    await wait(`!window.oldPanel.isConnected && ${panel}`);
    await steps([menu]);
    const removed = await find("Derived demo");
    await step("highlight", { ref: removed.ref });
    await wait(pointer);
    assert.ok(await plugin("remove", { target: "derived-demo" }));
    installed = false;
    await wait(`!${panel} && !${pointer}`);
    await step("activate", { ref: removed.ref }, /Target changed/);
    await click(window, "menu:Plugins");
    await wait("!document.querySelector('[role=menu]')");
    assert.equal(await js(SHOWN), 23);
  } finally {
    if (installed) await plugin("remove", { target: "derived-demo" });
  }
  // Stop after arrival. Reduced motion shows the caption without a flight.
  const [resting] = await Promise.all([
    js(`(async () => {
      const paint = () => new Promise(requestAnimationFrame);
      const caption = document.querySelector('[data-agent-text]');
      while (!caption.textContent.startsWith("Forward 1 frame")) await paint();
      await document.querySelector('[data-agent-cursor]').getAnimations()[0]?.finished;
      await paint();
      const quiet = !document.querySelector('[data-agent-pulse]').getAnimations().length;
      ${stopButton}.click();
      return quiet;
    })()`),
    steps(
      [
        { action: "activate", target: "Forward 1 frame" },
        { action: "activate", target: "File", role: "menuitem" },
      ],
      /disconnected/,
    ),
  ]);
  assert.ok(resting, "The pointer should arrive before the click begins");
  await wait(`${idle} && ${access}===false`);
  await call("capture_window", {}, /disconnected/);
  await call("connect", {}, /No available window/);
  assert.equal(await js(SHOWN), 23);
  assert.equal(await js("!!document.querySelector('[role=menu]')"), false);
  await enable(window);
  const before = await chooseWindow(window, call);
  await checkReview(window, call);
  await reload(window);
  await call("observe", {}, /disconnected/);
  await call("connect", { window: before }, /No available window/);
  await wait(idle);
}

module.exports.run = async ({ window }) => {
  const { js, wait } = page(window);
  await withChat(window, async (call) => {
    assert.ok(await js(idle), "An initialized MCP server has no controls until it attaches");
    const view = await call("observe");
    assert.ok(view.connected && view.controls.length);
    await wait(`${stopButton} && ${hide}`);
    const setting = await call("show_setting", { setting: "Agent speed" });
    const shortcut = process.platform === "darwin" ? "⌘," : "Ctrl+,";
    assert.equal(setting.path, `Settings (${shortcut}) → AI agent → Agent speed`);
    await call("disconnect");
    await wait(`${idle} && !${pointer}`);
    await call("connect");
    await wait(`${stopButton} && ${hide}`);
    await call("show_setting", { setting: "Agent speed" });
  });
  // Some hosts end stdio with the reply. Keep the final cue but release all access.
  await wait(`${idle} && ${access}===true && ${pointer}`);
  const shown = await once(["show_setting", "Agent speed"]);
  assert.equal(shown.completed.at(-1).pointing, "Agent speed");
  await wait(`${idle} && ${pointer}`);
  const piped = await once(
    ["perform", "-"],
    '\uFEFF{"steps":[{"action":"highlight","target":"Agent speed"}]}\r\n',
  );
  assert.equal(piped.completed[0].pointing, "Agent speed");
  await wait(`${idle} && ${pointer}`);
  pressShortcut(window, "Escape");
  await wait(`!${pointer} && !document.querySelector("dialog[open]")`);
  await restoreTheme(() =>
    inBackendWindow(
      [
        "--video",
        VIDEO,
        "--overlay",
        path.join(SMOKE_ROOT, "fixtures/decoders/adf/events_v1.jsonl"),
        "--handler-type",
        "builtin.ADF_V1_FRAME",
        "--overlay",
        path.join(SMOKE_ROOT, "fixtures/decoders/cvat/sample.xml"),
        "--handler-type",
        "builtin.CVAT",
      ],
      (local) => withChat(local, (call) => exercise(local, window, call)),
    ),
  );
};
