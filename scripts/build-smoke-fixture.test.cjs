const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { platformTests, alive, retainOutput, stopFixture } = require("./test-platform.cjs");
const { test, posixTest } = platformTests();
const { build } = require("./build-smoke-fixture.cjs");

void test("an expired build fails even when its owner subsequently exits zero", {}, async (t) => {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const signals = [];
  child.kill = (signal) => signals.push(signal);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = build("fake", [], { spawner: () => child, limit: 10, report: () => {} });
  t.mock.timers.tick(10);
  child.emit("exit", 0, null);
  child.emit("close", 0);
  assert.equal(await result, 1);
  t.mock.timers.tick(60000);
  assert.deepEqual(signals, ["SIGKILL"]);
});

void posixTest(
  "a descendant retaining build output fails the build without targeting its separate session",
  { timeout: 5000 },
  async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "build-survivor-"));
    const pidFile = path.join(folder, "pid");
    try {
      const reports = [];
      const code = await build(process.execPath, ["-e", retainOutput(pidFile, true)], {
        limit: 2500,
        grace: 20,
        report: (message) => reports.push(message),
      });
      assert.equal(code, 1);
      assert.equal(alive(Number(fs.readFileSync(pidFile, "utf8"))), true);
      assert.match(reports.join("\n"), /descendant may still be running/);
    } finally {
      await stopFixture(pidFile);
      fs.rmSync(folder, { recursive: true, force: true });
    }
  },
);
