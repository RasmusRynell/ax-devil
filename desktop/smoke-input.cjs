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

/** Opens a searchable Dropdown combobox and picks the option whose label matches `label`. */
async function chooseDropdown(window, expression, label) {
  const { js, wait } = page(window);
  await wait(`Boolean(${expression})`);
  await js(`(() => {
    const el = ${expression};
    el.scrollIntoView({ block: 'nearest' });
    el.focus();
    if (el.getAttribute('aria-expanded') !== 'true') {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    }
  })()`);
  await wait(`(() => {
    const el = ${expression};
    const list = el && document.getElementById(el.getAttribute('aria-controls'));
    return Boolean(list && [...list.querySelectorAll('[role=option]')].some((o) => o.textContent === ${JSON.stringify(label)}));
  })()`);
  await js(`(() => {
    const el = ${expression};
    const list = document.getElementById(el.getAttribute('aria-controls'));
    const option = [...list.querySelectorAll('[role=option]')].find((o) => o.textContent === ${JSON.stringify(label)});
    option.click();
  })()`);
  await wait(`(${expression})?.getAttribute('aria-expanded') === 'false'`);
}

module.exports = { chooseDropdown, fillInput };
