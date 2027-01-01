// Appearance stays usable at the largest text size, including in a short, zoomed window.
const assert = require("node:assert/strict");
const fit = require("./fit.cjs");
const { chooseDropdown } = require("./smoke-input.cjs");
const { page, saveScreenshot, setView, frames } = require("./smoke-kit.cjs");

const {
  clickVisible,
  openSettings,
  settingsPage,
  focusedSettingsPage,
} = require("./settings-smoke-kit.cjs");

module.exports.run = async ({ window }) => {
  const { js, wait } = page(window);
  const click = (selector, text) =>
    clickVisible(
      window,
      `[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent === ${JSON.stringify(text)})`,
    );
  const openSetup = async (theme, size) => {
    await setView(window, [1000, 800], 1);
    await click("[data-top]", "Help");
    await wait("document.querySelector('[role=menu]')");
    await click("[role=menuitem]", "Initial Setup");
    await wait("document.querySelector('dialog[open]')");
    // Electron can deliver the theme click after the dropdown opens, dismissing it.
    const applied = `document.documentElement.dataset.theme === "${theme}"`;
    if (!(await js(applied))) {
      await clickVisible(
        window,
        `document.querySelector('dialog input[value="${theme}"]').closest('label')`,
      );
      await wait(applied);
    }
    await chooseDropdown(
      window,
      "document.querySelector('dialog [role=combobox]')",
      size === "system" ? "System" : "Larger",
    );
    await wait(`document.documentElement.dataset.textSize === "${size}"`);
  };
  for (const size of ["system", "larger"]) {
    const suffix = size === "system" ? "-normal" : "";
    for (const theme of ["light", "dark"]) {
      // At 120% the preview moves below the appearance choices.
      for (const zoom of size === "larger" ? [1, 1.2, 1.5] : [1, 1.5]) {
        await openSetup(theme, size);
        await setView(window, [960, 600], zoom);
        await frames({ js });
        await saveScreenshot(window, `appearance-${theme}-${zoom}${suffix}.webp`);
        assert.deepEqual(
          await js(`[...(${fit.dialog.toString()})(), ...(${fit.fixed.toString()})()]`),
          [],
          `Initial Setup must show the agent and video choices before confirmation, ${theme}, ${zoom * 100}%`,
        );
        assert.ok(
          await js(`(() => {
            const dialog = document.querySelector("dialog[open]");
            const preview = dialog.querySelector("figure");
            const controls = dialog.querySelectorAll('[role=switch], [role=combobox], [role=radiogroup] label');
            return [preview, ...controls].every((item) => {
              const box = item.getBoundingClientRect();
              return box.width && box.height && box.top >= 0 && box.bottom <= innerHeight;
            });
          })()`),
          "The preview and all setup choices remain in view",
        );
        await click("dialog button", "Finish setup");
        await wait("!document.querySelector('dialog')");
        await openSettings(window);
        await wait("document.querySelector('dialog[open]')");
        await settingsPage(window, "Advanced");
        await setView(window, [960, 700], 1);
        await focusedSettingsPage(window, "Advanced");
        await setView(window, [960, 600], zoom);
        await focusedSettingsPage(window, "Advanced");
        let pageLayout;
        for (const tab of await js(
          "[...document.querySelectorAll('[role=tab]')].map(b => b.textContent)",
        )) {
          await settingsPage(window, tab);
          if (tab === "Playback") {
            await chooseDropdown(
              window,
              "document.querySelector('[role=tabpanel] [role=combobox]')",
              "Manual",
            );
            await wait("document.querySelector('[role=tabpanel] input[role=spinbutton]')");
          }
          if (tab === "Playback" || tab === "AI agent") {
            assert.equal(
              await js(
                `(() => { const panel = document.querySelector('[role=tabpanel]'); let box = panel; while (getComputedStyle(box).overflowY !== 'auto') box = box.parentElement; const view = box.getBoundingClientRect(); return [...panel.querySelectorAll('input, select, button')].every((c) => { const r = c.getBoundingClientRect(); return r.top >= view.top - 1 && r.bottom <= view.bottom + 1; }); })()`,
              ),
              true,
              `${tab} controls are in view without scrolling at ${zoom * 100}%`,
            );
          }
          await frames({ js });
          // Every page has the one height: the dialog, the page list and the buttons stay put between pages.
          const layout = await js(
            `(() => { const d = document.querySelector('dialog[open]'); const at = (e) => { const b = e.getBoundingClientRect(); return b.top + ' ' + b.height; }; return [d, d.querySelector('[role=tablist]'), d.querySelector('form').lastElementChild].map(at).join(' | '); })()`,
          );
          pageLayout ??= layout;
          assert.equal(
            layout,
            pageLayout,
            `Settings ${tab} keeps the dialog, page list and buttons in place, ${theme}, ${zoom * 100}%`,
          );
          await frames({ js });
          await saveScreenshot(
            window,
            `appearance-settings-${tab.replaceAll(" ", "-")}-${theme}-${zoom}${suffix}.webp`,
          );
          assert.deepEqual(
            await js(`(${fit.dialog.toString()})()`),
            [],
            `Settings ${tab}, ${theme}, ${zoom * 100}%`,
          );
        }
        await click("dialog button", "Cancel");
        await wait("!document.querySelector('dialog')");
        assert.deepEqual(
          await js(`(${fit.page.toString()})()`),
          [],
          `Window controls must fit at ${size} text, ${zoom * 100}%`,
        );
      }
    }
  }
  await openSetup("auto", "system");
  await click("dialog button", "Finish setup");
  await wait("!document.querySelector('dialog')");
};
