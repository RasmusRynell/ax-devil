// Guard: smoke scenarios drive text inputs and window geometry through smoke-input.cjs / smoke-kit.cjs's synchronized
// helpers (fillInput, setView) rather than raw Electron calls that race across Chromium IPC pipes or skip resize/layout
// settlement.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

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
