const assert = require("node:assert/strict");
const fs = require("node:fs");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { after, beforeEach, test } = require("node:test");

// window.cjs takes Electron's main-process modules at load time, which a plain Node test does not have. They are
// replaced only while the module loads; the dialog stubs below are changed per test.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ax-devil-workspace-dialogs-"));
const home = path.join(root, "home");
const origin = "http://127.0.0.1:7331";
const handlers = new Map();
const calls = { opens: [], saves: [], messages: [], folders: [] };
let picked;
let opened;
let answer;

class FakeWebContents extends EventEmitter {
  session = {
    setPermissionRequestHandler(handler) {
      this.request = handler;
    },
    setPermissionCheckHandler(handler) {
      this.check = handler;
    },
  };
  setWindowOpenHandler() {}
  setZoomLevel() {}
  getZoomLevel() {
    return 0;
  }
  send() {}
}

class FakeBrowserWindow extends EventEmitter {
  static windows = [];

  static getAllWindows() {
    return this.windows;
  }

  static fromWebContents(contents) {
    return FakeBrowserWindow.windows.find((window) => window.webContents === contents) ?? null;
  }

  constructor() {
    super();
    this.webContents = new FakeWebContents();
    FakeBrowserWindow.windows.push(this);
  }

  loadURL() {
    return Promise.resolve();
  }

  isMaximized() {
    return false;
  }

  destroy() {}
}

const electron = {
  app: { getPath: () => home, getVersion: () => "0.0.0" },
  BrowserWindow: FakeBrowserWindow,
  dialog: {
    showOpenDialog: async (_window, options) => {
      calls.opens.push(options);
      return opened;
    },
    showSaveDialog: async (_window, options) => {
      calls.saves.push(options);
      return picked;
    },
    showMessageBox: async (_window, options) => {
      calls.messages.push(options);
      return { response: answer };
    },
  },
  ipcMain: {
    on: (channel, listener) => handlers.set(channel, listener),
    handle: (channel, listener) => handlers.set(channel, listener),
  },
  shell: {
    openPath: async (folder) => {
      calls.folders.push(folder);
      return "";
    },
  },
};

function withFakeElectron(load) {
  const original = Module._load;
  Module._load = function (request, ...rest) {
    return request === "electron" ? electron : original.apply(this, [request, ...rest]);
  };
  try {
    return load();
  } finally {
    Module._load = original;
  }
}

const { installIpc, openWindow } = withFakeElectron(() => require("./window.cjs"));
let restarts = 0;
installIpc({
  device: require("./device.cjs").createDeviceValues(path.join(root, "device.json")),
  connect: () => {},
  disconnect: () => {},
  restart: () => restarts++,
});

async function pageContents(options = {}) {
  const window = await openWindow(origin, options);
  window.webContents.mainFrame = { origin };
  return window.webContents;
}

function save(contents, name, currentPath) {
  const event = { sender: contents, senderFrame: contents.mainFrame };
  return handlers.get("workspace:pick-save")(event, name, currentPath);
}

function exportTo(contents, name, extension, folder) {
  const event = { sender: contents, senderFrame: contents.mainFrame };
  return handlers.get("export:pick-file")(event, name, extension, folder);
}

function open(contents) {
  const event = { sender: contents, senderFrame: contents.mainFrame };
  return handlers.get("workspace:pick-open")(event);
}

beforeEach(() => {
  calls.opens = [];
  calls.saves = [];
  calls.messages = [];
  calls.folders = [];
  picked = { canceled: true, filePaths: [] };
  opened = { canceled: true, filePaths: [] };
  answer = 1;
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

void test("the chosen name gets the workspace suffix unless it already has it; a cancelled dialog gives null", async () => {
  const page = await pageContents();
  picked = { canceled: false, filePath: path.join(root, "clip") };
  assert.equal(await save(page, "Untitled"), path.join(root, "clip.ax-devil.workspace"));
  assert.deepEqual(calls.saves.at(-1).filters, [
    { name: "Workspaces (*.ax-devil.workspace)", extensions: ["ax-devil.workspace"] },
  ]);
  picked = { canceled: false, filePath: path.join(root, "kept.ax-devil.workspace") };
  assert.equal(await save(page, "Untitled"), path.join(root, "kept.ax-devil.workspace"));
  picked = { canceled: true, filePaths: [] };
  assert.equal(await save(page, "Untitled"), null);
  assert.deepEqual(calls.messages, []);
  picked = { canceled: false, filePath: path.join(root, "clip") };
  assert.equal(await exportTo(page, "v.mp4", "mp4"), path.join(root, "clip.mp4"));
  picked = { canceled: false, filePath: path.join(root, "kept.PNG") };
  assert.equal(await exportTo(page, "v.png", "png"), path.join(root, "kept.PNG"));
  assert.deepEqual(calls.saves.at(-1).filters, [{ name: "PNG Image", extensions: ["png"] }]);
  picked = { canceled: true, filePaths: [] };
  assert.equal(await exportTo(page, "v.mp4", "mp4"), null);
  assert.equal(await open(page), null);
  assert.deepEqual(
    calls.opens.map((options) => options.filters[0].extensions),
    [["workspace"]],
  );
});

void test("the suggested name becomes one file name in the home folder, unless the workspace has a file", async () => {
  const page = await pageContents();
  await save(page, "a/b\\c\u0001d");
  await save(page, "...");
  await save(page, "Untitled", path.join(root, "current.ax-devil.workspace"));
  assert.deepEqual(
    calls.saves.map((options) => options.defaultPath),
    [
      path.join(home, "a-b-c-d.ax-devil.workspace"),
      path.join(home, "-.ax-devil.workspace"),
      path.join(root, "current.ax-devil.workspace"),
    ],
  );
  await exportTo(page, "v.mp4", "mp4");
  assert.ok(
    calls.saves.every((options) => options.properties.includes("showOverwriteConfirmation")),
  );
});

void test("an appended name that exists asks before it is replaced; Cancel returns null", async () => {
  const page = await pageContents();
  fs.writeFileSync(path.join(root, "taken.ax-devil.workspace"), "{}");
  picked = { canceled: false, filePath: path.join(root, "taken") };
  assert.equal(await save(page, "taken"), null);
  assert.deepEqual(
    calls.messages.map((options) => options.message),
    ["Replace taken.ax-devil.workspace?"],
  );
  answer = 0;
  assert.equal(await save(page, "taken"), path.join(root, "taken.ax-devil.workspace"));
  assert.equal(calls.messages.length, 2);
  fs.writeFileSync(path.join(root, "taken.mp4"), "");
  picked = { canceled: false, filePath: path.join(root, "taken") };
  answer = 1;
  assert.equal(await exportTo(page, "taken.mp4", "mp4"), null);
  assert.equal(calls.messages.at(-1).message, "Replace taken.mp4?");
});

void test("a chosen name that already has the suffix is not asked about, and a free name is not either", async () => {
  const page = await pageContents();
  fs.writeFileSync(path.join(root, "taken.ax-devil.workspace"), "{}");
  picked = { canceled: false, filePath: path.join(root, "taken.ax-devil.workspace") };
  assert.equal(await save(page, "taken"), path.join(root, "taken.ax-devil.workspace"));
  picked = { canceled: false, filePath: path.join(root, "free") };
  assert.equal(await save(page, "free"), path.join(root, "free.ax-devil.workspace"));
  assert.deepEqual(calls.messages, []);
});

void test("the file dialog takes one video or overlay file, filtered as asked, and gives null when cancelled", async () => {
  const page = await pageContents();
  const event = { sender: page, senderFrame: page.mainFrame };
  const pick = handlers.get("workspace:pick-file");
  assert.equal(await pick(event, "video"), null);
  assert.equal(await pick(event, "overlay", [".json", ".tar.gz"]), null);
  assert.equal(await pick(event, "overlay", []), null);
  assert.deepEqual(
    calls.opens.map(({ title, properties, filters }) => ({ title, properties, filters })),
    [
      {
        title: "Select Video File",
        properties: ["openFile"],
        filters: [
          {
            name: "Video Files (*.mp4 *.avi *.mkv *.mov)",
            extensions: ["mp4", "avi", "mkv", "mov"],
          },
          { name: "All Files (*)", extensions: ["*"] },
        ],
      },
      {
        title: "Select Overlay File",
        properties: ["openFile"],
        filters: [
          { name: "Data Files (*.json *.tar.gz)", extensions: ["json", "tar.gz"] },
          { name: "All Files (*)", extensions: ["*"] },
        ],
      },
      {
        title: "Select Overlay File",
        properties: ["openFile"],
        filters: [{ name: "All Files (*)", extensions: ["*"] }],
      },
    ],
  );
  // A suffix a native filter cannot state is left out, whatever it holds; it never fails the request.
  assert.equal(await pick(event, "overlay", [".json~", ".データ", ".﻿json", ".json"]), null);
  assert.deepEqual(calls.opens.at(-1).filters, [
    { name: "Data Files (*.json)", extensions: ["json"] },
    { name: "All Files (*)", extensions: ["*"] },
  ]);
  assert.equal(await pick(event, "overlay", [".データ"]), null);
  assert.deepEqual(calls.opens.at(-1).filters, [{ name: "All Files (*)", extensions: ["*"] }]);
  opened = { canceled: false, filePaths: ["/data/a.json"] };
  assert.equal(await pick(event, "overlay", [".json"]), "/data/a.json");
  await assert.rejects(async () => pick(event, "audio"), /video or overlay/);
  await assert.rejects(async () => pick(event, "overlay", [".json", 7]), /extensions/);
  await assert.rejects(async () => pick(event, "overlay"), /extensions/);
});

void test("the folder dialog is titled with what is chosen, and only a text title is taken", async () => {
  const page = await pageContents();
  const event = { sender: page, senderFrame: page.mainFrame };
  const pick = handlers.get("settings:pick-folder");
  assert.equal(await pick(event, "Cache folder"), null);
  assert.equal(calls.opens[0].title, "Cache folder");
  assert.deepEqual(calls.opens[0].properties, ["openDirectory"]);
  await assert.rejects(async () => pick(event, 7), /Expected a title/);
});

void test("the logs folder opens for the backend's one log file name, and nothing else", async () => {
  const page = await pageContents();
  const event = { sender: page, senderFrame: page.mainFrame };
  const openLogs = handlers.get("logs:open");
  await openLogs(event, path.join(root, "state", "logs", "ax-devil.log"));
  assert.deepEqual(calls.folders, [path.join(root, "state", "logs")]);
  for (const other of [path.join(root, "notes.txt"), "ax-devil.log", 7]) {
    await assert.rejects(async () => openLogs(event, other), /log file/);
  }
  assert.equal(calls.folders.length, 1);
});

void test("a window on another machine's server is refused this machine's channels, and a local one the way back", async () => {
  const remote = await pageContents({ remote: true });
  const local = await pageContents();
  const ask = (page, channel, ...args) =>
    handlers.get(channel)({ sender: page, senderFrame: page.mainFrame }, ...args);
  const channels = {
    "workspace:pick-file": ["video"],
    "export:pick-file": ["v.mp4", "mp4"],
    "workspace:pick-open": [],
    "workspace:pick-save": ["Untitled"],
    "settings:pick-folder": [],
    "logs:open": ["/state/logs/ax-devil.log"],
    "window:connect": ["http://host:7340"],
  };
  for (const [channel, args] of Object.entries(channels))
    await assert.rejects(async () => ask(remote, channel, ...args), /Not allowed/, channel);
  await assert.rejects(async () => ask(local, "window:disconnect"), /Not allowed/);
  assert.equal(await ask(remote, "agent:configuration"), undefined);
  for (const key of ["ui.agent_access", "ui.agent_video", "ui.agent_speed"])
    for (const value of [key === "ui.agent_speed" ? 100 : true, null]) {
      const reply = await ask(remote, "device:set", { [key]: value });
      assert.match(reply.reason, /Not allowed/);
    }
  ask(remote, "app:restart");
  assert.deepEqual([restarts, calls.opens, calls.saves, calls.folders], [0, [], [], []]);
});

void test("a failed page load reports the error code without the private link", async (t) => {
  t.mock.method(FakeBrowserWindow.prototype, "loadURL", async (url) => {
    throw Object.assign(new Error(`Failed to load ${url}`), { code: "ERR_CONNECTION_RESET" });
  });
  for (const [remote, fragment] of [
    [false, "password"],
    [true, "join"],
  ]) {
    const url = `${origin}/#${fragment}=PRIVATE`;
    await assert.rejects(openWindow(origin, { url, remote }), (error) => {
      assert.match(error.message, /ERR_CONNECTION_RESET/);
      assert.doesNotMatch(error.message, /PRIVATE/);
      return true;
    });
  }
});

void test("a shared page can copy and go fullscreen without gaining access to local devices", async () => {
  const page = await pageContents({ remote: true });
  const permits = (permission, isMainFrame, expected) => {
    const details = { isMainFrame };
    assert.equal(page.session.check(page, permission, origin, details), expected, permission);
    let granted;
    page.session.request(page, permission, (value) => (granted = value), details);
    assert.equal(granted, expected, permission);
  };
  permits("media", true, false);
  permits("display-capture", true, false);
  permits("clipboard-read", true, false);
  permits("clipboard-sanitized-write", true, true);
  permits("fullscreen", true, true);
  permits("fullscreen", false, false);
});

void test("CSV suggestions use the workspace folder or home for an unsaved workspace", async () => {
  const page = await pageContents();
  picked = { canceled: true };
  await exportTo(page, "Gate bookmarks.csv", "csv", path.join(root, "review"));
  assert.equal(calls.saves.at(-1).defaultPath, path.join(root, "review", "Gate bookmarks.csv"));
  for (const [name, file] of [
    ["Review/Camera A", "Review-Camera A bookmarks.csv"],
    ["Review\\Camera A", "Review-Camera A bookmarks.csv"],
    ["..", "- bookmarks.csv"],
  ]) {
    await exportTo(page, `${name} bookmarks.csv`, "csv", path.join(root, "review"));
    assert.equal(calls.saves.at(-1).defaultPath, path.join(root, "review", file));
  }
  await exportTo(page, "Untitled bookmarks.csv", "csv");
  assert.equal(calls.saves.at(-1).defaultPath, path.join(home, "Untitled bookmarks.csv"));
});
