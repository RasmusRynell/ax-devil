// Same discovery path as paths::owner_file. Only local launches use this, never remote windows.
const fs = require("node:fs");
const path = require("node:path");

function stateHome() {
  const absolute = (dir) => dir && path.isAbsolute(dir);
  const state = process.env.XDG_STATE_HOME;
  const home = [process.env.HOME, process.env.USERPROFILE].find(absolute);
  if (!absolute(state) && !home) throw new Error("Cannot find the local state folder");
  return absolute(state) ? state : path.join(home, ".local/state");
}

function localState() {
  return path.join(stateHome(), "ax-devil", "local");
}

function ownerFile(origin) {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(origin);
  if (!match) throw new Error("Invalid local backend address");
  return path.join(localState(), `${match[1]}.key`);
}

function localPassword(origin) {
  const key = fs.readFileSync(ownerFile(origin), "utf8");
  if (!/^[a-f0-9]{32}$/.test(key)) throw new Error("Invalid local owner credential");
  return key;
}

function localUrl(origin, backend = origin) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Invalid local page address");
  return `${origin}/#password=${localPassword(backend)}`;
}

// Watchexec replaces the development backend, and therefore its key, on a Rust rebuild.
function onRestart(origin, refresh) {
  fs.watchFile(ownerFile(origin), { interval: 500, persistent: false }, (current) => {
    if (current.isFile()) refresh();
  });
}

module.exports = { localPassword, localState, localUrl, onRestart, ownerFile, stateHome };
