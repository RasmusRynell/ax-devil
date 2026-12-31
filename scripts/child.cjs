const { spawn, spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");

const { observe } = require("../desktop/child.cjs");

const GONE =
  /(?:the process "\d+" not found|reason: there is no running instance of the task)\.\s*$/i;
const DENIED = /^ERROR:\s+The process with PID (\d+)\b[\s\S]*?\bReason:\s+Access is denied\.\s*$/i;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process still exists (including while elevated or in kernel teardown).
    return error.code !== "ESRCH";
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Stops a Windows process tree via `taskkill /F /T`. A descendant that already began exiting can
 * answer `Access is denied` (`STATUS_PROCESS_IS_TERMINATING`) while `taskkill` walks the tree;
 * retry briefly and confirm every denied PID and the root disappeared before succeeding.
 */
function killWindowsTree(pid, { run = spawnSync, alive = pidAlive, pause = sleepSync } = {}) {
  const runKill = () => {
    const killed = run("taskkill", ["/F", "/T", "/PID", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (killed.error) throw killed.error;
    return killed;
  };
  const parse = (stderr) => {
    const failures = (stderr ?? "")
      .trim()
      .split(/(?=^ERROR:)/im)
      .filter(Boolean);
    if (failures.length === 0) return { unexpected: true, denied: [] };
    const denied = [];
    for (const failure of failures) {
      if (GONE.test(failure)) continue;
      const match = DENIED.exec(failure);
      if (!match) return { unexpected: true, denied };
      denied.push(Number(match[1]));
    }
    return { unexpected: false, denied };
  };

  let killed = runKill();
  if (killed.status === 0) return true;
  let parsed = parse(killed.stderr);
  if (!parsed.unexpected && parsed.denied.length === 0) return false;
  if (parsed.unexpected) throw new Error(`taskkill failed: ${killed.stderr}`);

  let lastDenied = killed.stderr;
  const pending = new Set(parsed.denied);
  const prune = () => {
    for (const deniedPid of pending) {
      if (!alive(deniedPid)) pending.delete(deniedPid);
    }
  };
  for (let attempt = 0; attempt < 20; attempt++) {
    pause(50);
    prune();
    if (alive(pid)) {
      killed = runKill();
      if (killed.status === 0) {
        prune();
        if (pending.size === 0) return true;
        continue;
      }
      parsed = parse(killed.stderr);
      if (parsed.unexpected) throw new Error(`taskkill failed: ${killed.stderr}`);
      if (parsed.denied.length > 0) lastDenied = killed.stderr;
      for (const deniedPid of parsed.denied) pending.add(deniedPid);
    }
    if (!alive(pid) && pending.size === 0) return true;
  }
  throw new Error(`taskkill failed: ${lastDenied}`);
}

/**
 * Spawns through a live POSIX group leader. Only that leader signals its own group; the launcher never signals a
 * numeric group identity. IPC disconnect kills the group if the launcher dies. Windows retains direct child handles.
 */
function spawnOwned(command, args, { windowsTree = false, ...options }) {
  if (process.platform === "win32") {
    const child = spawn(command, args, options);
    // The fixture build and the development services launch grandchildren through shell shims.
    if (windowsTree)
      child.kill = () => {
        if (!child.pid || child.exitCode != null || child.signalCode != null) return false;
        return killWindowsTree(child.pid);
      };
    return child;
  }
  const leader = spawn(
    process.execPath,
    [require.resolve("./group-leader.cjs"), command, ...args],
    {
      ...options,
      detached: true,
      stdio: [
        options.stdio === "inherit" ? "inherit" : "ignore",
        options.stdio === "inherit" ? "inherit" : "pipe",
        options.stdio === "inherit" ? "inherit" : "pipe",
        "ipc",
      ],
    },
  );
  const child = new EventEmitter();
  Object.assign(child, {
    pid: leader.pid,
    stdout: leader.stdout,
    stderr: leader.stderr,
    exitCode: null,
    signalCode: null,
  });
  let status;
  let failure;
  const pending = [];
  const send = (signal) => {
    if (!leader.connected || leader.exitCode !== null || leader.signalCode !== null) return;
    leader.send({ signal }, (error) => {
      if (error && error.code !== "ERR_IPC_CHANNEL_CLOSED") {
        if (leader.connected) leader.disconnect();
        child.emit("error", error);
      }
    });
  };
  child.kill = (signal) => {
    if (status || failure || leader.exitCode !== null || leader.signalCode !== null) return false;
    if (child.ready) send(signal);
    else pending.push(signal);
    return true;
  };
  leader.on("message", (message) => {
    if (message.ready) {
      child.ready = true;
      for (const signal of pending) send(signal);
    } else if (message.error) {
      failure = new Error(message.error);
    } else if (message.exited) {
      status = message;
    }
  });
  leader.once("error", (error) => {
    failure = error;
    child.emit("error", error);
  });
  leader.once("exit", (code, signal) => {
    child.exitCode = status?.code ?? null;
    child.signalCode = status ? status.signal : signal;
    if (failure) child.emit("error", failure);
    else if (!status)
      child.emit(
        "error",
        new Error(
          `Group leader exited before reporting command status (${code ?? signal}); cleanup was not confirmed and descendants may remain`,
        ),
      );
    child.emit("exit", child.exitCode, child.signalCode);
  });
  leader.once("close", () => child.emit("close", child.exitCode, child.signalCode));
  return child;
}
module.exports = { killWindowsTree, observe, spawnOwned };
