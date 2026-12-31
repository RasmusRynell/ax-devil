// A recovered preference edited back to its displayed default must actually be repaired on disk and after restart.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { chooseDropdown } = require("./smoke-input.cjs");
const {
  SHOWN,
  page,
  ownerFetch,
  restoreTheme,
  saveScreenshot,
  setTheme,
  setView,
} = require("./smoke-kit.cjs");
const { VIDEO, inBackendWindow } = require("./smoke-twice.cjs");

module.exports.run = async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "ax-preferences-"));
  const file = path.join(folder, "settings.json");
  const neighbor = { enabled: false, timeout_ms: "damaged", opacity: 0.4 };
  const raw = {
    version: 1,
    shortcuts: { exit: "Ctrl+" },
    settings: {
      "ui.quick_setup_done": true,
      "scan.on_startup": false,
      "playback.video_cache": "invalid",
      "overlays.default_sticky": neighbor,
    },
  };
  const read = async () => JSON.parse(await fs.readFile(file, "utf8"));
  try {
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, settings: { "scan.on_startup": false } }),
    );
    await inBackendWindow(
      ["--config", file, "--video", VIDEO],
      async (window) => {
        const { js, wait } = page(window);
        await wait(
          "document.querySelector('dialog[open] h2')?.textContent.startsWith('Initial Setup')",
        );
        await wait(`${SHOWN} >= 0`);
        await restoreTheme(async () => {
          for (const zoom of [1, 2]) {
            await setView(window, [1100, 720], zoom);
            for (const theme of ["light", "dark"]) {
              await setTheme(window, theme);
              await saveScreenshot(window, `first-frame-${theme}-${zoom}.webp`);
            }
          }
        });
        await setView(window, [1100, 720], 1);
        assert.equal(await js(SHOWN), 0, "Initial Setup must not cost the opening frames");
        await js("document.querySelector('dialog button[type=submit]').click()");
        await wait(`!document.querySelector('dialog[open]') && ${SHOWN} > 0`);
        await saveScreenshot(window, "first-frame-playing.webp");
      },
      { dismissSetup: false },
    );
    await fs.writeFile(file, JSON.stringify(raw));
    for (const recovered of [true, false]) {
      const before = await fs.readFile(file, "utf8");
      await inBackendWindow(["--config", file, "--video", VIDEO], async (window) => {
        const { js, wait } = page(window);
        const state = () => js(`${ownerFetch}('/api/settings').then((r) => r.json())`);
        assert.equal(
          (await state()).recovered?.includes("playback.video_cache") ?? false,
          recovered,
        );
        await js("document.querySelector('[aria-label=Settings]').click()");
        await wait("document.querySelector('dialog[open] h2')?.textContent === 'Settings'");
        if (recovered) {
          await js(
            "[...document.querySelectorAll('dialog button')].find((b) => b.labels[0]?.textContent === 'Keyboard shortcuts').click()",
          );
          await wait("document.querySelector('button[aria-label=\"Reset Exit\"]:not(:disabled)')");
          await restoreTheme(async () => {
            for (const theme of ["light", "dark"]) {
              await setTheme(window, theme);
              await saveScreenshot(window, `recovered-shortcuts-${theme}.webp`);
            }
          });
          await js("document.querySelector('button[aria-label=\"Reset Exit\"]').click()");
          await js(
            "[...document.querySelectorAll('dialog')].find((d) => d.querySelector('h2')?.textContent === 'Keyboard Shortcuts').querySelector('button[type=submit]').click()",
          );
          await wait("document.querySelectorAll('dialog[open]').length === 1");
          assert.equal((await state()).recoveredShortcuts?.includes("exit") ?? false, false);
        }
        await js(
          "[...document.querySelectorAll('[role=tab]')].find((t) => t.textContent === 'Playback').click()",
        );
        for (const mode of ["Manual", "Auto"]) {
          await chooseDropdown(
            window,
            "document.querySelector('[role=tabpanel] [role=combobox]')",
            mode,
          );
          await wait(
            `document.querySelector('[role=tabpanel] [role=combobox]').value === '${mode}'`,
          );
        }
        await js(
          "[...document.querySelectorAll('dialog button')].find((b) => b.textContent === 'OK').click()",
        );
        await wait("!document.querySelector('dialog[open]')");
        assert.equal((await state()).values["playback.video_cache"], "auto");
        assert.equal((await state()).recovered?.includes("playback.video_cache") ?? false, false);
      });
      assert.equal((await read()).settings["playback.video_cache"], undefined);
      assert.deepEqual((await read()).settings["overlays.default_sticky"], neighbor);
      if (!recovered)
        assert.equal(
          await fs.readFile(file, "utf8"),
          before,
          "a valid choice edited away and back does not write",
        );
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
};
