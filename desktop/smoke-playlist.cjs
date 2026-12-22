// The smoke test's playlist scenario: a MOT Challenge dataset added through the Add Playlist dialog, whose lanes draw
// their files' boxes on the picture, checked on the real canvas in both themes, the smallest window and 200% zoom.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const fit = require("./fit.cjs");
const { objects } = require("./smoke-objects.cjs");
const { multiplaylist } = require("./smoke-multiplaylist.cjs");
const { overlays } = require("./smoke-overlays.cjs");
const { panels } = require("./smoke-panels.cjs");
const { chooseDropdown, fillInput } = require("./smoke-input.cjs");
const kit = require("./smoke-kit.cjs");
const { pauseAtStart } = require("./smoke-video.cjs");
const {
  SHOWN,
  SMOKE_ROOT,
  begin,
  delay,
  dialogSize,
  frames,
  page,
  saveScreenshot,
  setView,
  showChrome,
} = kit;

const THEMES_AND_ZOOMS = [
  ["light", 1],
  ["dark", 1],
  ["light", 2],
  ["dark", 2],
];

/** The playlist scenario runs its four parts in one go, so it gets longer than a scenario usually may. */
module.exports.timeoutMs = 240_000;

module.exports.run = async ({ window }) => {
  // Give MINI-02 one video warning and one overlay warning without changing the shared fixture.
  const DATASET = path.join(kit.isolatedState(), "mot");
  await fs.cp(path.join(SMOKE_ROOT, "fixtures/datasets/mot"), DATASET, { recursive: true });
  const mini = path.join(DATASET, "test/MINI-02");
  const info = path.join(mini, "seqinfo.ini");
  await fs.writeFile(info, (await fs.readFile(info, "utf8")).replace("imWidth=64", "imWidth=65"));
  await fs.appendFile(path.join(mini, "det/det.txt"), "\nincomplete row\n");
  const { js, wait } = page(window);
  const shoot = async (name) => {
    await frames({ js });
    await saveScreenshot(window, name);
  };
  const setTheme = (theme) => kit.setTheme(window, theme);
  // The form keeps the other sources' pages out of sight, inert, with their own Scan buttons.
  const clickButton = (label) =>
    js(
      `[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === '${label}' && !b.closest('[inert]')).click()`,
    );
  const closeMenu = () =>
    js(
      "document.querySelector('[role=menu]') && document.querySelector('[aria-expanded=true]').click()",
    );

  const choose = (select, text) => chooseDropdown(window, select, text);
  const labelled = (label) =>
    `[...document.querySelectorAll('dialog[open] label')].find((l) => l.textContent.startsWith('${label}'))`;
  const fill = (label, text) => fillInput(window, `${labelled(label)}?.control`, text);

  // File > Add Playlist and a resolver. MOT Challenge: the dataset folder typed in and scanned. Folder Pair: both
  // folders typed in and MOT Annotations chosen, which brings in that decoder's options.
  const openDialog = async () => {
    await closeMenu();
    await js(
      "[...document.querySelectorAll('[data-top]')].find((b) => b.textContent === 'File').click()",
    );
    await wait("document.querySelector('[role=menu]')");
    await js(
      "[...document.querySelectorAll('[role=menuitem]')].find((b) => b.textContent.startsWith('Add Playlist')).click()",
    );
    await wait("!!document.querySelector('dialog[open] [role=combobox]')");
  };
  const openAddPlaylist = async (resolver = "MOT Challenge") => {
    await openDialog();
    await choose("document.querySelector('dialog[open] [role=combobox]')", resolver);
    if (resolver === "Folder Pair") {
      await fill("Videos", DATASET);
      await fill("Overlays", DATASET);
      await choose(`${labelled("Decoder")}.control`, "MOT Annotations (MOT_FILE)");
      await wait(
        "/Image width/.test(document.querySelector('dialog[open]').innerText) && /Image height/.test(document.querySelector('dialog[open]').innerText)",
      );
      // At 200% the options are below the fold of the fields' own scroll: show them.
      await js(
        "document.querySelector('dialog[open] [role=combobox]').closest('.overflow-y-auto').scrollTo(0, 1e6)",
      );
      return;
    }
    await fill("MOT Root", DATASET);
    await clickButton("Scan");
    await wait("/MINI-01/.test(document.querySelector('dialog[open]').innerText)");
    await wait("/MINI-02/.test(document.querySelector('dialog[open]').innerText)");
  };

  // The dialog is as big as its biggest page, so choosing a source, or none, does not resize it.
  await openDialog();
  const size = await dialogSize({ js });
  for (const source of ["MOT Challenge", "Folder Pair", ""]) {
    await choose(
      "document.querySelector('dialog[open] [role=combobox]')",
      source || "Select a source",
    );
    assert.equal(
      await dialogSize({ js }),
      size,
      `The Add Playlist dialog must keep its size on ${source || "no source"}`,
    );
  }
  // A source's page stays as filled in: with both folders and a decoder chosen, the status the folders bring and the
  // decoder's options count when another source is chosen.
  await choose("document.querySelector('dialog[open] [role=combobox]')", "Folder Pair");
  await fill("Videos", DATASET);
  await fill("Overlays", DATASET);
  await choose(`${labelled("Decoder")}.control`, "MOT Annotations (MOT_FILE)");
  await wait("/Image width/.test(document.querySelector('dialog[open]').innerText)");
  const populated = await dialogSize({ js });
  for (const source of ["MOT Challenge", "Select a source", "Folder Pair", "MOT Challenge"]) {
    await choose("document.querySelector('dialog[open] [role=combobox]')", source);
    assert.equal(
      await dialogSize({ js }),
      populated,
      `The Add Playlist dialog must keep its size on ${source} with the folders and decoder options filled in`,
    );
  }
  await clickButton("Cancel");
  await wait("!document.querySelector('dialog')");

  // Each form at the smallest window, then Add at the normal size.
  for (const [resolver, name] of [
    ["MOT Challenge", "add-playlist"],
    ["Folder Pair", "add-playlist-pair"],
  ]) {
    for (const [theme, zoom] of THEMES_AND_ZOOMS) {
      await setView(window, [960, 600], zoom);
      await setTheme(theme);
      await openAddPlaylist(resolver);
      await shoot(`${name}-${theme}${zoom === 1 ? "" : "-150"}.webp`);
      // A folder box scrolls its own long path, which the check reports as text cut off with no name.
      assert.deepEqual(
        (await js(`(${fit.dialog.toString()})()`)).filter((problem) => problem !== 'cut off: ""'),
        [],
        `The Add Playlist dialog (${resolver}) must fit the 960x600 window at ${zoom * 100}% zoom`,
      );
      await clickButton("Cancel");
      await wait("!document.querySelector('dialog')");
    }
  }
  await setTheme("light");
  await setView(window, [1100, 720], 1);
  await openAddPlaylist();
  await clickButton("Add");
  await wait("!document.querySelector('dialog')");
  // Adding the playlist replaces the active video preview; these scenarios read that one viewer.
  const panes = "[...document.querySelectorAll('[role=group][data-cursor-id^=\"pane:\"]')]";
  await wait(`${panes}.length === 1`);

  const goToFrame = (target) => kit.goToFrame(window, target);
  const showEntry = async (label, lanes) => {
    await wait(`document.querySelector('[aria-label="Entry: ${label}"]')`);
    await wait(
      `document.querySelectorAll('canvas')[0]?.parentElement.parentElement.querySelectorAll(':scope > div.absolute:not(.inset-0)').length === ${lanes}`,
    );
    await wait(`${SHOWN} >= 0`);
    await pauseAtStart(window);
  };

  // Every lane has boxes on frame 0; frame 5 has no rows in any file, which the files leave open, so sticky keeps
  // frame 4's boxes on it.
  const expectOverlays = async (lanes) => {
    for (const [at, drawn] of [
      [0, true],
      [5, true],
      [0, true],
    ]) {
      await goToFrame(at);
      const cells = await kit.laneCellsLabelled(window, lanes);
      // Marks are drawn once the lane's sample is held, and again when its lane is resized: wait until they are on
      // screen. One capture serves every lane.
      const drawnCells = async () => {
        const shot = await kit.capture(window);
        return cells.map((cell) => {
          for (
            let y = Math.round(cell.y * shot.scale);
            y < Math.round(cell.bottom * shot.scale);
            y++
          )
            for (
              let x = Math.round(cell.x * shot.scale);
              x < Math.round(cell.right * shot.scale);
              x++
            )
              if (kit.colourful(shot, x, y)) return true;
          return false;
        });
      };
      const deadline = Date.now() + 5000;
      let seen = await drawnCells();
      while (!seen.every((found) => found === drawn) && Date.now() < deadline) {
        await delay(100);
        seen = await drawnCells();
      }
      cells.forEach((cell, i) =>
        assert.equal(
          seen[i],
          drawn,
          `${cell.label}, frame ${at}: boxes ${drawn ? "missing" : "left over"}`,
        ),
      );
    }
  };

  // MINI-02 (the test folder lists first) has one lane, DET; MINI-01 has DPM, GT and FRCNN.
  const entries = [
    { entry: "MINI-02", lanes: ["DET"] },
    { entry: "MINI-01", lanes: ["DPM", "GT", "FRCNN"] },
  ];
  for (const { entry, lanes } of entries) {
    if (entry === "MINI-01")
      await js("document.querySelector('[aria-label=\"Next entry\"]').click()");
    await showEntry(entry, lanes.length);
    await expectOverlays(lanes);
    for (const theme of ["light", "dark"]) {
      await setTheme(theme);
      await shoot(`playlist-${entry}-${theme}.webp`);
    }
  }

  // Compare against a previously hidden lane, then recover the original pair from the sidebar.
  const button = (name) => `document.querySelector('button[aria-label="${name}"]')`;
  const menuItem = (name) =>
    `[...document.querySelectorAll('[role=menuitem]')].find(m => m.textContent === '${name}')`;
  const context = async (target, item) => {
    await js(`(() => {
      const node = ${target};
      const box = node.getBoundingClientRect();
      node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: box.left + box.width / 2, clientY: box.top + 8 }));
    })()`);
    await wait(`!!${menuItem(item)}`);
  };
  await js(`${button("Hide DPM")}.click()`);
  await wait(`!${button("DPM: settings")}`);
  await context(`${button("GT: settings")}.closest('[data-lane-header]')`, "Show only this lane");
  for (const theme of ["light", "dark"]) {
    await setTheme(theme);
    await shoot(`lane-menu-${theme}.webp`);
  }
  await js(`${menuItem("Show only this lane")}.click()`);
  await wait(
    `!!${button("Unhide DPM")} && !!${button("Unhide FRCNN")} && !${button("FRCNN: settings")}`,
  );
  await shoot("lane-only-dark.webp");
  await js(`${button("Unhide DPM")}.click()`);
  await wait(`!!${button("DPM: settings")} && !!${button("GT: settings")}`);
  for (const [theme, zoom] of THEMES_AND_ZOOMS) {
    await setView(window, zoom === 1 ? [1100, 720] : [1800, 1200], zoom);
    await kit.moveTo(window, 8, 8);
    await setTheme(theme);
    await context(`${button("Hide GT")}.closest('[role=treeitem]')`, "Restore previous lanes");
    assert.deepEqual(await js(`(${fit.panel.toString()})('[role=menu]')`), []);
    await shoot(`lane-compare-${theme}-${zoom}.webp`);
    await js(
      "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
    );
    await wait("!document.querySelector('[role=menu]')");
  }
  await setView(window, [1100, 720], 1);
  await context(`${button("Hide GT")}.closest('[role=treeitem]')`, "Restore previous lanes");
  await js(`${menuItem("Restore previous lanes")}.click()`);
  await wait(
    `!${button("DPM: settings")} && !${button("Unhide DPM")} && !!${button("FRCNN: settings")}`,
  );
  await js(`${button("Show hidden items")}.click()`);
  await wait(`!!${button("Unhide DPM")}`);
  await js(`${button("Unhide DPM")}.click()`);
  await wait(`!!${button("DPM: settings")}`);
  await js(`${button("Show hidden items")}.click()`);

  // The smallest window, at normal zoom and 200%, with the sidebar closed: the lanes still fit and still draw.
  await setView(window, [960, 600], 1);
  await js("document.querySelector('[aria-label=Workspace]').click()");
  // MINI-01's selected detectors are absent from MINI-02. Its usual DET lane stays on screen.
  const entryMenu = `document.querySelector('[aria-label^="Entry: "]')`;
  const keep = `[...document.querySelectorAll('[role=menuitemcheckbox]')].find((b) => b.textContent === 'Keep lane selection')`;
  await js(`${entryMenu}.click()`);
  await wait(`!!${keep}`);
  await js(`${keep}.click()`);
  // Hide now edits the temporary selection, not the workspace comparison.
  await context(`${button("GT: settings")}.closest('[data-lane-header]')`, "Hide");
  assert.equal(await js(`!!${menuItem("Show only this lane")}`), false);
  await js(`${menuItem("Hide")}.click()`);
  await wait(`!${button("GT: settings")}`);
  await js("document.querySelector('[aria-label=\"Previous entry\"]').click()");
  await showEntry("MINI-02", 1);
  await wait("document.body.innerText.includes('No matching lanes')");
  for (const [theme, zoom] of THEMES_AND_ZOOMS) {
    await setView(window, [960, 600], zoom);
    await setTheme(theme);
    await shoot(`playlist-fallback-${theme}-${zoom}.webp`);
    await js(`${entryMenu}.click()`);
    await wait(`${keep}?.ariaChecked === 'true'`);
    assert.deepEqual(await js(`(${fit.panel.toString()})('[role=menu]')`), []);
    await shoot(`playlist-keep-${theme}-${zoom}.webp`);
    await js(`${entryMenu}.click()`);
  }
  await js(`${entryMenu}.click()`);
  await wait(`!!${keep}`);
  await js(`${keep}.click()`);
  await wait("!document.body.innerText.includes('No matching lanes')");
  await setView(window, [960, 600], 1.5);
  const warnings = '[role=dialog][aria-label="2 warnings"]';
  await wait(`!!${button("2 warnings")}`);
  await js(`${button("2 warnings")}.click()`);
  await wait(`document.querySelector('${warnings}')?.innerText.includes('seqinfo.ini')`);
  await wait(`document.querySelector('${warnings}')?.innerText.includes('DET')`);
  for (const theme of ["light", "dark"]) {
    await setTheme(theme);
    await shoot(`playlist-warnings-${theme}.webp`);
    assert.deepEqual(await js(`(${fit.panel.toString()})('${warnings}')`), []);
  }
  await js(`${button("2 warnings")}.click()`);
  await js("document.querySelector('[aria-label=\"Next entry\"]').click()");
  await showEntry("MINI-01", 3);
  // The transport takes two seconds to fade each time it has been shown, and the picture is captured without it: draw
  // and shoot every view first, then show it and check the fit in every view.
  for (const [theme, zoom] of THEMES_AND_ZOOMS) {
    await setView(window, [960, 600], zoom);
    await setTheme(theme);
    await expectOverlays(entries[1].lanes);
    await shoot(`playlist-min-${theme}${zoom === 1 ? "" : "-150"}.webp`);
  }
  for (const [theme, zoom] of THEMES_AND_ZOOMS) {
    await setView(window, [960, 600], zoom);
    await setTheme(theme);
    await js(
      "(() => { const h = document.querySelector('[role=group] [draggable]'); const r = h.getBoundingClientRect(); h.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 8, clientY: r.top + 8 })); })()",
    );
    await wait("document.querySelector('[role=menuitem]')");
    assert.deepEqual(
      await js(`(${fit.panel.toString()})('[role=menu]')`),
      [],
      `The playlist header menu must fit at ${zoom * 100}% zoom`,
    );
    await shoot(`playlist-header-${theme}-${zoom}.webp`);
    await js(
      "[...document.querySelectorAll('[role=menuitem]')].find(e => e.textContent === 'Information').click()",
    );
    await wait("document.querySelector('dialog[open]')");
    assert.deepEqual(
      await js(`(${fit.dialog.toString()})()`),
      [],
      `Information must fit the 960x600 window at ${zoom * 100}% zoom`,
    );
    await shoot(`playlist-information-${theme}-${zoom}.webp`);
    await clickButton("Close");
    await showChrome(window);
    assert.deepEqual(
      await js(`(${fit.page.toString()})()`),
      [],
      `The playlist viewer must fit the 960x600 window at ${zoom * 100}% zoom`,
    );
    // The transport and entry controls wrap onto further lines when the width runs out, and none leaves the window.
    const { missing, outside, lines } = await js(`(() => {
      const named = ['[aria-label=Play]', '[aria-label="Back 1 frame"]', '[aria-label="Forward 1 frame"]',
        '[aria-label="Previous entry"]', '[aria-label="Next entry"]', '[aria-label=Time]'];
      const rects = named.map((selector) => [selector, document.querySelector(selector)?.getBoundingClientRect()]);
      const tops = new Set(rects.filter(([, rect]) => rect).map(([, rect]) => Math.round(rect.top)));
      return {
        missing: rects.filter(([, rect]) => !rect?.width).map(([selector]) => selector),
        outside: rects.filter(([, rect]) => rect && (rect.left < 0 || rect.right > innerWidth)).map(([selector]) => selector),
        lines: tops.size,
      };
    })()`);
    assert.deepEqual(
      [missing, outside],
      [[], []],
      "Every transport and entry control is reachable",
    );
    if (zoom > 1)
      assert.ok(
        lines >= 2,
        `The entry controls and the transport must be on lines of their own: ${lines}`,
      );
  }
  await setView(window, [1100, 720], 1);
  await js("document.querySelector('[aria-label=Workspace]').click()");

  // The pointer, theme and zoom scenarios run on MINI-02's one lane, on frame 0.
  await js("document.querySelector('[aria-label=\"Previous entry\"]').click()");
  await showEntry("MINI-02", 1);
  await goToFrame(0);
  begin("playlist: overlays");
  const { point } = await overlays(window, { setTheme });
  begin("playlist: panels");
  await panels(window, { setTheme, shoot, showEntry, point });
  begin("playlist: objects");
  await objects(window, { setTheme, shoot });

  // The playlist's pane closes and the video opens again, as the one open item for the scenarios that follow.
  await js(`${panes}[0].querySelector('[aria-label="Close this pane"]').click()`);
  await wait(`${panes}.length === 0`);

  // A resolver that returns two playlists: the dialog's states and the tree they make.
  begin("playlist: multiplaylist");
  await multiplaylist(window);

  // Restore the video after the resolver scenario has replaced and closed its preview.
  const videoRow =
    "[...document.querySelectorAll('[role=treeitem]')].find((row) => row.textContent.startsWith('long_gop_h264.mp4'))";
  await wait(videoRow);
  await js(`${videoRow}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await wait(`${panes}.map((pane) => pane.ariaLabel).join() === 'long_gop_h264.mp4'`);
};
