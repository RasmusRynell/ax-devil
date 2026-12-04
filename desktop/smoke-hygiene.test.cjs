// Guard: smoke scenarios drive text inputs and window geometry through smoke-kit.cjs's synchronized helpers (fillInput,
// setView) rather than raw Electron calls that race across Chromium IPC pipes or skip resize/layout settlement.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { fillInput } = require("./smoke-input.cjs");
const { setView } = require("./smoke-kit.cjs");

/** Raw Electron calls banned in smoke scenarios outside smoke-kit.cjs / smoke-input.cjs -> synchronized replacement. */
const BANNED = [
  { pattern: /\.(selectAll|insertText)\(/g, replacement: "fillInput() from smoke-input.cjs" },
  {
    pattern: /\.(setSize|setBounds|setZoomFactor)\(/g,
    replacement: "setView() from smoke-kit.cjs",
  },
];

/** Smoke script -> why it intentionally calls a banned Electron API directly. */
const EXEMPT = {
  "smoke-native-window.cjs":
    "tests native window-manager bounds directly and polls window.getBounds() itself",
  "smoke-restored-bounds.cjs":
    "sets zoom on a freshly restored window before its page loads to test bounds clamping",
};

/** Strips // line comments so comments explaining why a helper exists do not trip the scan. */
function stripLineComments(source) {
  return source.replace(/^\s*\/\/.*$/gm, "");
}

function findBannedCalls(file) {
  const code = stripLineComments(fs.readFileSync(file, "utf8"));
  const hits = [];
  for (const { pattern, replacement } of BANNED) {
    pattern.lastIndex = 0;
    for (const match of code.matchAll(pattern)) hits.push(`${match[1]}() -> use ${replacement}`);
  }
  return hits;
}

void test("smoke scenarios use smoke-kit helpers instead of raw Electron input/geometry calls", () => {
  const scripts = fs
    .readdirSync(__dirname)
    .filter((name) => /^smoke.*\.cjs$/.test(name) && !name.endsWith(".test.cjs"))
    .filter((name) => name !== "smoke-kit.cjs" && name !== "smoke-input.cjs")
    .sort();

  const violations = [];
  const usedExemptions = new Set();
  for (const name of scripts) {
    const hits = findBannedCalls(path.join(__dirname, name));
    if (hits.length === 0) continue;
    if (Object.hasOwn(EXEMPT, name)) {
      usedExemptions.add(name);
      continue;
    }
    violations.push(`${name}: ${hits.join(", ")}`);
  }

  assert.deepEqual(
    violations,
    [],
    "raw Electron input/geometry calls race across IPC pipes or skip layout settlement",
  );
  assert.deepEqual(
    Object.keys(EXEMPT).filter((name) => !usedExemptions.has(name)),
    [],
    "these smoke scripts no longer need an exemption: remove them from EXEMPT",
  );
});

void test("fillInput selects inside the renderer before calling insertText", async () => {
  const events = [];
  let value = "/no/such/video.mp4";
  const fakeWindow = {
    webContents: {
      async executeJavaScript(code) {
        if (code.includes("el.select()")) {
          events.push("focus+select");
          return true;
        }
        if (code.includes("?.value ===")) {
          events.push(`check:${value}`);
          return code.includes(JSON.stringify(value));
        }
        return true;
      },
      async insertText(text) {
        events.push(`insertText:${text}`);
        value = text;
      },
    },
  };

  await fillInput(fakeWindow, "document.querySelector('input')", "/fixture.mp4");
  assert.deepEqual(events, ["focus+select", "insertText:/fixture.mp4", "check:/fixture.mp4"]);
});

void test("fillInput with byCharacter awaits each character in order", async () => {
  const inserted = [];
  let value = "";
  const fakeWindow = {
    webContents: {
      async executeJavaScript(code) {
        if (code.includes("?.value ===")) return code.includes(JSON.stringify(value));
        return true;
      },
      async insertText(letter) {
        inserted.push(letter);
        value += letter;
      },
    },
  };

  await fillInput(fakeWindow, "document.querySelector('input')", "abc", { byCharacter: true });
  assert.deepEqual(inserted, ["a", "b", "c"]);
});

void test("fillInput with empty string clears via renderer without calling insertText", async () => {
  let insertCalled = false;
  let value = "old";
  const fakeWindow = {
    webContents: {
      async executeJavaScript(code) {
        if (code.includes("dispatchEvent")) {
          value = "";
          return true;
        }
        if (code.includes("?.value ===")) return code.includes(JSON.stringify(value));
        return true;
      },
      async insertText() {
        insertCalled = true;
      },
    },
  };

  await fillInput(fakeWindow, "document.querySelector('input')", "");
  assert.equal(insertCalled, false);
  assert.equal(value, "");
});

void test("setView supports both [width, height] and bounds objects", async () => {
  const calls = [];
  let current = [1000, 700];
  let zoom = 1;
  const fakeWindow = {
    setSize(w, h) {
      calls.push(["setSize", w, h]);
      current = [w, h];
    },
    setBounds(bounds) {
      calls.push(["setBounds", bounds]);
      current = [bounds.width, bounds.height];
    },
    webContents: {
      setZoomFactor(z) {
        calls.push(["setZoomFactor", z]);
        zoom = z;
      },
      async executeJavaScript(code) {
        if (code.includes("innerWidth")) {
          return [Math.round(current[0] / zoom), Math.round(current[1] / zoom)];
        }
        return true;
      },
    },
  };

  await setView(fakeWindow, [640, 480], 2);
  await setView(fakeWindow, { x: 40, y: 40, width: 760, height: 560 }, 1);
  assert.deepEqual(calls, [
    ["setSize", 640, 480],
    ["setZoomFactor", 2],
    ["setBounds", { x: 40, y: 40, width: 760, height: 560 }],
    ["setZoomFactor", 1],
  ]);
});
