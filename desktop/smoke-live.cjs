// The smoke test's Live scenario: the Live sidebar view and the Add Live Stream dialog in each of its four overlay
// modes fit the smallest window at normal zoom and at 200%, in both themes. Nothing is connected: the dialog stays
// local, with camera answers supplied by the fixture.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fit = require("./fit.cjs");
const { chooseDropdown, fillInput } = require("./smoke-input.cjs");
const { pressShortcut } = require("./shortcut-input.cjs");
const {
  SCREENSHOTS,
  dialogSize,
  frames,
  page,
  restoreTheme,
  saveScreenshot,
  setTheme,
  setView,
} = require("./smoke-kit.cjs");

// Each overlay mode, with its dropdown label and a label only its page of the dialog has (none for the modes whose page is a note).
const MODES = [
  ["none", "None", null],
  ["rtsp", "RTSP Embedded", null],
  ["mqtt", "MQTT", "MQTT host"],
  ["datahub", "DataHub WebSocket", "Topic channel"],
];

module.exports.run = async ({ window }) =>
  restoreTheme(async () => {
    const { js, wait } = page(window);
    const labelled = (text) =>
      `[...document.querySelectorAll('dialog[open] label')].some((l) => l.textContent === '${text}')`;
    const choose = (label, optionLabel) =>
      chooseDropdown(
        window,
        `document.getElementById([...document.querySelectorAll('dialog[open] label')].find((l) => l.textContent === '${label}')?.htmlFor)`,
        optionLabel,
      );
    const picked = (label) =>
      `document.getElementById([...document.querySelectorAll('dialog[open] label')].find((l) => l.textContent === '${label}').htmlFor).value`;
    const shoot = async (name) => saveScreenshot(window, name);

    await fs.mkdir(SCREENSHOTS, { recursive: true });
    await setView(window, [1100, 720], 1);
    await js("document.querySelector('nav [aria-label=Live][aria-pressed=false]')?.click()");
    await wait("document.querySelector('nav [aria-label=Live][aria-pressed=true]')");
    await wait("document.querySelector('aside input[placeholder=Search]')");

    // Six logins added in the scan settings stay (with the saved one), and the list scrolls up and down, never sideways.
    const addLogin =
      "[...document.querySelectorAll('aside button')].find((b) => b.textContent === 'Add login')";
    await wait(`!!${addLogin}`);
    for (let added = 0; added < 6; added++) {
      await js(`${addLogin}.click()`);
      await frames({ js });
    }
    const rowsShown = () =>
      js(`(() => {
      const box = document.querySelector('aside input[aria-label=Username]').closest('.overflow-y-auto');
      const rows = [...box.children];
      return {
        total: rows.length,
        scrolls: box.scrollHeight > box.clientHeight,
        sideways: box.scrollWidth > box.clientWidth,
      };
    })()`);
    await frames({ js });
    assert.deepEqual(await rowsShown(), { total: 7, scrolls: true, sideways: false });
    // Back to the saved login, so the fit checks below see the footer as a person finds it.
    for (let removed = 0; removed < 6; removed++) {
      await js(
        "[...document.querySelectorAll('aside button[aria-label=\"Remove login\"]')].at(-1).click()",
      );
      await frames({ js });
    }
    assert.equal((await rowsShown()).total, 1);

    for (const [shown, zoom] of [
      ["light", 1],
      ["dark", 1],
      ["light", 2],
      ["dark", 2],
    ]) {
      const suffix = zoom === 1 ? "" : `-${zoom * 100}`;
      const where = `at ${zoom * 100}% zoom in the ${shown} theme`;
      await setView(window, [960, 600], zoom);
      await setTheme(window, shown);
      assert.deepEqual(
        await js(`(${fit.page.toString()})()`),
        [],
        `The Live view must fit the 960x600 window ${where}`,
      );
      assert.equal(
        await js(`(() => {
        const input = document.querySelector('aside input[placeholder=Search]');
        const context = document.createElement('canvas').getContext('2d');
        context.font = getComputedStyle(input).font;
        return input.clientWidth >= context.measureText('Search').width;
      })()`),
        true,
        `The Live view's Search placeholder must show whole ${where}`,
      );
      await shoot(`live-view-${shown}${suffix}.webp`);

      // Discovery starts as soon as the dialog opens, before the first edit.
      await js(`(() => {
      window.realFetch = window.fetch;
      window.fetch = (url, init) => {
        if (url === "/api/live/optics/adjust") {
          window.lensRequests.push(JSON.parse(init.body));
          return Promise.resolve(new Response(null, {status:204}));
        }
        if (url === "/api/live/events") return Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            window.property = event => controller.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\\n"));
            window.property({kind:"listening"});
            for (const condition of ["Block","Blur","Redirect","Under-Exposure","Unsuitability"])
              window.property({kind:"health", condition, active:condition === "Blur"});
            window.property({kind:"sound", input:"AudioDevice0Input0", detected:false, level:64.535});
            init.signal.addEventListener("abort", () => {controller.close(); delete window.property;});
          }
        })));
        if (url === "/api/live/optics") return Promise.resolve(Response.json({lenses: [{
          id: "2", capabilities: ["zoom", "focus"], magnification: 1.5, max_magnification: 2.4,
          focus_position: 0.63, zoom_moving: false, focus_moving: false
        }]}));
        if (url === "/api/live/resolutions") return Promise.resolve(Response.json({listed:true, common:[], heads:[]}));
        if (url === "/api/live/sources") return Promise.resolve(Response.json({choices:[], recommendations:[]}));
        return window.realFetch(url, init);
      };
    })()`);
      await js(
        "[...document.querySelectorAll('[data-top]')].find((b) => b.textContent === 'File').click()",
      );
      await wait("document.querySelector('[role=menu]')");
      await js(
        "[...document.querySelectorAll('[role=menuitem]')].find((b) => b.textContent.startsWith('Add Live Stream')).click()",
      );
      await wait("document.querySelector('dialog[open] h2')?.textContent === 'Add Live Stream'");
      await wait(`${picked("Overlay mode")} === 'DataHub WebSocket'`);
      let size;
      for (const [mode, optionLabel, field] of MODES) {
        await choose("Overlay mode", optionLabel);
        await wait(`${picked("Overlay mode")} === ${JSON.stringify(optionLabel)}`);
        if (field) await wait(labelled(field));
        await frames({ js });
        // The dialog is as big as its biggest mode's page, so choosing a mode does not resize it.
        size ??= await dialogSize({ js });
        assert.equal(
          await dialogSize({ js }),
          size,
          `The Add Live Stream dialog must keep its size in the ${mode} mode ${where}`,
        );
        assert.deepEqual(
          await js(`(${fit.dialog.toString()})()`),
          [],
          `The Add Live Stream dialog in the ${mode} mode must fit the 960x600 window ${where}`,
        );
        await shoot(`live-add-${mode}-${shown}${suffix}.webp`);
      }
      await fillInput(
        window,
        `[...document.querySelectorAll('dialog label')].find(l => l.textContent === 'Host').control`,
        "127.0.0.1",
      );
      const button = (name) =>
        `[...document.querySelectorAll('dialog button')].find(b => b.textContent === '${name}')`;
      const fits = async (what) => {
        await frames({ js });
        assert.deepEqual(await js(`(${fit.dialog.toString()})()`), [], `${what} must fit ${where}`);
      };
      await wait(`${button("Inspect")}?.disabled === false`);
      await js(`${button("Inspect")}.click()`);
      await wait(`document.querySelector('dialog')?.textContent.includes('1.5× of 2.4×')`);
      await fits("Camera optics");
      await shoot(`camera-optics-${shown}${suffix}.webp`);
      await js(`window.lensRequests = []; ${button("Adjust")}.click()`);
      await wait(`!!${button("Autofocus")}`);
      await fits("Lens controls");
      await shoot(`camera-controls-${shown}${suffix}.webp`);
      await js(`${button("Autofocus")}.focus()`);
      pressShortcut(window, "Enter", { character: true });
      await wait("window.lensRequests.length === 1");
      assert.deepEqual(await js("window.lensRequests.map(({id,action}) => [id,action])"), [
        ["2", { kind: "autofocus" }],
      ]);
      await js("delete window.lensRequests");
      await js(
        `[...document.querySelectorAll('dialog [role=tab]')].find(t => t.textContent === 'Events').click()`,
      );
      await wait(`document.querySelector('dialog')?.textContent.includes('Peak 64.5 dBA')`);
      await fits("Camera events");
      await shoot(`camera-events-${shown}${suffix}.webp`);
      await js(`window.property({kind:"interrupted", reason:"Lost"})`);
      await wait(`document.querySelector('dialog')?.textContent.includes("Interrupted")`);
      assert.equal(
        await js(`document.querySelector('dialog').textContent.includes("Blur")`),
        false,
      );
      await js(`${button("Close")}.click()`);
      await wait(`!!${button("Inspect")}`);
      await js(
        "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Cancel').click()",
      );
      await wait("!document.querySelector('dialog')");
      await js("window.fetch = window.realFetch; delete window.realFetch");
    }

    await setView(window, [1100, 720], 1);
    await js("document.querySelector('nav [aria-label=Workspace][aria-pressed=false]')?.click()");
    await wait("document.querySelector('nav [aria-label=Workspace][aria-pressed=true]')");
  });
