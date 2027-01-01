// The open video's export dialog, native picker cancellation, and a completed export on disk.
const { app } = require("electron");
const { pressShortcut } = require("./shortcut-input.cjs");
const { chooseDropdown, fillInput } = require("./smoke-input.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const fit = require("./fit.cjs");
const {
  frames,
  page,
  restoreTheme,
  saveScreenshot,
  setTheme,
  setView,
  until,
  withDialog,
} = require("./smoke-kit.cjs");

module.exports.run = async ({ window }) =>
  restoreTheme(async () => {
    const { js, wait } = page(window);
    await setView(window, [1100, 720], 1);
    await js("document.querySelector('[aria-label=Pause]')?.click()");
    // The shell's key handler hears a real key only while the window has the keyboard.
    await wait("document.hasFocus()");
    await frames({ js });
    pressShortcut(window, "Ctrl+E");
    await wait("document.querySelector('dialog[open] h2')?.textContent === 'Export Video'");
    // The video's one lane has no box to check; once its catalog and data are in, the dialog can start.
    const submit = "document.querySelector('dialog[open] button[type=submit]')";
    assert.equal(await js("document.querySelector('dialog[open] [role=group]')"), null);
    await wait(`!${submit}.disabled`);

    // Export asks the native save dialog for an .mp4 named after the video; cancelling it exports nothing.
    const asked = [];
    await withDialog(
      "showSaveDialog",
      async (_window, options) => {
        asked.push(options);
        return { canceled: true };
      },
      async () => {
        await js(`${submit}.click()`);
        await until(() => asked.length > 0, "the native save dialog to be asked");
      },
    );
    assert.equal(asked.length, 1, "Export must ask the native save dialog once");
    assert.equal(asked[0].defaultPath, "long_gop_h264.mp4");
    assert.deepEqual(asked[0].filters, [{ name: "MP4 Video", extensions: ["mp4"] }]);
    await wait(`!${submit}.disabled`);
    assert.equal(await js("document.querySelector('[role=progressbar]')"), null);

    // The fixed part of the dialog (every field and both buttons) shows whole without scrolling anything, with and
    // without a refusal; only a lane list, which this video has none of, may scroll.
    const everywhere = async (state, suffix) => {
      for (const [shown, zoom, size] of [
        ["light", 1, "system"],
        ["dark", 1, "system"],
        ["light", 1, "larger"],
        ["dark", 1, "larger"],
        ["light", 2, "system"],
        ["dark", 2, "system"],
      ]) {
        await setView(window, [960, 600], zoom);
        await js(`document.documentElement.dataset.textSize = ${JSON.stringify(size)}`);
        await setTheme(window, shown);
        await wait("document.querySelector('dialog[open]').getBoundingClientRect().height > 0");
        await frames({ js });
        const where = `960x600 at ${zoom * 100}% zoom, ${size} text, ${shown}, ${state}`;
        assert.deepEqual(
          await js(`(${fit.dialog.toString()})()`),
          [],
          `The export dialog must fit the ${where}`,
        );
        assert.deepEqual(
          await js(`(${fit.fixed.toString()})()`),
          [],
          `The export dialog's fields and buttons must show without scrolling at ${where}`,
        );
        await saveScreenshot(
          window,
          `export${suffix}-${shown}${zoom === 1 ? "" : `-${zoom * 100}`}${size === "larger" ? "-larger" : ""}.webp`,
        );
      }
      await js('document.documentElement.dataset.textSize = "system"');
    };
    await everywhere("idle", "");
    // A frame that is no number: the row says so on the label's line.
    const fromBox = "document.querySelector('dialog[open] input[aria-label=\"From frame\"]')";
    await fillInput(window, fromBox, "abc");
    await wait(`${fromBox}.getAttribute('aria-invalid') === 'true'`);
    await everywhere("frame error", "-error");
    await fillInput(window, fromBox, "0");
    await wait(`!${submit}.disabled`);
    await setView(window, [1100, 720], 1);
    // Before an export starts Cancel is there, and closes the dialog like Escape.
    await js(
      "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Cancel').click()",
    );
    await wait("!document.querySelector('dialog')");

    // The package and the codec-enabled source suite must encode MP4. Other
    // source builds can exercise the same save path without an H.264 encoder.
    const mp4 = app.isPackaged || !!process.env.AX_DEVIL_OPENH264;
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "ax-export-"));
    const filePath = path.join(folder, mp4 ? "out.mp4" : "out.png");
    try {
      await withDialog(
        "showSaveDialog",
        async () => ({ canceled: false, filePath }),
        async () => {
          pressShortcut(window, "Ctrl+E");
          await wait(`${submit} && !${submit}.disabled`);
          if (!mp4) {
            await chooseDropdown(
              window,
              "[...document.querySelectorAll('dialog[open] label')].find((l) => l.textContent === 'Format')?.control",
              "This frame PNG",
            );
            await wait(`!${submit}.disabled`);
          }
          await js(`${submit}.click()`);
          await wait(`${submit}?.textContent === 'Close'`);
          assert.equal(
            await js(
              "document.querySelector('dialog[open] :is([role=status], [role=alert])')?.textContent",
            ),
            `Done: ${filePath}`,
          );
          const output = await fs.stat(filePath);
          assert.ok(output.isFile() && output.size > 0, "Export must write a nonempty file");
          await everywhere("finished", "-done");
          await js(`${submit}.click()`);
          await wait("!document.querySelector('dialog')");
          await setView(window, [1100, 720], 1);
        },
      );
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });
