const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createDeviceValues, DEVICE_DRAIN_MS } = require("./device.cjs");
const { createShutdown } = require("./shutdown.cjs");
const { BACKEND_STOP_MS } = require("./child.cjs");
const { KILL_AFTER_MS, PACKAGE_EXIT_MS } = require("./smoke-budget.cjs");

for (const stall of ["sync", "rename", "late failure"]) {
  void test(
    `quit is bounded with a hung ${stall}, and late settlement is inert`,
    { timeout: 5000 },
    async (t) => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ax-device-shutdown-"));
      t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
      const file = path.join(folder, "device.json");
      const original = { "ui.theme": "auto" };
      fs.writeFileSync(file, JSON.stringify(original), { mode: 0o600 });
      const owner = createDeviceValues(file);
      const announcements = [];
      owner.subscribe((snapshot) => announcements.push(snapshot));
      const blocked = Promise.withResolvers();
      const started = Promise.withResolvers();
      const settled = Promise.withResolvers();
      if (stall === "rename") {
        const rename = fs.promises.rename;
        t.mock.method(fs.promises, "rename", async (...args) => {
          started.resolve();
          await blocked.promise;
          await rename(...args);
          settled.resolve();
        });
      } else {
        const open = fs.promises.open;
        const unlink = fs.promises.unlink;
        t.mock.method(fs.promises, "open", async (...args) => {
          const handle = await open(...args);
          t.mock.method(handle, "sync", async () => {
            started.resolve();
            await blocked.promise;
            if (stall === "late failure") throw new Error("late disk failure");
          });
          return handle;
        });
        t.mock.method(fs.promises, "unlink", async (...args) => {
          await unlink(...args);
          settled.resolve();
        });
      }
      const save = owner.write({ "ui.theme": "dark" });
      const refused = assert.rejects(save, /deadline/);
      await started.promise;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const calls = [];
      const quit = createShutdown({
        device: owner,
        backend: {
          stop: async () => {
            calls.push("backend");
          },
        },
        exit: () => calls.push("exit"),
      });
      const quitting = Promise.all([quit(), quit()]);
      t.mock.timers.tick(DEVICE_DRAIN_MS - 1);
      await nextTurn();
      assert.deepEqual(calls, []);
      t.mock.timers.tick(1);
      await quitting;
      await refused;
      await quit();
      assert.deepEqual(calls, ["backend", "exit"]);
      assert.ok(DEVICE_DRAIN_MS + BACKEND_STOP_MS < Math.min(KILL_AFTER_MS, PACKAGE_EXIT_MS));
      // A restart ignores the private staged file and reads the complete target.
      assert.deepEqual(createDeviceValues(file).read().values, original);
      blocked.resolve();
      await settled.promise;
      await nextTurn();
      assert.deepEqual(calls, ["backend", "exit"]);
      assert.deepEqual(announcements, []);
      assert.deepEqual(owner.read(), { values: original, sequence: 0 });
      assert.deepEqual(
        createDeviceValues(file).read().values,
        stall === "rename" ? { "ui.theme": "dark" } : original,
      );
    },
  );
}
