// What the Electron executable runs: the hidden renderer when the backend starts it with --render-host (export, catalog
// render), a terminal-only backend command (`--help`, `plugins`, `catalog`, `serve`, ...), else the desktop shell.
// One executable serves all three because a packaged Electron runs its own app whatever script it is given.
const { cliPassthroughArgs, hasLeadingSwitch, userArgs } = require("./args.cjs");

const rawArgs = userArgs(process.argv, process.defaultApp);
if (hasLeadingSwitch(rawArgs, "--render-host")) {
  require("./render.cjs");
} else {
  const cliArgs = cliPassthroughArgs(rawArgs);
  if (cliArgs) {
    const { app } = require("electron");
    const { spawnSync } = require("node:child_process");
    const os = require("node:os");
    const { backendExecutable } = require("./backend.cjs");

    // Run synchronously and exit before Electron enters Chromium's main loop so CLI commands work without a display
    // server, GPU, D-Bus, or Chromium user-data directory. Pass our PID so long-running commands (`serve`) stop if the
    // launcher is terminated before `spawnSync` returns.
    const result = spawnSync(backendExecutable(app), cliArgs, {
      stdio: "inherit",
      env: {
        ...process.env,
        AX_DEVIL_ELECTRON: process.execPath,
        AX_DEVIL_DESKTOP: app.getAppPath(),
        AX_DEVIL_LAUNCHER_PID: String(process.pid),
      },
    });
    if (result.error) {
      process.stderr.write(`ax-devil: ${result.error.message}\n`);
      process.exit(1);
    }
    if (result.status !== null) process.exit(result.status);
    process.exit(128 + (os.constants.signals[result.signal] ?? 0));
  } else {
    require("./main.cjs");
  }
}
