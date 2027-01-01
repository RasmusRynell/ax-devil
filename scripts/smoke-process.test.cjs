const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const events = require("node:events");
const { PassThrough } = require("node:stream");
const {
  platformTests,
  alive,
  waitFor,
  gone,
  holdWhilePresent,
  retainOutput,
  stopFixture,
} = require("./test-platform.cjs");
const { test, posixTest } = platformTests();
const { passed } = require("./smoke-verdict.cjs");
const { supervise } = require("./smoke-process.cjs");
const { killWindowsTree, observe, spawnOwned } = require("./child.cjs");

const bounded = (promise) =>
  Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error("probe timed out")), 3000);
      t.unref();
    }),
  ]);
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = events.once(child, "exit");
  child.kill("SIGKILL");
  await bounded(exited);
}

function audit(folder, crashLeaderWith) {
  const log = path.join(folder, "signals");
  const preload = path.join(folder, "audit.cjs");
  fs.writeFileSync(
    preload,
    `
    const fs = require('node:fs');
    const info = ${JSON.stringify(crashLeaderWith)};
    // Let the fixture's leader exit itself once its command has published both IDs.
    if (info && process.send) setInterval(() => {
      if (fs.existsSync(info) && JSON.parse(fs.readFileSync(info, "utf8")).leader === process.pid)
        process.exit(1);
    }, 10).unref();
    const kill = process.kill.bind(process);
    const log = (target, signal) => fs.appendFileSync(${JSON.stringify(log)}, \`\${JSON.stringify({ target, signal, caller: process.pid })}\\n\`);
    process.kill = (target, signal) => {
      if (signal !== 0) log(target, signal);
      // Only a live group leader may signal its own group. Block unsafe attempts before the OS sees them.
      if (target <= 0 && target !== -process.pid) return false;
      return kill(target, signal);
    };
    const proto = require('node:child_process').ChildProcess.prototype;
    const childKill = proto.kill;
    proto.kill = function(signal) { log(this.pid, signal); return childKill.call(this, signal); };
  `,
  );
  return {
    env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}` },
    read: () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
}
function assertSafe(signals) {
  for (const entry of signals) {
    if (entry.target <= 0)
      assert.equal(
        entry.target,
        -entry.caller,
        `group signal must originate from its live leader: ${JSON.stringify(entry)}`,
      );
  }
}
void posixTest(
  "the launcher requires both PASS and a clean exit and never signals a retired group",
  { timeout: 10000 },
  async () => {
    for (const [reported, code, expected] of [
      [true, 0, 0],
      [true, 23, 1],
      [false, 0, 1],
    ]) {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-audit-"));
      const signals = audit(folder);
      const launcher = spawn(
        process.execPath,
        [
          require.resolve("./smoke-process.cjs"),
          "2",
          path.join(folder, "result"),
          "normal-completion",
          process.execPath,
          "-e",
          `if (${reported}) require("node:fs").writeFileSync(process.env.AX_DEVIL_SMOKE_RESULT, "PASS");
           process.exitCode = ${code};`,
        ],
        { env: signals.env, stdio: ["ignore", "ignore", "pipe"] },
      );
      try {
        let diagnostic = "";
        launcher.stderr.on("data", (chunk) => {
          diagnostic = `${diagnostic}${chunk}`;
        });
        const outcome = await bounded(events.once(launcher, "close"));
        assert.deepEqual(outcome, [expected, null], diagnostic);
        if (code !== 0) assert.match(diagnostic, /exit 23 after PASS/);
        const entries = signals.read();
        assert.ok(
          entries.some((entry) => entry.target < 0),
          "the audit must see group cleanup",
        );
        assertSafe(entries);
      } finally {
        await stopChild(launcher);
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  },
);

for (const escaped of [false, true])
  void posixTest(
    `wrapper exit with ${escaped ? "own-session" : "same-group"} survivor`,
    { timeout: 5000 },
    async () => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-owner-"));
      const result = path.join(folder, "result");
      const pidFile = path.join(folder, "pid");
      const signals = audit(folder);
      let wrapper;
      try {
        const outcome = await bounded(
          supervise(
            process.execPath,
            [
              "-e",
              `${retainOutput(pidFile, escaped)}
               require("node:fs").writeFileSync(process.env.AX_DEVIL_SMOKE_RESULT, "PASS");`,
            ],
            result,
            {
              group: "survivor-probe",
              limitMs: 2500,
              exitGraceMs: 100,
              spawner(command, args, options) {
                wrapper = spawnOwned(command, args, {
                  ...options,
                  env: { ...options.env, NODE_OPTIONS: signals.env.NODE_OPTIONS },
                });
                return wrapper;
              },
            },
          ),
        );
        const descendant = Number(fs.readFileSync(pidFile, "utf8"));
        assertSafe(signals.read());
        if (escaped) {
          assert.equal(outcome.ok, false);
          assert.match(outcome.reason, /survivor-probe.*escaped-session survivor/);
          assert.equal(alive(descendant), true);
        } else {
          assert.equal(outcome.ok, true, outcome.reason);
          await gone(descendant);
        }
      } finally {
        await stopChild(wrapper);
        await stopFixture(pidFile);
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );

void posixTest(
  "command signals are preserved and stubborn commands escalate through a live leader",
  { timeout: 10000 },
  async () => {
    for (const mode of ["signal", "escalation"]) {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "leader-status-"));
      const signals = audit(folder);
      let child;
      try {
        const ready = path.join(folder, "ready");
        child = spawnOwned(
          process.execPath,
          [
            "-e",
            mode === "signal"
              ? "process.kill(process.pid, 'SIGTERM')"
              : `process.on("SIGINT", () => {}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready"); setTimeout(() => {}, 10000)`,
          ],
          { env: signals.env, stdio: "pipe" },
        );
        const done = bounded(events.once(child, "exit"));
        if (mode === "escalation") {
          const owner = observe(child, { graceMs: 20 });
          await waitFor(() => fs.existsSync(ready));
          await owner.stop();
        }
        const [code, signal] = await done;
        assert.equal(code, null);
        assert.equal(signal, mode === "signal" ? "SIGTERM" : "SIGKILL");
        assertSafe(signals.read());
      } finally {
        await stopChild(child);
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  },
);

function heldCommand(info) {
  return `
    const fs = require("node:fs");
    const pending = ${JSON.stringify(`${info}.tmp`)};
    fs.writeFileSync(pending, JSON.stringify({ leader: process.ppid, command: process.pid }));
    fs.renameSync(pending, ${JSON.stringify(info)});
    ${holdWhilePresent(info)}
  `;
}

void posixTest(
  "launcher death disconnects IPC and removes the leader and its command",
  { timeout: 5000 },
  async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "leader-orphan-"));
    const signals = audit(folder);
    const info = path.join(folder, "info");
    let launcher;
    let ids;
    try {
      launcher = spawn(
        process.execPath,
        [
          "-e",
          `
      const { spawnOwned } = require(${JSON.stringify(require.resolve("./child.cjs"))});
      const child = spawnOwned(process.execPath, ['-e', ${JSON.stringify(heldCommand(info))}], { env: process.env, stdio: 'pipe' });
      child.on('error', () => {});
    `,
        ],
        { env: signals.env, stdio: "ignore" },
      );
      await waitFor(() => fs.existsSync(info));
      ids = JSON.parse(fs.readFileSync(info, "utf8"));
      const exited = events.once(launcher, "exit");
      launcher.kill("SIGKILL");
      await bounded(exited);
      await gone(ids.leader);
      await gone(ids.command);
      assertSafe(signals.read());
    } finally {
      await stopChild(launcher);
      fs.rmSync(info, { force: true });
      if (ids) await Promise.all(Object.values(ids).map(gone));
      fs.rmSync(folder, { recursive: true, force: true });
    }
  },
);

void posixTest(
  "unexpected leader death fails and closes retained output without signalling its retired group",
  { timeout: 5000 },
  async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "leader-failure-"));
    const info = path.join(folder, "info");
    const signals = audit(folder, info);
    let launcher;
    let ids;
    try {
      launcher = spawn(
        process.execPath,
        [
          require.resolve("./smoke-process.cjs"),
          "2",
          path.join(folder, "result"),
          "owner-failure",
          process.execPath,
          "-e",
          heldCommand(info),
        ],
        { env: signals.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const exited = events.once(launcher, "close");
      let output = "";
      launcher.stdout.on("data", (chunk) => {
        output = `${output}${chunk}`;
      });
      launcher.stderr.on("data", (chunk) => {
        output = `${output}${chunk}`;
      });
      await waitFor(() => fs.existsSync(info));
      ids = JSON.parse(fs.readFileSync(info, "utf8"));
      assert.deepEqual(await bounded(exited), [1, null], output);
      assert.match(output, /cleanup was not confirmed and descendants may remain/);
      assert.equal(alive(ids.command), true);
      assert.deepEqual(signals.read(), [], "a dead leader's numeric group is never targeted");
    } finally {
      await stopChild(launcher);
      fs.rmSync(info, { force: true });
      if (ids) await Promise.all(Object.values(ids).map(gone));
      fs.rmSync(folder, { recursive: true, force: true });
    }
  },
);

function fake() {
  const child = new events.EventEmitter();
  Object.assign(child, {
    pid: 123,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  child.end = () => {
    child.exitCode = 0;
    child.emit("exit", 0);
    child.emit("close", 0);
  };
  return child;
}
void test(
  "deadline and forced shutdown fail even with PASS and exit zero",
  { timeout: 3000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-deadline-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    for (const reported of [false, true]) {
      const result = path.join(folder, reported ? "early" : "late");
      const child = fake();
      const signals = [];
      child.kill = (signal) => {
        signals.push(signal);
        if (signal === "SIGTERM") {
          if (!reported) fs.writeFileSync(result, "PASS");
          child.end();
        }
      };
      const verdict = supervise("fake", [], result, {
        limitMs: reported ? 60000 : 50,
        spawner: () => child,
      });
      if (reported) fs.writeFileSync(result, "PASS");
      t.mock.timers.tick(1000);
      t.mock.timers.tick(20000);
      const outcome = await verdict;
      assert.equal(outcome.ok, false);
      if (reported) assert.match(outcome.reason, /forced stopping/);
      assert.deepEqual(signals, ["SIGTERM"]);
    }
  },
);
void test("missing executable fails without waiting for pipes", { timeout: 3000 }, async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "missing-smoke-"));
  try {
    const result = await supervise(
      path.join(folder, "missing-command"),
      [],
      path.join(folder, "result"),
      { limitMs: 1000 },
    );
    assert.equal(result.ok, false);
    assert.match(result.reason, /ENOENT/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

void test("verdict requires PASS and neither expired nor stopped on every platform", {}, () => {
  assert.equal(passed({ expired: false, stopped: false, verdict: "PASS" }), true);
  assert.equal(passed({ expired: true, stopped: false, verdict: "PASS" }), false);
  assert.equal(passed({ expired: false, stopped: true, verdict: "PASS" }), false);
  assert.equal(passed({ expired: false, stopped: false, verdict: "" }), false);
});

void posixTest(
  "a native smoke profile disables startup discovery and clears camera defaults",
  {},
  (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "packaged-profile-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const probe = spawnSync(
      "bash",
      [
        "-euc",
        `
      source scripts/smoke-group.sh
      os=mac; profiles="$1"; logs="$1"; run=(unused); flags=(--smoke-test)
      export AX_DEVIL_TARGET_ADDR=fixture AX_DEVIL_MQTT_BROKER_ADDR=fixture
      node() {
        [[ "$XDG_CONFIG_HOME" == "$logs/"* ]] || return 1
        [[ -z \${AX_DEVIL_TARGET_ADDR:-} && -z \${AX_DEVIL_MQTT_BROKER_ADDR:-} ]] || return 1
        cat "$XDG_CONFIG_HOME/ax-devil/settings.json"
      }
      run_group probe live 1
      # A failed profile setup must not launch again under the previous group's home.
      profiles="$1/missing"
      if run_group broken live 1; then exit 1; fi
      `,
        "probe",
        folder,
      ],
      { timeout: 3000, encoding: "utf8", cwd: path.join(__dirname, "..") },
    );
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(JSON.parse(probe.stdout).settings["scan.on_startup"], false);
  },
);

for (const mapping of ["4000000000", "missing", "invalid"])
  void posixTest(
    `Bash rejects a stalled PASS with Windows PID mapping ${mapping}`,
    { timeout: 5000 },
    (t) => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "packaged-predicate-"));
      t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
      const probe = spawnSync(
        "bash",
        [
          "-c",
          `
      source scripts/smoke-group.sh || exit 2
      os=win; stop_seconds=0; logs="$1"; mapping="$2"; flags=(); run=(fixture)
      native() { echo "$1"; }; fresh_home() { :; }
      sleep() { /bin/sleep 0.02; }
      fixture() {
        echo PASS > "$AX_DEVIL_SMOKE_RESULT"
        local deadline=$((SECONDS + 3))
        while [[ ! -e "$logs/release" && $SECONDS -lt $deadline ]]; do sleep; done
        [[ -e "$logs/release" ]]
      }
      winpid() { [[ $1 == "$pid" && $mapping != missing ]] && echo "$mapping"; }
      taskkill() { printf '%s\\n' "$@" >> "$logs/calls"; }
      run_group probe probe 100
      result=$?
      : > "$logs/release"
      wait "$pid" || exit 2
      exit "$result"
    `,
          "probe",
          folder,
          mapping,
        ],
        { timeout: 3000, encoding: "utf8", cwd: path.join(__dirname, "..") },
      );
      assert.equal(probe.status, 1, `${probe.stdout}${probe.stderr}`);
      const calls = path.join(folder, "calls");
      if (mapping === "4000000000") {
        assert.match(probe.stdout, /required forced stopping/);
        assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n"), [
          "//F",
          "//T",
          "//PID",
          mapping,
        ]);
      } else {
        assert.match(probe.stdout, /cleanup could not be confirmed/);
        assert.equal(fs.existsSync(calls), false, "an MSYS job ID must never reach taskkill");
      }
    },
  );

void test("Windows tree kill tolerates exiting descendants and rejects unkillable ones", {}, () => {
  const denied =
    "ERROR: The process with PID 4368 (child process of PID 7920) could not be terminated.\r\nReason: Access is denied.\r\n";
  const gone = 'ERROR: The process "7920" not found.\r\n';
  const pause = () => {};

  assert.equal(
    killWindowsTree(7920, {
      run: () => ({ status: 128, stderr: gone }),
      alive: () => false,
      pause,
    }),
    false,
    "already-gone root returns false",
  );

  // A descendant mid-teardown answers Access is denied once, then disappears.
  let checks = 0;
  assert.equal(
    killWindowsTree(7920, {
      run: () => ({ status: 1, stderr: denied }),
      alive: (pid) => (pid === 4368 ? ++checks < 2 : false),
      pause,
    }),
    true,
    "exiting descendant that disappears within the grace window succeeds",
  );

  // A genuinely unkillable process stays alive and must still fail loudly.
  assert.throws(
    () =>
      killWindowsTree(7920, {
        run: () => ({ status: 1, stderr: denied }),
        alive: (pid) => pid === 4368,
        pause,
      }),
    /taskkill failed:[\s\S]*Access is denied/,
  );

  // An empty or unrecognized stderr must never be mistaken for an already-gone process.
  assert.throws(
    () =>
      killWindowsTree(7920, {
        run: () => ({ status: 1, stderr: "" }),
        alive: () => false,
        pause,
      }),
    /taskkill failed:/,
  );
});
