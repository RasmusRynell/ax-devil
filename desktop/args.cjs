// What the command line asks of the shell and what the local backend gets from it.

// The backend's global options that take a value; the command after them is the first argument without a dash.
const GLOBAL_OPTIONS = new Set(["--config", "--cache-dir", "--log-level"]);

// Terminal commands run without opening a desktop window. The shell handles MCP itself.
const CLI_COMMANDS = new Set([
  "skill",
  "list-handlers",
  "mcp",
  "clear-cache",
  "openh264",
  "catalog",
  "plugins",
  "serve",
  "help",
]);

// Flags that make clap print help or version and exit immediately.
const HELP_OR_VERSION = new Set(["-h", "--help", "-V", "--version"]);

// Shell / Chromium switches accepted ahead of a CLI command and stripped before forwarding to the backend.
const SHELL_SWITCHES = new Set(["--no-sandbox"]);

function isShellSwitch(arg) {
  return SHELL_SWITCHES.has(arg) || arg.startsWith("--ozone-platform=");
}

/** Whether `flag` appears in `args` before any `--` operand separator. */
function hasLeadingSwitch(args, flag) {
  const stop = args.indexOf("--");
  const limit = stop < 0 ? args.length : stop;
  return args.slice(0, limit).includes(flag);
}

/**
 * The server the command line opens (`--server URL`) and the `ax-devil://` link it carries, and the arguments left
 * over, which are not the shell's: `{ launch: { server, link }, rest }`. A link wins over `--server`. Throws when `--server`
 * has no address. A leading `app` subcommand (the CLI spelling `ax-devil app --server URL`) is stripped so it opens
 * the shell directly.
 */
function parseLaunch(args) {
  const launch = {};
  const rest = [];
  let commandSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--server") {
      launch.server = args[++i];
      if (!launch.server) throw new Error("--server needs a server address.");
    } else if (arg.startsWith("--server=")) launch.server = arg.slice("--server=".length);
    else if (arg.startsWith("ax-devil://")) launch.link = arg;
    else if (!commandSeen && arg === "app" && !isGlobalValue(args, i)) {
      commandSeen = true;
    } else {
      if (!arg.startsWith("-") && !isGlobalValue(args, i)) commandSeen = true;
      rest.push(arg);
    }
  }
  // A link launch is the system's, which a stray `--server` among its arguments must not redirect.
  if (launch.link) delete launch.server;
  return { launch, rest };
}

/**
 * Arguments for a terminal-only command (`--help`, `--version`, `skill`, `plugins`, `catalog`, `mcp`, `list-handlers`,
 * `clear-cache`, `serve`, or `<subcommand> --help`), or `undefined` when the launch should open the desktop shell.
 * Preserves argument order, unknown flags, and `--` so the backend's clap parser validates them as typed.
 */
function cliPassthroughArgs(args) {
  if (hasLeadingSwitch(args, "--smoke-test") || hasLeadingSwitch(args, "--render-host"))
    return undefined;
  const stop = args.indexOf("--");
  const limit = stop < 0 ? args.length : stop;
  const first = args
    .slice(0, limit)
    .findIndex(
      (arg, i) => !arg.startsWith("-") && !isGlobalValue(args, i) && !arg.startsWith("ax-devil://"),
    );
  const asksHelpOrVersion = args.slice(0, limit).some((arg) => HELP_OR_VERSION.has(arg));
  const isCliCommand = first >= 0 && CLI_COMMANDS.has(args[first]);
  if (!isCliCommand && !asksHelpOrVersion) return undefined;
  // Strip only recognized Chromium/shell switches that appeared ahead of the command (or `--`).
  const prefixEnd = first >= 0 ? first : limit;
  const prefix = args
    .slice(0, prefixEnd)
    .filter((arg, i) => !isShellSwitch(arg) || isGlobalValue(args, i));
  return [...prefix, ...args.slice(prefixEnd)];
}

/**
 * The backend's arguments from the shell's other arguments (the `rest` of [parseLaunch], so that a server address or
 * link is not taken for the command): its global options, then the command (`local --video
 * PATH`) and everything after it. Dashed arguments before the command that are not the backend's, such as
 * `--ozone-platform=x11`, are Chromium's or the shell's own and stay out; put them before the command.
 */
function backendArgs(args) {
  return commandArgs(args) ?? globalArgs(args);
}

/** The backend's global options among `args`. */
function globalArgs(args) {
  const forwarded = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) break;
    if (!GLOBAL_OPTIONS.has(arg.split("=")[0])) continue;
    forwarded.push(arg);
    if (!arg.includes("=") && i + 1 < args.length) forwarded.push(args[++i]);
  }
  return forwarded;
}

/** [backendArgs] when `args` name a command to open something (`local --video PATH`); otherwise undefined. */
function commandArgs(args) {
  const first = args.findIndex((arg, i) => !arg.startsWith("-") && !isGlobalValue(args, i));
  return first < 0 ? undefined : [...globalArgs(args.slice(0, first)), ...args.slice(first)];
}

// Whether `args[i]` is the value of the global option before it, as in `--config a.json`.
function isGlobalValue(args, i) {
  const before = args[i - 1];
  return i > 0 && GLOBAL_OPTIONS.has(before) && !before.includes("=");
}

/** The arguments after the app: `electron . ARGS` in development, `ax-devil ARGS` when packaged. */
function userArgs(argv, defaultApp) {
  return argv.slice(defaultApp ? 2 : 1);
}

/**
 * The arguments a restarted shell starts with: the app (`.` in development), the backend's global options and the
 * shell's own and Chromium's switches. The server address, link and the command with its arguments are dropped,
 * because a restart opens the local backend without content whichever window asked.
 */
function relaunchArgs(argv, defaultApp) {
  const app = defaultApp ? argv.slice(1, 2) : [];
  const args = parseLaunch(userArgs(argv, defaultApp)).rest;
  const kept = [];
  let commandSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) {
      commandSeen = true;
      continue;
    }
    const global = GLOBAL_OPTIONS.has(arg.split("=")[0]);
    // Past the command, only the backend's global options are kept; the rest are the command's.
    if (commandSeen && !global) continue;
    kept.push(arg);
    if (global && !arg.includes("=") && i + 1 < args.length) kept.push(args[++i]);
  }
  return [...app, ...kept];
}

module.exports = {
  backendArgs,
  cliPassthroughArgs,
  commandArgs,
  hasLeadingSwitch,
  parseLaunch,
  relaunchArgs,
  userArgs,
};
