// The smoke test's tree-row scenario: a lane hidden itself offers Unhide and open and says why Open is off, and a live
// item's row carries the mark of its stream. Screenshots in both themes. The live stream points at this machine's
// own loopback, so nothing leaves it.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { chooseDropdown, fillInput } = require("./smoke-input.cjs");
const {
  SCREENSHOTS,
  frames,
  page,
  restoreTheme,
  saveScreenshot,
  setTheme,
  setView,
  showSources,
  toggleHiddenItems,
} = require("./smoke-kit.cjs");

module.exports.run = async ({ window }) =>
  restoreTheme(async () => {
    const { js, wait } = page(window);
    const shoot = async (name) => {
      await frames({ js });
      await saveScreenshot(window, name);
    };
    const row = (label) =>
      `[...document.querySelectorAll('[role=treeitem]')].find((r) => r.textContent.startsWith(${JSON.stringify(label)}))`;
    const button = (label) =>
      `document.querySelector('button[aria-label=${JSON.stringify(label)}]')`;
    const menuAt = async (found) => {
      await js(`(() => {
      const box = ${found}.getBoundingClientRect();
      ${found}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: box.left + 40, clientY: box.top + 8 }));
    })()`);
      await wait("document.querySelector('[role=menu]')");
    };
    const closeMenu = async () => {
      await js(
        "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
      );
      await wait("!document.querySelector('[role=menu]')");
    };
    const fill = (label, text) =>
      fillInput(
        window,
        `[...document.querySelectorAll('dialog[open] label')].find((l) => l.textContent === ${JSON.stringify(label)})?.control`,
        text,
      );

    await fs.mkdir(SCREENSHOTS, { recursive: true });
    await setView(window, [1100, 720], 1);
    await showSources(window, "List");

    // The MOT Challenge playlist, opened down to its lanes.
    await wait(`!!${row("MOT Challenge")}`);
    for (let pass = 0; pass < 4; pass++)
      await js(`(() => {
        const items = [...document.querySelectorAll('[role=treeitem]')];
        const from = items.findIndex((r) => r.textContent.startsWith('MOT Challenge'));
        const rest = items.slice(from + 1).findIndex((r) => r.getAttribute('aria-level') === '1');
        const inside = items.slice(from, rest < 0 ? undefined : from + 1 + rest);
        inside.find((r) => r.getAttribute('aria-expanded') === 'false')?.querySelector('span[aria-hidden]').click();
      })()`);
    // A lane hidden itself: Open is off with its reason, and Unhide and open follows Open to the Side.
    await wait(`!!${button("Hide DPM")}`);
    await js(`${button("Hide DPM")}.click()`);
    await wait(`!${row("DPM")}`);
    await toggleHiddenItems(window);
    await wait(`!!${row("DPM")}`);
    for (const shown of ["light", "dark"]) {
      await setTheme(window, shown);
      await menuAt(row("DPM"));
      assert.deepEqual(
        await js(
          "[...[...document.querySelectorAll('[role=menu]')].at(-1).querySelectorAll('[role=menuitem]')].map((m) => [m.textContent, m.disabled])",
        ),
        [
          ["Open", true],
          ["Open to the Side", true],
          ["Unhide and open", false],
          ["Information", false],
          ["Copy path", false],
          ["Show only this lane", false],
          ["Unhide", false],
        ],
      );
      await shoot(`rows-hidden-lane-menu-${shown}.webp`);
      await closeMenu();
    }
    await js(`${button("Unhide DPM")}.click()`);
    await wait(`!!${button("Hide DPM")}`);
    await toggleHiddenItems(window);

    // A live item: its row is marked with its stream's state.
    await js(
      "[...document.querySelectorAll('[data-top]')].find((b) => b.textContent === 'File').click()",
    );
    await wait("document.querySelector('[role=menu]')");
    await js(
      "[...document.querySelectorAll('[role=menu] [role=menuitem]')].find((b) => b.textContent.startsWith('Add Live Stream')).click()",
    );
    await wait("document.querySelector('dialog[open] h2')?.textContent === 'Add Live Stream'");
    await fill("Host", "127.0.0.1");
    await fill("Username", "root");
    await fill("Password", "pass");
    // Embedded metadata has a source-bearing overlay lane.
    await chooseDropdown(
      window,
      "document.getElementById([...document.querySelectorAll('dialog[open] label')].find((l) => l.textContent === 'Overlay mode')?.htmlFor)",
      "RTSP Embedded",
    );
    // The initial shared handler arrives even when its discovery finishes after the mode edit.
    const handler = `document.getElementById([...document.querySelectorAll('dialog[open] label')].find(l => l.textContent === 'Data handler').htmlFor)`;
    await wait(`${handler}?.value === 'ADF v1 Frame'`);
    const add =
      "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Add')";
    await wait(`${add}?.matches(':enabled:not([aria-disabled=true])')`);
    await js(`${add}.click()`);
    await wait("!document.querySelector('dialog')");
    await showSources(window, "Live");
    const camera = `document.querySelector('aside [role=treeitem][aria-level="1"]')`;
    await wait(`!!${camera}`);
    await js(
      `${camera}.getAttribute('aria-expanded') === 'false' && ${camera}.querySelector('span[aria-hidden]').click()`,
    );
    const live = `document.querySelector('aside [role=treeitem][aria-level="2"]')`;
    await wait(`!!${live}`);
    for (const zoom of [1, 1.5]) {
      await setView(window, zoom === 1 ? [1100, 720] : [1500, 1500], zoom);
      for (const shown of ["light", "dark"]) {
        await setTheme(window, shown);
        await shoot(`rows-live-mark-${shown}-${zoom * 100}.webp`);
        await menuAt(live);
        assert.deepEqual(
          await js(
            "[...document.querySelectorAll('[role=menu] [role=menuitem]')].map((m) => m.textContent)",
          ),
          ["Stop stream", "Information", "Edit", "Remove", "Copy address"],
        );
        await js(
          "[...document.querySelectorAll('[role=menu] [role=menuitem]')].find((item) => item.textContent === 'Information').click()",
        );
        await wait("document.querySelector('dialog[open] table')");
        assert.match(
          await js("document.querySelector('dialog[open]').textContent"),
          /overlay sourceRTSP/,
        );
        await shoot(`rows-live-information-${shown}-${zoom * 100}.webp`);
        await js(
          "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Close').click()",
        );
        await wait("!document.querySelector('dialog')");
      }
    }
    await setView(window, [1100, 720], 1);
    await js(`${live}.click()`);
    await wait(
      `${live}.closest('[role=tree]').getAttribute('aria-activedescendant') === ${live}.id`,
    );
    await js(
      `${live}.closest('[role=tree]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))`,
    );
    await wait(`!${live}`);
  });
