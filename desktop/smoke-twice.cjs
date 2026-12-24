// The smoke test's repeated-overlay scenario: one overlay file given twice for a video becomes two lanes, named after
// the file and numbered, and both draw. Only the command line can give a video an overlay, so this runs a second
// backend of its own, started like `ax-devil local --video V --overlay F --overlay F`, in a window of its own.
const { BrowserWindow, app } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { backendExecutable, startProcess } = require("./backend.cjs");
const { localUrl } = require("./local-owner.cjs");
const {
  SHOWN,
  SMOKE_ROOT,
  colourCount,
  delay,
  goToFrame,
  isolatedState,
  laneCellsLabelled,
  page,
  restoreTheme,
  saveScreenshot,
  setTheme,
  setView,
} = require("./smoke-kit.cjs");

const VIDEO = path.join(SMOKE_ROOT, "fixtures/video/long_gop_h264.mp4");
// ONVIF XML needs no options (a bare MOT file needs its image size), and several handlers read .xml, so it is named.
const OVERLAY = path.join(SMOKE_ROOT, "fixtures/decoders/onvif_xml/frames.xml");

// Runs `scenario(window)` in a window of its own, on a second backend started like `ax-devil <command> ...args`
// (`local`, or `open` for a workspace file) with the environment `env` added, and stops that backend afterwards.
async function inBackendWindow(
  args,
  scenario,
  { command = "local", env = {}, dismissSetup = true } = {},
) {
  const served = await startProcess(
    backendExecutable(app),
    [command, ...args],
    { PORT: "0", ...env },
    () => {},
  );
  const window = new BrowserWindow({
    width: 1100,
    height: 720,
    frame: false,
    // The same smoke options as the shell's windows (window.cjs).
    enableLargerThanScreen: true,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.resolve(__dirname, "preload.cjs"),
    },
  });
  try {
    const { js, wait } = page(window);
    await window.loadURL(localUrl(served.origin));
    // The first run's Quick Setup comes first when this backend's page has not seen it.
    await wait("document.querySelector('h1')?.textContent === 'ax-devil'");
    if (dismissSetup)
      await js(
        "[...document.querySelectorAll('dialog button')].find((b) => b.textContent === 'Done')?.click()",
      );
    await scenario(window, served.origin);
  } finally {
    window.destroy();
    await served.lifecycle.stop();
  }
}

module.exports.inBackendWindow = inBackendWindow;
module.exports.VIDEO = VIDEO;

module.exports.run = async () => {
  // ONVIF matches by time. Put the first box at the recording's zero, not in 2024.
  const overlay = path.join(isolatedState(), "frames.xml");
  const xml = await fs.readFile(OVERLAY, "utf8");
  await fs.writeFile(overlay, xml.replaceAll("2024-01-01", "1970-01-01"));
  await inBackendWindow(
    [
      "--video",
      VIDEO,
      "--overlay",
      overlay,
      "--overlay",
      overlay,
      "--handler-type",
      "ONVIF_XML",
      "--handler-type",
      "ONVIF_XML",
    ],
    async (window) => {
      const { wait } = page(window);
      // The video the command line added is open at once; its two lanes are one file under two names.
      await wait(`${SHOWN} >= 0`);
      await goToFrame(window, 0);
      const cells = await laneCellsLabelled(window, ["frames", "frames (2)"]);
      // Check the picture, so a coloured chip on the header cannot pass for a box.
      for (const cell of cells) {
        const picture = { ...cell, y: cell.y + (cell.bottom - cell.y) / 4 };
        const deadline = Date.now() + 5000;
        while ((await colourCount(window, picture)) === 0 && Date.now() < deadline)
          await delay(100);
        assert.ok(await colourCount(window, picture), `${cell.label}: no boxes on frame 0`);
      }
      await saveScreenshot(window, "overlay-twice.webp");
    },
  );

  // Same long simulator output name in two runs: the run must still be visible when the name clips.
  const stem = "simulation-sequence-04-recording-annotation-tracking-results";
  const root = await fs.mkdtemp(path.join(SMOKE_ROOT, "artifacts/comparison-"));
  try {
    const args = ["--video", VIDEO];
    for (const run of ["baseline", "candidate"]) {
      const folder = path.join(root, run, "output");
      await fs.mkdir(folder, { recursive: true });
      const file = path.join(folder, `${stem}.xml`);
      await fs.copyFile(OVERLAY, file);
      args.push("--overlay", file, "--handler-type", "ONVIF_XML");
    }
    await inBackendWindow(args, async (window) => {
      const { wait } = page(window);
      await wait(`${SHOWN} >= 0`);
      await goToFrame(window, 0);
      await laneCellsLabelled(window, [`${stem} · baseline`, `${stem} (2) · candidate`]);
      await restoreTheme(async () => {
        for (const theme of ["light", "dark"]) {
          await setView(window, [1440, 900], 2);
          await setTheme(window, theme);
          await wait(`["baseline","candidate"].every(run =>
            ["[role=treeitem]", "[data-lane-header]"].every(selector => {
              const text = [...document.querySelectorAll(selector + " *")].find(el => el.firstChild?.nodeValue?.endsWith(run));
              if (!text) return false;
              const range = document.createRange();
              range.selectNodeContents(text);
              range.setStart(text.firstChild, text.textContent.length - run.length);
              const suffix = range.getBoundingClientRect();
              const box = text.closest(selector).getBoundingClientRect();
              return suffix.width > 0 && suffix.left >= box.left && suffix.right <= box.right;
            }))`);
          await saveScreenshot(window, `comparison-${theme}.webp`);
        }
      });
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};
