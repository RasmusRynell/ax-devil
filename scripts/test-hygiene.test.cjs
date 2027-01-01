// Check calls in the syntax tree. Comments, excerpts of code, and error messages aren't calls.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const root = path.join(__dirname, "..");
const ts = require(require.resolve("typescript", { paths: [path.join(root, "frontend")] }));

// Scope each exception to its operation. Neither native geometry probe can bypass the input checks.
const allowed = {
  "smoke-input.cjs": ["insertText"],
  "smoke-kit.cjs": ["setSize", "setBounds", "setZoomFactor", "timers/promises"],
  "smoke-shot.cjs": ["timers/promises"], // Deadline for the failure screenshot.
  "smoke-native-window.cjs": ["setBounds"], // Observes the window manager itself.
  "smoke-restored-bounds.cjs": ["setZoomFactor"], // Before the restored page loads.
};

const input = ["selectAll", "insertText"];
const geometry = ["setSize", "setBounds", "setZoomFactor"];
const waits = ["sleep", "delay", "waitForTimeout"];

function references(node, name) {
  if (ts.isIdentifier(node)) return node.text === name;
  return ts.forEachChild(node, (child) => references(child, name));
}

void test("UI tests wait for observable results and use synchronized Electron input and layout", () => {
  const files = fs.globSync(
    [
      "desktop/*smoke*.cjs",
      "frontend/src/**/*.test.{ts,tsx}",
      "frontend/src/**/{fake*,*Rig,*Test,*Harness,*[fF]ixture*,test-setup}.{ts,tsx}",
    ],
    { cwd: root },
  );
  const problems = [];
  const unused = new Set(
    Object.entries(allowed).flatMap(([file, calls]) => calls.map((call) => `${file}:${call}`)),
  );
  for (const file of files) {
    const name = path.basename(file);
    const smoke = name.endsWith(".cjs");
    const code = fs.readFileSync(path.join(root, file), "utf8");
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
    const report = (node, call, use) => {
      const key = `${name}:${call}`;
      if (allowed[name]?.includes(call)) return void unused.delete(key);
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      problems.push(`${file}:${line + 1} ${call} → ${use}`);
    };
    const wait = smoke
      ? "use page.wait, until or afterInput"
      : "await the result or advance a fake clock";
    function visit(node, resolve) {
      if (ts.isNewExpression(node) && node.expression.getText(source) === "Promise")
        resolve = node.arguments?.[0]?.parameters?.[0]?.name.getText(source);
      if (ts.isStringLiteral(node) && /^(node:)?timers\/promises$/.test(node.text))
        report(node, "timers/promises", wait);
      if (ts.isCallExpression(node)) {
        const call = (node.expression.name ?? node.expression).getText(source);
        if (smoke && input.includes(call)) report(node, call, "use fillInput");
        if (smoke && geometry.includes(call)) report(node, call, "use setView");
        if (waits.includes(call)) report(node, call, wait);
        // Watchdogs reject or cancel. A timer that resolves the test's promise guesses when work is done.
        if (
          (call === "setTimeout" || call === "setImmediate") &&
          resolve &&
          node.arguments[0] &&
          references(node.arguments[0], resolve)
        )
          report(node, call, wait);
      }
      ts.forEachChild(node, (child) => visit(child, resolve));
    }
    visit(source);
  }
  assert.deepEqual(problems, []);
  assert.deepEqual([...unused], [], "Remove unused exceptions");
});
