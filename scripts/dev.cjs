const fs = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { observe, spawnOwned: spawn } = require("./child.cjs");
const { BACKEND_STOP_MS } = require("../desktop/child.cjs");
const { localUrl, onRestart, ownerFile } = require("../desktop/local-owner.cjs");
const STARTUP_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 1000;
const TRANSIENT_NET = new Set(["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"]);
const mode = process.argv[2];
const bash = process.env.DEV_BASH || "bash";
const port = process.env.PORT || "7332";
const uiPort = process.env.UI_PORT || "7331";
const origin = `http://127.0.0.1:${port}`;
const ui = `http://127.0.0.1:${uiPort}`;
const children = [];
let desktop;
let stopping = false;
async function stopService({ owned, stdin }) {
  if (process.platform !== "win32") return owned.stop();
  // Watchexec cannot forward SIGINT on Windows. The backend inherits our private pipe and
  // removes its key after flushing workspaces and closing live sources. Then stop the watcher.
  if (stdin && !owned.ended()) {
    stdin.end();
    const key = ownerFile(origin);
    const deadline = Date.now() + BACKEND_STOP_MS;
    while (!owned.ended() && fs.existsSync(key) && Date.now() < deadline) await delay(25);
  }
  owned.signal("SIGKILL");
  return owned.done;
}
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const result of await Promise.allSettled(children.map(stopService))) {
    if (result.status === "rejected") {
      console.error(result.reason);
      code = 1;
    }
  }
  process.exit(code);
}
function start(command, args, env = {}) {
  // A probe that was already awaiting a reply can finish while the other services are stopping.
  if (stopping) return;
  const child = spawn(command, args, {
    stdio: env.AX_DEVIL_EXIT_ON_STDIN_CLOSE ? ["pipe", "inherit", "inherit"] : "inherit",
    // Let the supervisor handle Ctrl+C before stopping its own service trees.
    detached: true,
    windowsHide: true,
    windowsTree: true,
    env: { ...process.env, ...env },
  });
  child.stdin?.on("error", () => {}); // The backend may already have exited when we close its pipe.
  children.push({ owned: observe(child), stdin: child.stdin });
  child.on("error", (error) => {
    console.error(error.message);
    void stop(1);
  });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    // Closing the desktop ends the session. A lost watcher or frontend always breaks it.
    if (child === desktop && code === 0) return void stop();
    console.error(`${command} exited unexpectedly (${signal ?? code}).`);
    void stop(code || 1);
  });
  return child;
}
// npm's Windows pnpm is a shell shim. Let Bash resolve it and pass each argument unchanged.
function pnpm(args, env) {
  if (process.platform === "win32")
    return start(bash, ["-c", 'exec pnpm "$@"', "pnpm", ...args], env);
  return start("pnpm", args, env);
}
async function available(url, startup) {
  try {
    const response = await fetch(`${url}/api/info`, {
      signal: startup ?? AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (startup && !response.ok) return false;
    const data = await response.json();
    if (!data.development)
      throw new Error(
        `A release server is already running at ${url}. Stop it or choose another PORT for development.`,
      );
    if (
      data.app !== "ax-devil" ||
      data.api !== require("../desktop/generated/api-version.json").apiVersion
    )
      throw new Error(`Incompatible app at ${url}`);
    return true;
  } catch (error) {
    const code = error.cause?.code;
    if (code === "ECONNREFUSED" || (startup && (startup.aborted || TRANSIENT_NET.has(code))))
      return false;
    throw error;
  }
}
async function ready(url) {
  // Vite can bind before it can answer. A service we launched has the whole startup budget.
  const startup = AbortSignal.timeout(STARTUP_TIMEOUT_MS);
  while (!startup.aborted) {
    if (await available(url, startup)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Startup timed out: ${url}`);
}
async function main() {
  if (!(await available(origin))) {
    start(
      process.env.WATCHEXEC || ".tools/bin/watchexec", // The Makefile exports the one on PATH, else .tools/.
      [
        "--restart",
        "--stop-signal",
        "SIGINT",
        "--stop-timeout",
        "2s",
        "--watch",
        "src",
        "--watch",
        "crates",
        "--watch",
        "Cargo.toml",
        "--watch",
        "Cargo.lock",
        "--watch",
        "rust-toolchain.toml",
        "--watch",
        "Makefile",
        "--shell=none",
        "--",
        bash,
        "scripts/dev-backend",
      ],
      { PORT: port, AX_DEVIL_EXIT_ON_STDIN_CLOSE: process.platform === "win32" ? "1" : undefined },
    );
    await ready(origin);
  } else console.log(`Reusing backend at ${origin}`);
  if (!(await available(ui))) {
    pnpm(["--dir", "frontend", "dev", "--port", uiPort], { PORT: port });
    await ready(ui);
  } else {
    const response = await fetch(`${ui}/@vite/client`);
    if (!response.ok || !(await response.text()).includes("WebSocket"))
      throw new Error(`UI_PORT is not a Vite development server: ${ui}`);
    const direct = await (await fetch(`${origin}/api/info`)).json();
    const proxied = await (await fetch(`${ui}/api/info`)).json();
    if (direct.pid !== proxied.pid)
      throw new Error("The existing frontend proxies a different backend. Choose another UI_PORT.");
    console.log(`Reusing frontend at ${ui}`);
  }
  if (mode === "web") {
    const showLink = () =>
      console.log(`\nPrivate owner link — do not share.\nWebsite: ${localUrl(ui, origin)}\n`);
    showLink();
    onRestart(origin, showLink);
  }
  if (mode === "desktop") {
    desktop = pnpm(["--dir", "desktop", "start"], {
      PORT: port,
      DESKTOP_DEV_URL: ui,
      ELECTRON_RUN_AS_NODE: undefined,
    });
  } else setInterval(() => {}, 60000);
}
if (require.main === module) {
  process.on("SIGINT", () => stop());
  process.on("SIGTERM", () => stop());
  if (process.platform !== "win32") process.on("SIGHUP", () => stop());
  void main().catch((error) => {
    console.error(error.message);
    void stop(1);
  });
}
module.exports = { STARTUP_TIMEOUT_MS, PROBE_TIMEOUT_MS };
