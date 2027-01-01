// Only a local Owner document with a saved On choice advertises a window. The two
// random proofs live in the user's private state folder. Neither crosses MCP.
const { randomBytes } = require("node:crypto");
const events = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { localState } = require("./local-owner.cjs");

const address = (id) => path.join(localState(), `agent-${id}.json`);
const proof = () => randomBytes(32).toString("hex");
const host = "127.0.0.1";

// Bound unfinished messages too, including before authentication.
function read(socket, limit, receive) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk) => {
    const lines = `${buffer}${chunk}`.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (socket.destroyed || line.length > limit()) return socket.destroy();
      try {
        receive(JSON.parse(line));
      } catch {
        socket.destroy();
      }
    }
    if (buffer.length > limit()) socket.destroy();
  });
}

function send(socket, value) {
  if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
}

/** Offer one document until it closes or access is revoked. Probes never attach or take focus. */
async function publish(describe, accept) {
  const id = randomBytes(12).toString("hex");
  const file = address(id);
  const agent = proof();
  const window = proof();
  const clients = new Set();
  const server = net.createServer((socket) => {
    if (clients.size >= 8) return socket.destroy();
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.setTimeout(3000, () => socket.destroy());
    let receive;
    read(
      socket,
      () => (receive ? 131_072 : 512),
      (message) => {
        if (receive) return receive(message);
        if (message?.agent !== agent) return socket.destroy();
        const info = describe();
        if (message.inspect || info.busy) {
          send(socket, { window, info });
          return socket.end();
        }
        socket.setTimeout(0);
        receive = accept(socket);
        if (!receive) return socket.destroy();
        send(socket, { window, connected: true });
      },
    );
  });
  const close = () => {
    server.close();
    for (const socket of clients) socket.destroy();
    void fs.unlink(file).catch(() => undefined);
  };
  await fs.mkdir(localState(), { recursive: true, mode: 0o700 });
  server.listen(0, host);
  await events.once(server, "listening");
  try {
    const data = { port: server.address().port, agent, window, pid: process.pid };
    await fs.writeFile(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  } catch (error) {
    close();
    throw error;
  }
  return close;
}

async function open(id, inspect, receive) {
  const file = address(id);
  const { port, agent, window, pid } = JSON.parse(await fs.readFile(file, "utf8"));
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    ![agent, window].every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))
  )
    throw new Error("Invalid window");
  // A crash cannot clean up its own offer. Do not send a proof to a reused port.
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process");
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") await fs.unlink(file).catch(() => undefined);
    throw error;
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host, () => send(socket, { agent, inspect }));
    const failed = () => reject(new Error("Window unavailable"));
    socket.once("close", failed);
    socket.setTimeout(2000, () => socket.destroy());
    let ready = false;
    read(
      socket,
      () => (ready ? 16_777_216 : 4096),
      (message) => {
        if (ready) return receive(socket, message);
        if (message?.window !== window) return socket.destroy();
        socket.off("close", failed);
        if (message.info) {
          socket.destroy();
          return resolve({ id, ...message.info });
        }
        if (inspect || !message.connected) {
          failed();
          return socket.destroy();
        }
        socket.setTimeout(0);
        ready = true;
        resolve({ socket });
      },
    );
  });
}

async function offeredIds() {
  const files = await fs.readdir(localState()).catch(() => []);
  return files.flatMap((file) => file.match(/^agent-([a-f0-9]{24})\.json$/)?.slice(1) ?? []);
}

/** Probe live offers without attaching, including while windows are opening or closing. */
async function listWindows(ids) {
  const offered = ids ?? (await offeredIds());
  const probes = offered.map((id) => open(id, true).catch(() => null));
  return (await Promise.all(probes)).filter(Boolean);
}

/** Never guess between documents or follow a later focus change. */
async function join(selected, receive) {
  const ids = await offeredIds();
  let id = selected;
  if (!id && ids.length > 1) {
    const windows = await listWindows(ids);
    if (windows.length > 1)
      return { windows, message: "Several windows are open. Connect with the matching window id." };
    id = windows[0]?.id;
  } else if (!id) id = ids[0];
  if (id && ids.includes(id)) {
    const link = await open(id, false, receive).catch(() => null);
    if (link?.socket) return { ...link, id };
    if (link?.busy) return { error: "This window is already in use by another chat." };
  }
  return {
    error:
      "No available window. Open the local desktop, finish Initial Setup and check AI agent access in Settings.",
  };
}

module.exports = { publish, join, listWindows, send };
