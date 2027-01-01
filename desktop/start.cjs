// The packaged desktop executable also serves the hidden renderer, the MCP adapter and backend CLI.
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const { cliPassthroughArgs, hasLeadingSwitch, userArgs } = require("./args.cjs");

// Exit before Chromium enters its main loop so terminal commands work without a display or profile.
function terminal(executable, args, env) {
  const result = spawnSync(executable, args, {
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  if (result.error) {
    process.stderr.write(`ax-devil: ${result.error.message}\n`);
    process.exit(1);
  }
  if (result.status !== null) process.exit(result.status);
  process.exit(128 + (os.constants.signals[result.signal] ?? 0));
}

const rawArgs = userArgs(process.argv, process.defaultApp);
const cliArgs = cliPassthroughArgs(rawArgs);
if (hasLeadingSwitch(rawArgs, "--render-host")) {
  require("./render.cjs");
} else if (cliArgs?.[0] === "mcp") {
  // Use the bundled Node runtime, even when the chat host has no Node installation.
  terminal(process.execPath, [require.resolve("./mcp.cjs"), ...cliArgs.slice(1)], {
    ELECTRON_RUN_AS_NODE: "1",
  });
} else if (cliArgs) {
  const { app } = require("electron");
  const { backendExecutable } = require("./backend.cjs");
  // Pass our PID so long-running commands (serve) stop if the launcher is terminated.
  terminal(backendExecutable(app), cliArgs, {
    AX_DEVIL_ELECTRON: process.execPath,
    AX_DEVIL_DESKTOP: app.getAppPath(),
    AX_DEVIL_LAUNCHER_PID: String(process.pid),
  });
} else {
  require("./main.cjs");
}
