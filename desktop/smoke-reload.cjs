// The open viewer keeps its frame and object until Reload, and keeps the last good result if a later reload fails.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { VIDEO, inBackendWindow, recordingOverlay } = require("./smoke-twice.cjs");
const {
  frames,
  goToFrame,
  page,
  removeTemp,
  setTheme,
  setView,
  saveScreenshot,
  SHOWN,
  SMOKE_ROOT,
} = require("./smoke-kit.cjs");

const OFFER =
  "[...document.querySelectorAll('[role=status]')].find((e) => /Source changed/.test(e.textContent))";

const FAILED =
  "[...document.querySelectorAll('[role=alert]')].find((e) => /Could not reload/.test(e.textContent))";

/**
 * Runs in the page: how the offer sits in the window, as readable problems. It lies inside the window, its text is not
 * cut off, and each of its buttons is whole inside it and not covered.
 */
function offerFits() {
  const offer = OFFER_IN_PAGE;
  if (!offer) return ["the offer is not there"];
  const problems = [];
  const box = offer.getBoundingClientRect();
  if (box.left < 0 || box.top < 0 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1)
    problems.push(`the offer is outside the window: ${JSON.stringify(box)}`);
  for (const element of offer.querySelectorAll("*"))
    if (element.clientWidth > 2 && element.scrollWidth > element.clientWidth + 1)
      problems.push(`cut off: "${element.textContent.trim().slice(0, 30)}"`);
  for (const button of offer.querySelectorAll("button")) {
    const rect = button.getBoundingClientRect();
    if (rect.left < box.left - 1 || rect.right > box.right + 1 || rect.bottom > box.bottom + 1)
      problems.push(`outside the offer: ${button.ariaLabel || button.textContent}`);
    const top = document.elementFromPoint(
      (rect.left + rect.right) / 2,
      (rect.top + rect.bottom) / 2,
    );
    if (!button.contains(top)) problems.push(`covered: ${button.ariaLabel || button.textContent}`);
  }
  return problems;
}

/** Checks and captures the banner in both themes at normal size and the smallest window at 150%. */
async function shoot(window, banner, name) {
  const { js, wait } = page(window);
  for (const { theme, size, zoom } of [
    { theme: "light", size: [1100, 720], zoom: 1 },
    { theme: "dark", size: [1100, 720], zoom: 1 },
    { theme: "light", size: [960, 600], zoom: 1.5 },
    { theme: "dark", size: [960, 600], zoom: 1.5 },
  ]) {
    const suffix = zoom === 1 ? "" : "-150";
    await setTheme(window, theme);
    await setView(window, size, zoom);
    // The sidebar fills the smallest window, so it is closed there.
    if (zoom > 1 && (await js("!!document.querySelector('[aria-label=\"Workspace items\"]')")))
      await js("document.querySelector('[aria-label=Workspace]').click()");
    // Hidden behind the sidebar it would have no size, which fits anywhere.
    await wait(`${banner}?.getBoundingClientRect().width > 0`);
    await frames({ js });
    assert.deepEqual(
      await js(`(${offerFits.toString().replace("OFFER_IN_PAGE", banner)})()`),
      [],
      `${name} must fit the ${size.join("x")} window at ${zoom * 100}% zoom`,
    );
    await saveScreenshot(window, `${name}-${theme}${suffix}.webp`);
  }
}

module.exports.run = async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "ax-devil-reload-"));
  const overlay = path.join(folder, "frames.xml");
  try {
    // At 30 fps the first box belongs to frame 3. A reset to the first frame would lose it.
    const xml = (await recordingOverlay()).replace("T00:00:00Z", "T00:00:00.100Z");
    const changeId = (id) => fs.writeFile(overlay, xml.replaceAll("obj-1", id));
    await fs.writeFile(overlay, xml);
    await inBackendWindow(
      ["--video", VIDEO, "--overlay", overlay, "--handler-type", "ONVIF_XML"],
      async (window) => {
        const { js, wait } = page(window);
        const checkObject = async (id) => {
          const tools = `document.querySelector('button[aria-label="Media tools"]')`;
          const panel = 'aside[aria-label="Media tools"]';
          await wait(`${SHOWN} === 3 && ${tools}`);
          await js(`${tools}.click()`);
          await wait(
            `document.querySelector('${panel} [role=option]')?.firstElementChild?.textContent === ${JSON.stringify(id)}`,
          );
          await js(`${tools}.click()`);
          await wait(`!document.querySelector('${panel}')`);
        };
        await wait(`${SHOWN} >= 0`);
        await goToFrame(window, 3);
        await checkObject("obj-1");
        assert.equal(await js(`${OFFER} ?? null`), null, "no offer before anything changed");

        await changeId("new");
        await wait(`!!${OFFER}`);
        await checkObject("obj-1");

        await shoot(window, OFFER, "reload-offer");
        await setView(window, [1100, 720], 1);

        // Dismiss takes the offer down; a later change brings it back; Reload reads the file again and takes it down.
        await js(`${OFFER}.querySelector('[aria-label=Dismiss]').click()`);
        await wait(`!${OFFER}`);
        await changeId("edited");
        await wait(`!!${OFFER}`);
        await js(
          `[...${OFFER}.querySelectorAll('button')].find((b) => b.textContent === 'Reload').click()`,
        );
        await wait(`!${OFFER}`);
        await checkObject("edited");

        // The file is gone, so the next reload fails: the viewer keeps its picture and says why until dismissed.
        await fs.rm(overlay);
        await wait(`!!${OFFER}`);
        await js(
          `[...${OFFER}.querySelectorAll('button')].find((b) => b.textContent === 'Reload').click()`,
        );
        await wait(`!!${FAILED}`);
        await checkObject("edited");
        await shoot(window, FAILED, "reload-failed");
        await setView(window, [1100, 720], 1);
        await js(`${FAILED}.querySelector('[aria-label=Dismiss]').click()`);
        await wait(`!${FAILED}`);
        assert.equal(await js(SHOWN), 3, "dismissing leaves the frame in place");
      },
    );
    const invalid = path.join(SMOKE_ROOT, "fixtures/video/not_video.mp4");
    await inBackendWindow(["--video", invalid], async (window) => {
      const { wait } = page(window);
      const failed = "document.querySelector('[role=alert]')";
      await wait(failed);
      await shoot(window, failed, "video-open-failed");
    });
  } finally {
    await removeTemp(folder);
  }
};
