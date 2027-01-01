const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createDeviceValues } = require("./device.cjs");

void test("a device save retains malformed neighboring preferences and existing file permissions", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ax-device-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, "device.json");
  const original = { "ui.theme": { name: "dark" }, "ui.text_size": "wrong" };
  fs.writeFileSync(file, JSON.stringify(original));
  if (process.platform !== "win32") fs.chmodSync(file, 0o640);
  const device = createDeviceValues(file);
  await device.write({ ["ui.text_size"]: "large" });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    ...original,
    "ui.text_size": "large",
  });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  await device.write({ ["ui.theme"]: "dark" });
  assert.equal(createDeviceValues(file).read().values["ui.theme"], "dark");
});

void test("new device settings stay private and non-regular targets are refused", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ax-device-safe-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, "device.json");
  const device = createDeviceValues(file);
  await device.write({ ["ui.theme"]: "dark" });
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    await device.write({ ["ui.text_size"]: "large" });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.unlinkSync(file);
    const linked = path.join(folder, "unrelated.json");
    fs.writeFileSync(linked, "untouched", { mode: 0o600 });
    fs.symlinkSync(linked, file);
    await assert.rejects(device.write({ ["ui.theme"]: "light" }), /regular file/);
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(linked, "utf8"), "untouched");
    assert.equal(fs.statSync(linked).mode & 0o777, 0o600);
    fs.unlinkSync(file);
  } else fs.unlinkSync(file);
  fs.mkdirSync(file);
  await assert.rejects(device.write({ ["ui.theme"]: "light" }), /regular file/);
  assert.equal(fs.lstatSync(file).isDirectory(), true);
  if (process.platform !== "win32") {
    fs.rmdirSync(file);
    execFileSync("mkfifo", [file]);
    // A synchronous read of the FIFO would block the test runner's timeout too.
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";
         import device from "./device.cjs";
         const owner = device.createDeviceValues(process.argv[1]);
         await assert.rejects(owner.write({ "ui.theme": "light" }), /regular file/);`,
        file,
      ],
      { cwd: __dirname, timeout: 3000, killSignal: "SIGKILL" },
    );
    assert.equal(fs.lstatSync(file).isFIFO(), true);
  }
});

void test("a failed device replacement reports its reason, removes its temporary file and keeps the prior state", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ax-device-failure-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, "device.json");
  fs.writeFileSync(file, JSON.stringify({ "ui.theme": "dark" }), { mode: 0o600 });
  const device = createDeviceValues(file);
  const announcements = [];
  device.subscribe((snapshot) => announcements.push(snapshot));
  t.mock.method(fs.promises, "rename", () => {
    throw new Error("replacement refused");
  });
  await assert.rejects(device.write({ ["ui.theme"]: "light" }), /replacement refused/);
  assert.deepEqual(fs.readdirSync(folder), ["device.json"]);
  assert.deepEqual(device.read(), { values: { "ui.theme": "dark" }, sequence: 0 });
  assert.deepEqual(announcements, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), device.read().values);
});

void test(
  "overlapping Device batches persist in arrival order, and quit drains the owner",
  { timeout: 5000 },
  async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ax-device-order-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const file = path.join(folder, "device.json");
    fs.writeFileSync(file, JSON.stringify({ "ui.theme": "auto" }), { mode: 0o600 });
    const device = createDeviceValues(file);
    const blocked = Promise.withResolvers();
    const started = Promise.withResolvers();
    const rename = fs.promises.rename;
    let writes = 0;
    t.mock.method(fs.promises, "rename", async (...args) => {
      if (++writes === 2) {
        started.resolve();
        await blocked.promise;
      }
      return rename(...args);
    });
    const announcements = [];
    device.subscribe((snapshot) => announcements.push(snapshot));
    const first = device.write({ "ui.theme": "dark" }, "first-batch");
    const second = device.write({ "ui.text_size": "large" }, "second-batch");
    assert.deepEqual(device.read().values, { "ui.theme": "auto" });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let closed = false;
    const drained = device.close().then(() => {
      closed = true;
    });
    await started.promise;
    try {
      await assert.rejects(device.write({ "ui.theme": "light" }), /closing/);
      assert.equal(closed, false, "quit must wait for the second batch");
      assert.deepEqual(device.read().values, { "ui.theme": "dark" });
    } finally {
      blocked.resolve();
    }
    await drained;
    const expected = { "ui.theme": "dark", "ui.text_size": "large" };
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), expected);
    assert.deepEqual(device.read().values, expected);
    assert.deepEqual(
      announcements.map(({ batch }) => batch),
      ["first-batch", "second-batch"],
    );
    await Promise.all([first, second]);
  },
);
