// Inspection continuation through a real CVAT file, including the bounded copy controls.
const { pressShortcut } = require("./shortcut-input.cjs");
const { BrowserWindow, clipboard } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const fit = require("./fit.cjs");
const {
  SHOWN,
  page,
  saveScreenshot,
  setTheme,
  setView,
  settled,
  goToFrame,
  until,
} = require("./smoke-kit.cjs");
const { VIDEO, inBackendWindow } = require("./smoke-twice.cjs");

const INSPECTOR = 'section[aria-label="Object page"]';

// The renderer's writeText promise is not a barrier for native clipboard readback.
async function expectClipboard(text, what) {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  // Chromium writes JSON's LF formatting as native CRLF on Windows.
  const native = text.replace(/\n/g, os.EOL);
  const expected = hash(native);
  let observed = "";
  try {
    await until(async () => {
      observed = await clipboard.readText();
      return observed.length === native.length && hash(observed) === expected;
    }, what);
  } catch (error) {
    throw new Error(
      `${error.message}; native clipboard: ${Buffer.byteLength(observed)} UTF-8 bytes, SHA-256 ${hash(observed)}; expected: ${Buffer.byteLength(native)} bytes, SHA-256 ${expected}`,
      { cause: error },
    );
  }
}

async function openObject(window) {
  const { js, wait } = page(window);
  await wait(`${SHOWN} >= 0`);
  await goToFrame(window, 0);
  // Transfer native focus through our own window: window.blur() does not release it on Windows.
  const focusTarget = new BrowserWindow({ width: 200, height: 100, show: true });
  try {
    focusTarget.focus();
    await wait("!document.hasFocus()");
    window.focus();
    window.webContents.focus();
    await js("document.querySelector('main [tabindex]')?.focus()");
    await wait(
      "document.hasFocus() && document.querySelector('main [tabindex]')?.contains(document.activeElement)",
    );
  } finally {
    focusTarget.destroy();
  }
  pressShortcut(window, "Ctrl+B");
  await wait("document.querySelector('aside[aria-label=\"Media tools\"] [role=option]')");
  await js("document.querySelector('aside[aria-label=\"Media tools\"] [role=listbox]').focus()");
  await wait("document.hasFocus() && document.activeElement?.getAttribute('role') === 'listbox'");
  pressShortcut(window, "Down");
  await wait(
    "document.hasFocus() && document.activeElement?.getAttribute('role') === 'listbox' && document.activeElement.getAttribute('aria-activedescendant')",
  );
  pressShortcut(window, "Return");
  await wait(`document.querySelector('${INSPECTOR}')`);
  const panel = await settled(
    window,
    `(() => { const r = document.querySelector('${INSPECTOR}').getBoundingClientRect(); return { x: r.right - 4, y: r.bottom - 4 }; })()`,
  );
  window.webContents.sendInputEvent({
    type: "mouseMove",
    x: Math.round(panel.x),
    y: Math.round(panel.y),
  });
}

// Chromium grants text-only clipboard writes for a user gesture. A scripted click can only
// borrow a previous gesture, which may have expired while measuring panels or taking screenshots.
async function pressCopy(window, selector) {
  const { js, wait } = page(window);
  const control = `document.querySelector('${INSPECTOR} ${selector}')`;
  await js(`${control}.focus()`);
  await wait(`document.hasFocus() && document.activeElement === ${control}`);
  pressShortcut(window, "Return", { character: true });
}

async function shot(window, name) {
  await settled(
    window,
    `(() => { const r = document.querySelector('${INSPECTOR}').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
  );
  await saveScreenshot(window, name);
}

module.exports.run = async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "inspection-"));
  const overlay = path.join(folder, "fields.xml");
  const fields = Array.from({ length: 5000 }, (_, i) => `<field${i}>${i}</field${i}>`).join("");
  await fs.writeFile(
    overlay,
    `<annotations><meta><task><size>1</size><mode>interpolation</mode><original_size><width>64</width><height>48</height></original_size></task></meta><track id="7" label="Car"><box frame="0" outside="0" xtl="16" ytl="12" xbr="48" ybr="36"><extra><value>${"x".repeat(16 * 1024 * 1024)}😀</value>${fields}</extra></box></track></annotations>`,
  );
  try {
    await inBackendWindow(
      ["--video", VIDEO, "--overlay", overlay, "--handler-type", "CVAT"],
      async (window) => {
        const { js, wait } = page(window);
        await setView(window, [1500, 720], 1);
        await openObject(window);
        await wait(`document.querySelector('${INSPECTOR} [data-cursor-id="inspection:next"]')`);
        await js(`document.querySelector('${INSPECTOR} [data-group=debug] button').click()`);
        const shoot = (name) => shot(window, name);
        for (const theme of ["light", "dark"]) {
          await setTheme(window, theme);
          await shoot(`inspection-${theme}.webp`);
        }
        await js("document.querySelector('header [aria-label=Sidebar]').click()");
        for (const zoom of [1, 1.5]) {
          await setView(window, [960, 600], zoom);
          for (const theme of ["light", "dark"]) {
            await setTheme(window, theme);
            await shoot(`inspection-min-${zoom * 100}-${theme}.webp`);
            assert.deepEqual(
              await js(`(${fit.panel.toString()})(${JSON.stringify(INSPECTOR)}, true)`),
              [],
            );
          }
        }
        await js(
          `document.querySelector('${INSPECTOR} [data-cursor-id="inspection:next"]').click()`,
        );
        await wait(`document.querySelector('${INSPECTOR} [data-cursor-id="inspection:first"]')`);
        await js(`document.querySelector('${INSPECTOR} .overflow-y-auto').scrollTo(0, 1e9)`);
        await wait(`document.querySelector('${INSPECTOR}').innerText.includes('field4999')`);
        await js(
          `document.querySelector('${INSPECTOR} [aria-label="Pin cvat.shape.extra.field4999"]').click()`,
        );
        await wait(
          `document.querySelector('${INSPECTOR} [aria-label=Pinned] [aria-label="Copy debug.cvat.shape.extra.field4999"]') && document.querySelector('${INSPECTOR} [data-cursor-id="inspection:first"]')`,
        );
        await js(
          `document.querySelector('${INSPECTOR} [data-cursor-id="inspection:first"]').click()`,
        );
        await wait(`document.querySelector('${INSPECTOR} [data-cursor-id="inspection:next"]')`);
        await wait(
          `document.querySelector('${INSPECTOR} [aria-label=Pinned]')?.innerText.includes('4999')`,
        );
        await setView(window, [1500, 720], 1);
        await pressCopy(window, '[aria-label="Copy debug.cvat.shape.extra.field4999"]');
        await wait(
          `document.querySelector('${INSPECTOR} [aria-label="Copied debug.cvat.shape.extra.field4999"]')`,
        );
        await expectClipboard("4999", "a page-two pin copies its value on page one");
        for (const theme of ["light", "dark"]) {
          await setTheme(window, theme);
          await shot(window, `inspection-pins-${theme}.webp`);
        }
        await js(
          `document.querySelector('${INSPECTOR} [aria-label="Unpin debug.cvat.shape.extra.field4999"]').click()`,
        );
        await wait(`!document.querySelector('${INSPECTOR} [aria-label=Pinned]')`);
        await setView(window, [960, 600], 1.5);
        await js(`document.querySelector('${INSPECTOR} .overflow-y-auto').scrollTo(0, 0)`);
        // Scroll just enough to reveal the first source value; the position comes from measured row height.
        await js(
          `(() => { const list = document.querySelector('${INSPECTOR} .overflow-y-auto'); const row = list.querySelector('[role=listitem]'); list.scrollTop = row.getBoundingClientRect().height * 10; })()`,
        );
        await wait(
          `document.querySelector('${INSPECTOR} [aria-label="Copy cvat.shape.extra.value"]')`,
        );
        await pressCopy(window, '[aria-label="Copy cvat.shape.extra.value"]');
        await wait(`document.querySelector('${INSPECTOR} [data-cursor-id="inspection:cancel"]')`);
        assert.deepEqual(
          await js(`(${fit.panel.toString()})(${JSON.stringify(INSPECTOR)}, true)`),
          [],
        );
        await shoot("inspection-copy-200-dark.webp");
        await js(
          `document.querySelector('${INSPECTOR} [data-cursor-id="inspection:cancel"]').click()`,
        );
        await wait(`!document.querySelector('${INSPECTOR} [data-cursor-id="inspection:cancel"]')`);
      },
    );
    const rawFile = path.join(folder, "raw.jsonl");
    const reason = `${"x".repeat(16 * 1024 * 1024)}é😀`;
    await fs.writeFile(
      rawFile,
      JSON.stringify({
        id: "7",
        classes: [{ type: "Car", score: 0.9 }],
        path: [
          {
            timestamp: "1970-01-01T00:00:00Z",
            bounding_box: { left: 0.25, top: 0.25, right: 0.75, bottom: 0.75 },
          },
        ],
        start_time: "1970-01-01T00:00:00Z",
        end_time: "1970-01-01T00:00:00Z",
        end_reason: reason,
      }),
    );
    await inBackendWindow(
      ["--video", VIDEO, "--overlay", rawFile, "--handler-type", "ADF_V1_CONSOLIDATED"],
      async (window) => {
        const { js, wait } = page(window);
        await setView(window, [1500, 720], 1);
        await openObject(window);
        await wait(`document.querySelector('${INSPECTOR} [data-group=raw]')`);
        await js(`document.querySelector('${INSPECTOR} [data-group=raw] button').click()`);
        await js(`document.querySelector('${INSPECTOR} [aria-label="Copy Raw"]').focus()`);
        for (const theme of ["light", "dark"]) {
          await setTheme(window, theme);
          await shot(window, `inspection-raw-${theme}.webp`);
        }
        await js("document.querySelector('header [aria-label=Sidebar]').click()");
        await setView(window, [960, 600], 1.5);
        await js(
          `document.querySelector('${INSPECTOR} [aria-label="Copy Raw"]').scrollIntoView({block: "center"})`,
        );
        await pressCopy(window, '[aria-label="Copy Raw"]');
        await wait(`document.querySelector('${INSPECTOR} [data-cursor-id="inspection:cancel"]')`);
        assert.deepEqual(
          await js(`(${fit.panel.toString()})(${JSON.stringify(INSPECTOR)}, true)`),
          [],
        );
        await shot(window, "inspection-raw-copy-200-dark.webp");
        // When the transfer outlasts Chromium's user activation, the inspector offers the
        // completed value for a fresh gesture. Exercise that action once if it appears.
        const retry = '[data-cursor-id="inspection:copy"]';
        const copied = `document.querySelector('${INSPECTOR}').innerText.includes('Copied')`;
        await wait(`${copied} || document.querySelector('${INSPECTOR} ${retry}')`);
        if (!(await js(copied))) {
          await pressCopy(window, retry);
          await wait(copied);
        }
        const expected = JSON.stringify(
          { end_reason: reason, timestamp: "1970-01-01T00:00:00+00:00" },
          null,
          2,
        ).replace(
          /[\u007f-\uffff]/g,
          (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
        await expectClipboard(
          expected,
          "Raw copies the complete JSON, including the value absent from its preview",
        );
      },
    );
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
};
