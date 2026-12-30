const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createBackend, startProcess } = require("./backend.cjs");
const { observe } = require("./child.cjs");

// A stubborn process ignores closed stdin and signals until the test reports its exit.
function fakeProcess({ stubborn = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.stdin = new PassThrough();
  const end = (signal = null) =>
    setImmediate(() => {
      child.exitCode = signal ? null : 0;
      child.signalCode = signal;
      child.stdout.end();
      child.emit("exit", child.exitCode, signal);
      child.emit("close", child.exitCode, signal);
    });
  if (!stubborn) child.stdin.on("finish", end);
  child.kill = (signal) => {
    child.signals.push(signal);
    if (!stubborn) end(signal);
    return true;
  };
  return child;
}

function backendOf(child) {
  return createBackend({
    port: "0",
    executable: "ax-devil",
    spawner: () => child,
    onUnexpectedExit: () => {},
  });
}

void test("stopping while the backend is starting closes its stdin and waits for it to end", async () => {
  const child = fakeProcess();
  const backend = backendOf(child);
  const started = assert.rejects(backend.ensure(), /stopped during startup/);

  await backend.stop();

  assert.deepEqual(child.signals, []);
  assert.equal(child.exitCode, 0, "stop resolves only once the process has ended");
  await started;
});

void test("a backend that never says it is ready is killed when startup times out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeProcess();
  const started = assert.rejects(backendOf(child).ensure(), /timed out/);
  t.mock.timers.tick(10000);
  await started;
  assert.deepEqual(child.signals, ["SIGKILL"]);
});

void test("a backend that is ready is stopped by closing its stdin", async () => {
  const child = fakeProcess();
  const backend = backendOf(child);
  assert.equal(backend.owned(), false);
  const ensured = backend.ensure();
  child.stdout.write("ax-devil: http://127.0.0.1:7330\n");
  assert.equal(await ensured, "http://127.0.0.1:7330");
  assert.equal(backend.owned(), true);

  await backend.stop();

  assert.equal(child.stdin.writableFinished, true);
  assert.equal(child.exitCode, 0);
  assert.deepEqual(child.signals, []);
});

void test("a backend that ignores its closed stdin gets SIGINT, then SIGKILL", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeProcess({ stubborn: true });
  const backend = backendOf(child);
  const ensured = backend.ensure();
  child.stdout.write("ax-devil: http://127.0.0.1:7330\n");
  await ensured;
  const stopped = [backend.stop(), backend.stop()];
  t.mock.timers.tick(3000);
  assert.deepEqual(child.signals, ["SIGINT"]);
  t.mock.timers.tick(3000);
  assert.deepEqual(child.signals, ["SIGINT", "SIGKILL"]);
  child.emit("exit", null, "SIGKILL");
  await Promise.all(stopped);
});

void test("a ready backend's exit is reported once and cleanup never signals it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeProcess();
  const exits = [];
  const pending = startProcess("backend", [], {}, (status) => exits.push(status), {
    spawner: () => child,
  });
  child.stdout.write("ax-devil: http://127.0.0.1:7330\n");
  const served = await pending;
  child.exitCode = 23;
  child.emit("exit", 23, null);
  child.emit("close", 23, null);
  await served.lifecycle.stop();
  t.mock.timers.tick(60000);
  assert.deepEqual(exits, [23]);
  assert.deepEqual(child.signals, []);
});

void test("repeated child stop sends one interrupt and arms one escalation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeProcess({ stubborn: true });
  const owned = observe(child);
  const stops = [owned.stop(), owned.stop()];
  t.mock.timers.tick(3000);
  assert.deepEqual(child.signals, ["SIGINT", "SIGKILL"]);
  child.emit("exit", null, "SIGKILL");
  await Promise.all(stops);
  await owned.stop();
  t.mock.timers.tick(60000);
  assert.deepEqual(child.signals, ["SIGINT", "SIGKILL"]);
});

void test(
  "cleanup after startup exit or spawn failure settles without signalling",
  { timeout: 1000 },
  async () => {
    const early = fakeProcess();
    early.exitCode = 0;
    await observe(early).stop();
    assert.deepEqual(early.signals, []);
    for (const event of ["exit", "error"]) {
      const child = fakeProcess();
      const backend = backendOf(child);
      const started = assert.rejects(backend.ensure());
      child.emit(event, event === "error" ? new Error("spawn failed") : 0);
      if (event === "exit") child.stdout.end();
      await started;
      await backend.stop();
      assert.deepEqual(child.signals, []);
    }
  },
);

void test("startup failure forwards the user-facing reason even when exit precedes the last stdout data", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeProcess();
  const reason = "Invalid storage directory: storage.cache_dir. Change settings.json or CACHE.";
  const starting = backendOf(child).ensure();
  void starting.catch(() => {});
  child.stderr.write("internal diagnostic\n");
  child.exitCode = 1;
  child.emit("exit", 1, null);
  // Buffered output can arrive in a later I/O turn, after the process has exited.
  await nextTurn();
  await nextTurn();
  child.stdout.end(`ax-devil-error: ${JSON.stringify(reason)}\n`);
  child.emit("close", 1, null);
  await assert.rejects(starting, { message: reason });
});

void test(
  "an exit before delayed startup output rejects once without waiting for close",
  { timeout: 1000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const reason of [undefined, "Repair the configuration"]) {
      const child = fakeProcess();
      let unexpected = 0;
      const backend = createBackend({
        port: "0",
        executable: "ax-devil",
        spawner: () => child,
        onUnexpectedExit: () => {
          unexpected += 1;
        },
      });
      const starting = backend.ensure();
      const rejected = assert.rejects(starting, {
        message: reason ?? "Backend stopped during startup",
      });
      child.exitCode = 1;
      child.emit("exit", 1, null);
      await nextTurn();
      child.stdout.write("ax-devil: http://127.0.0.1:7330\n");
      if (reason) child.stdout.write(`ax-devil-error: ${JSON.stringify(reason)}\n`);
      t.mock.timers.tick(1000);
      await rejected;
      child.emit("close", 1, null);
      assert.equal(unexpected, 0, "startup refusal does not also report an unexpected exit");
      await backend.stop();
    }
  },
);
