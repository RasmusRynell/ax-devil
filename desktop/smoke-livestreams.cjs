// The smoke test's Live stream scenario, on a backend of its own that opens a workspace file with two saved streams:
// an MQTT one whose broker is a `$NAME` reference and whose camera head is 2, which the Live view's row opens on the
// broker as it expands; and a DataHub one whose decoder is not installed, which Edit offers as unavailable instead of a
// blank choice. Check the Edit dialog, stream info and camera row at 150% zoom and in both themes.
const assert = require("node:assert/strict");
const events = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const fit = require("./fit.cjs");
const {
  page,
  removeTemp,
  saveScreenshot,
  setTheme,
  setView,
  showSources,
} = require("./smoke-kit.cjs");
const { inBackendWindow } = require("./smoke-twice.cjs");

const LOOPBACK = "127.0.0.1";
const stream = (port) => ({
  kind: "live",
  host: LOOPBACK,
  username: "",
  password: "",
  protocol: "https",
  port,
  rtsp_port: port,
});
const workspace = (courtyardPort, yardPort, brokerPort) => ({
  version: 3,
  name: null,
  items: [
    {
      ...stream(courtyardPort),
      id: "6f1c1e3a-0000-4000-8000-000000000001",
      label: "Courtyard",
      head: 2,
      overlay: {
        mode: "mqtt",
        handler: "ADF_V1_FRAME",
        broker_host: "$AX_DEVIL_SMOKE_BROKER",
        broker_port: brokerPort,
        source_key: "scene",
      },
    },
    {
      ...stream(yardPort),
      id: "6f1c1e3a-0000-4000-8000-000000000002",
      label: "Yard",
      head: 1,
      overlay: { mode: "datahub", handler: "GONE_V1", topic: "scene", channel: 1 },
    },
  ],
  bookmarks: [],
  reviewed: [],
});

module.exports.run = async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "ax-devil-streams-"));
  const file = path.join(folder, "streams.ax-devil.workspace");
  // Cameras are grouped by host and port. Keep both camera ports and the broker's
  // distinct and reserved until playback and discovery have stopped.
  const peers = [];
  const reservePort = async () => {
    const peer = net.createServer((socket) => socket.destroy());
    peers.push(peer);
    await events.once(peer.listen(0, LOOPBACK), "listening");
    return peer.address().port;
  };
  try {
    const courtyardPort = await reservePort();
    const yardPort = await reservePort();
    const brokerPort = await reservePort();
    const broker = `${LOOPBACK}:${brokerPort}`;
    await fs.writeFile(file, JSON.stringify(workspace(courtyardPort, yardPort, brokerPort)));
    await inBackendWindow(
      [file],
      async (window) => {
        const { js, wait } = page(window);
        const row = (text, level = 1) =>
          `[...document.querySelectorAll('[role=treeitem]')].find((r) => r.getAttribute('aria-level') >= ${level} && r.textContent.includes('${text}'))`;
        const shoot = async (name) => saveScreenshot(window, name);
        const views = async (name, check) => {
          for (const [size, zoom, saved] of [
            [[1100, 720], 1, true],
            [[960, 600], 1, false],
            [[960, 600], 1.5, true],
          ]) {
            await setView(window, size, zoom);
            for (const theme of ["light", "dark"]) {
              await setTheme(window, theme);
              const where = `${name} at ${size.join("x")}, ${zoom * 100}% zoom in the ${theme} theme`;
              assert.deepEqual(await js(check), [], `${where} must fit`);
              if (saved) await shoot(`${name}-${theme}${zoom === 1 ? "" : "-150"}.webp`);
            }
          }
          await setView(window, [1100, 720], 1);
        };
        // The stream's info line is whole inside the window: measured against its own box, whatever the font.
        const infoFits = `() => {
          const line = [...document.querySelectorAll('[role=treeitem] *')].find(
            (e) => e.children.length === 0 && e.textContent === '${broker}',
          );
          if (!line) return ['the info line is not there'];
          const box = line.getBoundingClientRect();
          const problems = [];
          if (line.scrollWidth > line.clientWidth + 1) problems.push('the info line is cut off');
          if (box.left < 0 || box.right > innerWidth + 1) problems.push('the info line is outside the window');
          return problems;
        }`;
        // A camera row keeps room for six characters of its name, and its aside gives way before the name is cut (the
        // list row rule). Checked with the info line, at the same sizes.
        const nameKeepsRoom = `() => {
          const problems = [];
          for (const item of document.querySelectorAll('[role=treeitem][aria-level="1"]')) {
            const [name, aside] = [...item.firstElementChild.children].filter((e) =>
              e.classList.contains('truncate'),
            );
            if (!name || !aside) continue;
            const probe = document.createElement('span');
            probe.style.cssText = 'position:absolute;visibility:hidden;width:6ch';
            probe.style.font = getComputedStyle(name).font;
            document.body.append(probe);
            const least = probe.getBoundingClientRect().width;
            probe.remove();
            if (name.clientWidth + 1 < least) problems.push('the name has less than six characters');
            if (name.scrollWidth > name.clientWidth + 1 && aside.clientWidth > 1)
              problems.push('the name is cut while the aside still shows');
          }
          return problems;
        }`;
        await setView(window, [1100, 720], 1);
        await showSources(window, "Live");
        await wait(
          "document.querySelectorAll('aside [role=treeitem][aria-level=\"1\"][aria-expanded=false]').length === 2",
        );
        await js(`[...document.querySelectorAll('aside [role=treeitem][aria-level="1"]')].forEach(row =>
          row.querySelector('[aria-hidden]').click())`);

        // The stream opens on the broker as the reference expands, and on the host with its head otherwise. The page
        // as a whole is not fit-checked: the failed stream beside it ends its reason in an ellipsis, which that check
        // reads as cut off.
        await wait(row("scene"));
        await js(`${row("scene")}.click()`);
        await wait(row(broker));
        await views("live-stream-info", `[...(${infoFits})(), ...(${nameKeepsRoom})()]`);

        // A saved decoder the app no longer has is offered as unavailable in the Edit dialog.
        await js(
          `${row("Yard", 2)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))`,
        );
        await wait("document.querySelector('[role=menu]')");
        await js(
          "[...document.querySelectorAll('[role=menuitem]')].find((b) => b.textContent.startsWith('Edit')).click()",
        );
        await wait("document.querySelector('dialog[open] h2')?.textContent === 'Edit Live Stream'");
        await wait(
          `[...document.querySelectorAll('dialog[open] [role=combobox]')].some((o) => o.value === 'GONE_V1 (unavailable)')`,
        );
        await views("live-edit-unavailable", `(${fit.dialog.toString()})()`);
        await js(
          "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Cancel').click()",
        );
        await wait("!document.querySelector('dialog')");

        // Capture the playback worker's receiver so layout checks can supply a status without a camera or broker.
        await js(`(() => {
          const descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, 'onmessage');
          Object.defineProperty(Worker.prototype, 'onmessage', {
            configurable: true,
            set(callback) {
              descriptor.set.call(this, (event) => {
                if (event.data.type === 'message' && event.data.message.type === 'LiveStatus') {
                  if (window.alternativesStatus) return;
                  window.liveStatusReceiver = callback;
                }
                callback(event);
              });
            },
            get: descriptor.get,
          });
        })()`);
        // Opening a stream shows what it waits for until its first picture.
        await js(
          `${row("scene")}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))`,
        );
        await wait(
          "[...document.querySelectorAll('[data-chrome-idle] p')].some((p) => p.textContent.startsWith('Connecting') || p.textContent.startsWith('Reconnecting'))",
        );
        for (const theme of ["light", "dark"]) {
          await setTheme(window, theme);
          await shoot(`live-viewer-waiting-${theme}.webp`);
        }
        await wait("!!window.liveStatusReceiver");
        const alternatives =
          Array.from(
            { length: 8 },
            (_, n) => `com.axis.analytics_extremely_long_environment_source_${n}#2`,
          ).join(", ") + " (+3 more)";
        await js(`window.alternativesStatus = {
          type: 'LiveStatus', video: { status: 'Connecting' },
          overlay: { status: 'Failed', reason: 'SourceUnavailable' },
          behind: false, waiting: false, alternatives: ${JSON.stringify(alternatives)},
        }; window.liveStatusReceiver({ data: { type: "message", message: window.alternativesStatus } })`);
        await wait(
          "document.querySelector('[data-chrome-idle] [role=alert] p')?.textContent.includes('Available sources:')",
        );
        await js(
          "document.querySelector('header [aria-label=Sidebar][aria-pressed=true]')?.click()",
        );
        for (const zoom of [1, 1.5]) {
          await setView(window, [960, 600], zoom);
          for (const theme of ["light", "dark"]) {
            await setTheme(window, theme);
            assert.deepEqual(
              await js(`(${fit.page.toString()})(document.querySelector('[data-transport-bar]'))`),
              [],
              "Live alternatives must fit",
            );
            assert.equal(
              await js(`(() => {
              const line = document.querySelector('[data-chrome-idle] [role=alert] p');
              return line.title === line.textContent && line.scrollWidth > line.clientWidth;
            })()`),
              true,
              "Truncated alternatives keep their full text reachable",
            );
            await shoot(`live-alternatives-${theme}-${zoom * 100}.webp`);
          }
        }
        // Supply a decoded picture without a camera. The stream has no requested resolution.
        const size = `document.querySelector('output[aria-label="Video resolution"]')`;
        assert.equal(await js(`!!${size}`), false);
        await js(`(() => {
          window.alternativesStatus = {
            type: 'LiveStatus', video: { status: 'Live' }, overlay: { status: 'Live' },
            behind: false, waiting: false,
          };
          window.liveStatusReceiver({ data: { type: 'message', message: window.alternativesStatus } });
          const width = 1920, height = 1080;
          const pixels = new Uint8Array(width * height * 4);
          new Uint32Array(pixels.buffer).fill(0xff604330);
          const frame = {
            sequenceId: 12345, timestampUs: 12345678900, keyframe: true, last: false,
            width, height, format: 'rgba', matrix: 'bt709', fullRange: true,
            strides: [width * 4, 0, 0], planes: [pixels, new Uint8Array(), new Uint8Array()],
            byteLength: pixels.byteLength,
          };
          window.liveStatusReceiver({ data: { type: 'envelope', envelope: { kind: 'frame', frame } } });
        })()`);
        await wait(`${size}?.textContent === '1920×1080'`);
        for (const zoom of [2, 1]) {
          await setView(window, [960, 600], zoom);
          if (zoom === 1) {
            await js(`document.querySelector('button[aria-label="Media tools"]').click()`);
            await wait(`document.querySelector('aside[aria-label="Media tools"]')`);
          }
          for (const theme of ["light", "dark"]) {
            await setTheme(window, theme);
            assert.deepEqual(
              await js(`(${fit.page.toString()})(document.querySelector('[data-transport-bar]'))`),
              [],
              "Live frame readouts must fit",
            );
            assert.ok(
              await js(
                `${size}.checkVisibility() && document.querySelector('output[aria-label="Time"]').checkVisibility()`,
              ),
            );
            await shoot(`live-frame-${theme}-${zoom * 100}.webp`);
          }
        }
        await setView(window, [1100, 720], 1);
      },
      { command: "open", env: { AX_DEVIL_SMOKE_BROKER: LOOPBACK } },
    );
  } finally {
    for (const peer of peers) peer.close();
    await removeTemp(folder);
  }
};
