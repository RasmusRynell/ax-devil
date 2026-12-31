const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  backendArgs,
  cliPassthroughArgs,
  hasLeadingSwitch,
  parseLaunch,
  relaunchArgs,
  userArgs,
} = require("./args.cjs");

void test("the command and its options go to the backend, the shell's and Chromium's switches do not", () => {
  const argv = ["electron", ".", "--ozone-platform=x11", "--smoke-test", "--log-level", "DEBUG"];
  assert.deepEqual(backendArgs(userArgs(argv, true)), ["--log-level", "DEBUG"]);
  assert.deepEqual(
    backendArgs(["--config=a.json", "--no-sandbox", "local", "--video", "a b.mp4"]),
    ["--config=a.json", "local", "--video", "a b.mp4"],
  );
  assert.deepEqual(userArgs(["ax-devil", "local", "--video", "x.mp4"], false), [
    "local",
    "--video",
    "x.mp4",
  ]);
});

void test("a server address or link opens a window and is not taken for the backend's command", () => {
  const argv = userArgs(
    ["electron", ".", "--server", "http://nas:7340", "--log-level=DEBUG"],
    true,
  );
  const { launch, rest } = parseLaunch(argv);
  assert.deepEqual(launch, { server: "http://nas:7340" });
  assert.deepEqual(backendArgs(rest), ["--log-level=DEBUG"]);

  const linked = parseLaunch([
    "ax-devil://open?url=http%3A%2F%2Fnas%3A7340",
    "local",
    "--video",
    "a.mp4",
  ]);
  assert.deepEqual(linked.launch, { link: "ax-devil://open?url=http%3A%2F%2Fnas%3A7340" });
  assert.deepEqual(backendArgs(linked.rest), ["local", "--video", "a.mp4"]);
  assert.deepEqual(parseLaunch(["--server=http://nas"]).launch, { server: "http://nas" });
  assert.throws(() => parseLaunch(["--server"]), /needs a server address/);
  // A link the system delivered is not redirected by an argument that came along with it.
  assert.deepEqual(parseLaunch(["ax-devil://open", "--server=http://evil"]).launch, {
    link: "ax-devil://open",
  });
});

void test("a restart keeps the global options and switches but not the server, link or intake command", () => {
  const argv = [
    "electron",
    ".",
    "--ozone-platform=x11",
    "--server",
    "http://nas:7340",
    "--config=a.json",
    "local",
    "--video",
    "recording.mp4",
    "--cache-dir",
    "/c",
  ];
  assert.deepEqual(relaunchArgs(argv, true), [
    ".",
    "--ozone-platform=x11",
    "--config=a.json",
    "--cache-dir",
    "/c",
  ]);
  assert.deepEqual(
    relaunchArgs(
      ["ax-devil", "ax-devil://open?url=x", "--log-level=DEBUG", "open", "a.ax-devil.workspace"],
      false,
    ),
    ["--log-level=DEBUG"],
  );
});

void test("terminal-only CLI commands and help/version pass straight to the backend, GUI launches do not", () => {
  assert.deepEqual(cliPassthroughArgs(["--help"]), ["--help"]);
  assert.deepEqual(cliPassthroughArgs(["--no-sandbox", "skill"]), ["skill"]);
  const guide = ["mcp", "show_setting", "Agent speed"];
  assert.deepEqual(cliPassthroughArgs(["--no-sandbox", ...guide]), guide);
  assert.deepEqual(cliPassthroughArgs(["--no-sandbox", "-V"]), ["-V"]);
  assert.deepEqual(cliPassthroughArgs(["--config", "a.json", "plugins", "list"]), [
    "--config",
    "a.json",
    "plugins",
    "list",
  ]);
  assert.deepEqual(cliPassthroughArgs(["playlist", "--help"]), ["playlist", "--help"]);
  assert.deepEqual(cliPassthroughArgs(["serve", "--bind", "0.0.0.0"]), [
    "serve",
    "--bind",
    "0.0.0.0",
  ]);
  assert.equal(cliPassthroughArgs([]), undefined);
  assert.equal(cliPassthroughArgs(["playlist", "mot_challenge", "/data"]), undefined);
  assert.equal(cliPassthroughArgs(["--server", "http://nas:7340"]), undefined);
  assert.equal(cliPassthroughArgs(["--smoke-test", "--help"]), undefined);
  // Argument order, unknown flags, and `--` stay intact so clap validates them instead of running a subcommand.
  assert.deepEqual(cliPassthroughArgs(["--version", "clear-cache", "--force"]), [
    "--version",
    "clear-cache",
    "--force",
  ]);
  assert.deepEqual(cliPassthroughArgs(["--bogus", "list-handlers"]), ["--bogus", "list-handlers"]);
  assert.equal(cliPassthroughArgs(["--", "list-handlers"]), undefined);
  assert.equal(
    hasLeadingSwitch(["plugins", "install", "--", "--render-host"], "--render-host"),
    false,
  );
  assert.equal(
    hasLeadingSwitch(["--render-host", "--ozone-platform=headless"], "--render-host"),
    true,
  );
});

void test("the `app` subcommand opens the shell directly instead of passing `app` to the backend", () => {
  const { launch, rest } = parseLaunch(["app", "--server", "http://nas:7340"]);
  assert.deepEqual(launch, { server: "http://nas:7340" });
  assert.deepEqual(backendArgs(rest), []);
  assert.deepEqual(cliPassthroughArgs(["app", "--help"]), ["app", "--help"]);
});
