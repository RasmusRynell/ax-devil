// Each connection belongs to one local Owner document, even across a change of focus.
const { publish, send } = require("./agent-link.cjs");
const { stateHome } = require("./local-owner.cjs");

// On Windows the GUI launcher writes a blank line before it loads our main script. Launch its
// Node runtime directly so every line is a valid MCP message. A mounted AppImage, on the other
// hand, only has a stable executable path outside its temporary mount.
function configuration() {
  // Stdio clients can filter the inherited environment, including the app's state directory.
  const env = { XDG_STATE_HOME: stateHome() };
  const server =
    process.platform === "win32" || process.defaultApp
      ? {
          command: process.execPath,
          args: [require.resolve("./mcp.cjs")],
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        }
      : { command: process.env.APPIMAGE || process.execPath, args: ["mcp"], env };
  return JSON.stringify({ mcpServers: { "ax-devil": server } }, null, 2);
}

async function captureWithVideo(contents) {
  try {
    const image = await contents.capturePage();
    if (image.isEmpty()) throw new Error("Empty window");
    const { width, height } = image.getSize();
    const scale = Math.min(1, 1600 / Math.max(width, height));
    const size = { width: Math.round(width * scale), height: Math.round(height * scale) };
    return { image: image.resize(size).toPNG().toString("base64") };
  } catch {
    return { error: "Cannot capture this window." };
  }
}

/** All channels use the shell's trusted top-frame check. Remote pages cannot advertise windows. */
function installAgent({ handle, on, device }) {
  const windows = new Map();
  const sharesVideo = (values = device.read().values) => {
    const saved = values["ui.agent_video"];
    // Missing means the device default. A damaged preference must never reveal video.
    return saved === undefined || saved === true;
  };
  let serial = 0;
  let videoRevision = 0;
  const revoke = () => {
    for (const entry of windows.values()) entry.close();
  };
  const disable = ({ window }) => {
    if (!windows.has(window)) return;
    revoke();
    void device.write({ "ui.agent_access": false }).catch(() => {
      if (!window.isDestroyed())
        window.webContents.send("agent:error", "Agent stopped. Could not save the Off setting.");
    });
  };
  device.subscribe(({ values }) => {
    // A native capture started before revocation must stay revoked even if video is enabled again.
    if (!sharesVideo(values)) videoRevision++;
    if (values["ui.agent_access"] !== true) revoke();
  });

  function ready({ window, remote }) {
    if (
      remote ||
      !window ||
      windows.has(window) ||
      device.read().values["ui.agent_access"] !== true
    )
      return;
    const contents = window.webContents;
    let unpublish;
    let connection;
    let pending;
    let throttle;
    const current = () => windows.get(window) === entry;
    const active = (value, leaveCue = false) => {
      if (contents.isDestroyed()) return;
      // The chat may cover the app. Keep animation frames flowing without taking focus.
      if (value) throttle = contents.getBackgroundThrottling();
      if (throttle) contents.setBackgroundThrottling(!value);
      contents.send("agent:active", value, leaveCue);
    };
    const close = () => {
      if (!current()) return;
      windows.delete(window);
      unpublish?.();
      connection?.destroy();
      if (connection) active(false);
      contents.off("before-input-event", escape);
      contents.off("did-start-navigation", navigate);
      contents.off("destroyed", close);
      contents.off("render-process-gone", close);
    };
    const escape = (event, key) => {
      if (connection && key.type === "keyDown" && key.shift && key.key === "Escape") {
        event.preventDefault();
        disable({ window });
      }
    };
    const navigate = ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) close();
    };
    // Use a shell-generated id so a late reply from a previous connection cannot answer a new one.
    function reply(id, value) {
      if (!current() || !connection || !pending || id !== pending.serial) return;
      const response = value?.controls ? { ...value, videoShared: sharesVideo() } : value;
      send(connection, { id: pending.id, reply: response });
      pending = undefined;
    }
    const entry = { close, reply };
    windows.set(window, entry);
    contents.on("before-input-event", escape);
    contents.on("did-start-navigation", navigate);
    contents.once("destroyed", close);
    contents.once("render-process-gone", close);
    const describe = () => ({
      title: window.getTitle().slice(0, 180),
      focused: window.isFocused(),
      busy: Boolean(connection),
    });
    const accept = (socket) => {
      if (!current() || connection) return;
      connection = socket;
      active(true);
      let leaveCue = false;
      socket.once("close", () => {
        if (!current()) return;
        connection = undefined;
        pending = undefined;
        active(false, leaveCue);
      });
      return (request) => {
        if (!current() || pending || leaveCue) return socket.destroy();
        if (request.name === "finish") {
          leaveCue = true;
          return socket.end();
        }
        if (!Number.isSafeInteger(request.id)) return socket.destroy();
        const id = ++serial;
        pending = { id: request.id, serial: id };
        if (request.name === "capture_window" && sharesVideo()) {
          const revision = videoRevision;
          void captureWithVideo(contents).then((value) =>
            reply(
              id,
              revision === videoRevision
                ? value
                : { error: "Video sharing changed. Capture again." },
            ),
          );
          return;
        }
        // When video is hidden the renderer draws a safe copy without reading the native window.
        contents.send("agent:request", { ...request, id });
      };
    };
    void publish(describe, accept).then(
      (dispose) => {
        if (current()) unpublish = dispose;
        else dispose();
      },
      () => {
        if (!current()) return;
        close();
        contents.send("agent:error", "Could not make this window available to local AI chats.");
      },
    );
  }
  handle("agent:configuration", ({ remote }) => (remote ? undefined : configuration()));
  on("agent:ready", ready);
  on("agent:leave", ({ window }) => windows.get(window)?.close());
  on("agent:stop", disable);
  on("agent:reply", ({ window }, id, value) => windows.get(window)?.reply(id, value));
}

module.exports = { installAgent };
