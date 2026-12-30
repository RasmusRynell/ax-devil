// The smoke test's Plugins scenario, with the demo plugin installed: its frontend ES module loads in-process,
// mounts its sidebar view with live plugin context, and unmounts cleanly on removal. Its command's dialog, opened
// from the Plugins menu over a video with a lane, fits the smallest window at 150% zoom in both themes.
const assert = require("node:assert/strict");
const path = require("node:path");
const fit = require("./fit.cjs");
const { inBackendWindow, VIDEO } = require("./smoke-twice.cjs");
const {
  frames,
  page,
  ownerFetch,
  restoreTheme,
  saveScreenshot,
  setTheme,
  setView,
  SHOWN,
  SMOKE_ROOT,
} = require("./smoke-kit.cjs");

const THEMES = ["light", "dark"];
const DEMO = path.join(SMOKE_ROOT, "fixtures/plugins/derived-demo");
// ONVIF XML needs no options and gives the video one lane, which the command's lane picker offers.
const OVERLAY = path.join(SMOKE_ROOT, "fixtures/decoders/onvif_xml/frames.xml");

/** POSTs `body` as JSON to `url` in the page, and whether the backend accepted it. */
const post = ({ js }, url, body) =>
  js(
    `${ownerFetch}(${JSON.stringify(url)}, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then((r) => r.ok)`,
  );

/** The demo plugin's in-process frontend: loads, mounts its sidebar panel, and tears down on removal. */
async function checkFrontend(window) {
  const { js, wait } = page(window);
  assert.ok(await post({ js }, "/api/plugins/install", { path: DEMO }), "The demo plugin installs");
  const listed = await js(
    `${ownerFetch}('/api/plugins').then((r) => r.json()).then(({ plugins }) => plugins.flatMap(({ status }) => status.frontend ? [status.frontend] : []))`,
  );
  assert.equal(listed.length, 1, "The demo plugin lists its frontend entry");
  assert.ok(listed[0].startsWith("/plugins/"), `Frontend URL is under /plugins/: ${listed[0]}`);

  const plugins =
    "[...document.querySelectorAll('[data-top]')].find((b) => b.textContent === 'Plugins')";
  const view =
    "[...document.querySelectorAll('[role=menuitemcheckbox]')].find((b) => b.textContent === 'Derived demo')";
  await js(`${plugins}.click()`);
  await wait(view);
  await js(`${view}.click()`);
  await wait("document.querySelector('[data-testid=\"derived-demo-state\"]')");
  const state = JSON.parse(
    await js("document.querySelector('[data-testid=\"derived-demo-state\"]').textContent"),
  );
  assert.equal(state.plugin, "derived-demo", "The mounted plugin receives its context");

  await restoreTheme(async () => {
    try {
      for (const zoom of [1, 1.5]) {
        await setView(window, zoom === 1 ? [1200, 800] : [960, 600], zoom);
        for (const theme of THEMES) {
          await setTheme(window, theme);
          await frames({ js });
          await saveScreenshot(window, `plugin-view-${theme}-${zoom}x.webp`);
          assert.ok(
            await js(`(() => {
              const bar = document.querySelector('aside nav');
              const panel = document.querySelector('[data-testid="derived-demo-state"]');
              return bar.scrollWidth <= bar.clientWidth && bar.scrollHeight <= bar.clientHeight &&
                panel.scrollWidth <= panel.clientWidth;
            })()`),
            `Sidebar tabs and plugin content fit at ${zoom * 100}% zoom`,
          );
          await js(`${plugins}.click()`);
          const manage = `[...document.querySelectorAll('[role=menuitem]')].find((item) => item.textContent.startsWith('Manage plugins'))`;
          await wait(manage);
          await js(`${manage}.click()`);
          await wait("document.querySelector('dialog[open] input[aria-label=Folder]')");
          await frames({ js });
          assert.deepEqual(await js(`(${fit.dialog.toString()})()`), [], "Manage plugins fits");
          await saveScreenshot(window, `plugins-manage-${theme}-${zoom}x.webp`);
          await js("document.querySelector('dialog [aria-label=Dismiss]').click()");
          await wait("!document.querySelector('dialog[open]')");
        }
      }
    } finally {
      await setView(window, [1200, 800], 1);
    }
  });

  assert.ok(
    await post({ js }, "/api/plugins/remove", { target: "derived-demo" }),
    "The demo plugin removes",
  );
  await wait("!document.querySelector('[data-testid=\"derived-demo-state\"]')");
  await js(`${plugins}.click()`);
  await wait(`!${view}`);
  await js(`${plugins}.click()`);
}

/**
 * The demo plugin's command dialog: its Plugins menu entry over a video with one lane opens a lane picker and the folder option,
 * and the dialog fits the smallest window at 150% zoom, in both themes. Runs in a backend of its own, which has the video.
 */
async function checkRunDialog() {
  await inBackendWindow(
    ["--video", VIDEO, "--overlay", OVERLAY, "--handler-type", "ONVIF_XML"],
    async (window) => {
      const { js, wait } = page(window);
      assert.ok(
        await post({ js }, "/api/plugins/install", { path: DEMO }),
        "The demo plugin installs",
      );
      try {
        // At 640 wide the sidebar fills the window and no viewer is in front, so the dialog opens first and is then
        // measured at the smallest size.
        await setView(window, [1100, 720], 1);
        // The command runs on a viewer that is playing: the video the command line added is open at once.
        await wait(`${SHOWN} >= 0`);
        // Plugin commands are registered asynchronously after installation.
        await wait(
          "[...document.querySelectorAll('[data-top]')].some((b) => b.textContent === 'Plugins')",
        );
        await js(
          "[...document.querySelectorAll('[data-top]')].find((b) => b.textContent === 'Plugins').click()",
        );
        await wait(
          "[...document.querySelectorAll('[role=menuitem]')].some((m) => m.textContent.startsWith('Count samples'))",
        );
        await js(
          "[...document.querySelectorAll('[role=menuitem]')].find((m) => m.textContent.startsWith('Count samples')).click()",
        );
        await wait(
          "document.querySelector('dialog[open] [role=combobox]') && document.querySelector('dialog[open] input:not([role=combobox])')",
        );
        await setView(window, [960, 600], 1.5);
        for (const theme of THEMES) {
          await setTheme(window, theme);
          assert.deepEqual(
            await js(`(${fit.dialog.toString()})()`),
            [],
            `The plugin command dialog must fit the 960x600 window at 150% zoom, ${theme}`,
          );
        }
        await js(
          "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Cancel').click()",
        );
        await wait("!document.querySelector('dialog')");
      } finally {
        await post({ js }, "/api/plugins/remove", { target: "derived-demo" });
      }
    },
  );
}

module.exports.run = async ({ window }) => {
  const { js } = page(window);
  try {
    await checkFrontend(window);
  } finally {
    await post({ js }, "/api/plugins/remove", { target: "derived-demo" });
  }
  await checkRunDialog();
};
