// Synchronized text input for desktop smoke scenarios.
const { page, until } = require("./smoke-kit.cjs");

/**
 * Replaces an input's contents through real Chromium text insertion without racing Electron's separate frame
 * (selectAll) and widget-input (insertText) IPC pipes: focus and selection settle synchronously inside the renderer
 * before insertText is sent, insertText is awaited, and the resulting value is waited for.
 */
async function fillInput(window, expression, text, { byCharacter = false } = {}) {
  const { js, wait } = page(window);
  await wait(`Boolean(${expression})`);
  await until(
    () =>
      js(`(() => {
        const el = ${expression};
        if (!el) return false;
        el.focus();
        el.select();
        const selected = el.selectionStart === null || (el.selectionStart === 0 && el.selectionEnd === el.value.length);
        return document.activeElement === el && selected;
      })()`),
    `focus and select ${expression}`,
  );
  if (text === "") {
    await js(`(() => {
      const el = ${expression};
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  } else if (byCharacter) {
    for (const letter of text) await window.webContents.insertText(letter);
  } else {
    await window.webContents.insertText(text);
  }
  await wait(`(${expression})?.value === ${JSON.stringify(text)}`);
}

module.exports = { fillInput };
