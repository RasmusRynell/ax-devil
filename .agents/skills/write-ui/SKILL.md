---
name: write-ui
description: Build or change ax-devil's interface (windows, dialogs, panels, lists, buttons, fields, chips, spacing, colors, light/dark) in the React frontend. Use whenever adding or restyling application UI so it matches the rest of the app; overlays drawn on video are the render-catalog skill's.
---

# Writing ax-devil UI

One compact, restrained interface, one theme, readable in light and dark at browser zoom from 80% to 150% at the
960×600 minimum window size. A button is
a button: every control gets its look from the shared kit, never from classes written in feature code.
Components project backend state and never own it or do file, network or
decode work ([UI Lifecycle](../../../docs/domain/app-invariants.md#ui-lifecycle)).

## I need a UI element

1. **A kit component fits:** use it (table below).
2. **None fits:** compose the constants of `frontend/src/kit/look.ts` and import one only for the element no component
   can render. Constants: `CONTROL` + `EDGE` (outlined button), `PRIMARY` (the filled Enter action), `CONTROL_IN` +
   `CHOSEN` / `CHECKED` (label around a hidden radio / checkbox), `QUIET` (chrome without an outline), `FIELD`,
   `FIELD_IN`, `PILL`, `SQUARE`, `TONE` (by `Tone`), `KIND` (by `Kind`).
3. **A shape recurs, or two features need it:** add a block to `frontend/src/kit/`, built from `look.ts`, with an entry
   in `Gallery.tsx` (`#kit-gallery`, captured in both themes by `desktop/smoke-gallery.cjs`). It is not done without
   the Gallery entry.

| Need | Use (`frontend/src/kit/` unless noted) |
|------|-----|
| Action; the Enter action; icon-only; compact beside a field | `Button` (`type="submit"` is the Enter action and is filled with the accent; `label` without children makes it icon-only; `size="small"`) |
| Menu opener; folder button after a path field | `MenuButton`, `BrowseButton` |
| Borderless icon in a bar, header or over video | `IconButton` (`onCanvas` over video) |
| Icon (Lucide SVG in `assets/icons/`, listed in `icons.ts`) | `Icon`; colour a kind with `KIND` |
| Status tag, clickable tag | `Chip` (`tone`, `onClick`) |
| Any-number choice; one-of-many; mode switch; one-of-many by picture | `ToggleChip`, `ChoiceChips` in a `ChipRow`, `SegmentedControl`, `TileChoice` |
| Tabs over one panel; pages in a column beside it | `Tabs` (`orientation="vertical"`) |
| Group heading (count, note, aside, mark, fold) | `SectionCaption` (`mark`: `muted`, `accent`, a `Tone` or a `Kind`) |
| Sidebar view: header, action, scrolling body | `ViewPanel` |
| Captioned action rows | `RowList` |
| Banner with actions | `Banner`, its `actions` slot |
| Text input, drop-down, search | `TextField`, `Select`, `SearchField` |
| Bounded value, min/max range | `Slider`, `RangeSlider` (prefer over numeric min/max text inputs) |
| Checkbox, checkbox list, on/off applied at once | `Checkbox`, `CheckList`, `Switch` |
| Labelled rows in a dialog, labels in one column | `Form`: `FormInput`, `FormPath`, `FormSelect`, `FormCombo`, `FormCheck`, `FormRow` (any other control), `FormSection`, `FormStack`; rows take `required` and `error` |
| Modal with OK, then Cancel; OK while a required field is empty (`incomplete`, `onIncomplete`: OK looks off, still presses, and the form names the field) | `Dialog` |
| Question only a choice dismisses (Escape does nothing, Enter gives `defaultId`) | `ChoiceDialog` |
| Menu, context menu, free floating panel | `Menu`, `ContextMenu`, `Popup` |
| Panel of controls beside a button | `Popover` |
| Shortcut keys | `KeyChips` |
| Windows | Created by the shell (`desktop/main.cjs`); the frontend never opens one |

A control that handles keys the shortcuts also use (Space, Enter, arrows) wraps them in `ownKeys` (`kit/keys.ts`).

## Rules

- **Tokens only.** Sizes, spacing, radii, heights and colours come from `frontend/src/tokens.css` as Tailwind
  utilities (`bg-surface`, `text-muted`, `p-m`, `h-row`, `text-small`). No arbitrary values, inline styles or raw
  colours. Every colour is a light/dark pair; muted text has its own token, never reduced opacity. A fixed size comes
  from a text-size token so it grows with the zoom.
- **Restrained.** Outlined or quiet, and the one filled accent button of a dialog, its Enter action: no heavier rings, shadows or extra decoration. Every control is one
  row high (`h-row`) with a visible keyboard-focus ring and a muted disabled state; standalone icon controls over video use `size-target` (24 px minimum). Never add `transition-colors` across `light-dark()` theme controls (live `color-scheme` switches animate out of sync with surfaces).
- **Colour carries meaning, only:** accent marks chosen and checked controls, the current tab or row edge, a focused field and the primary action; active non-selected state (such as a filtered tab) uses a subtle corner indicator rather than tinting the whole tab background.
  Tones (`success`, `caution`, `danger`) mark status.
  Kind colours mark video, playlist, live and lane, the same on icons and caption marks everywhere. The field around
  video is white in light mode and near-black in dark mode. Controls over footage stay white on a dark scrim.
- **Bounded values use sliders.** Prefer `Slider` (single value, e.g. opacity) and `RangeSlider` (min/max range, e.g. score/confidence) over raw numeric min/max text inputs whenever bounds are known. Show `tabular-nums` readouts, and include compact domain endpoints (`0`/`1`) on `RangeSlider` where an open bound reads `Any`.
- **Clear interactive affordances & active summaries.** Inline expandable help or disclosures use an accent trigger with `chevron-right` / `chevron-down`, never muted plain text. When a tab or header badge counts active overrides that may scroll below the fold, surface a compact `Active:` summary with a direct `Clear` action at the top of the panel.
- **Terse copy.** No taglines, helper text or secondary labels; fix the layout instead. Icons, not glyphs (`×`, `⋯`);
  icon-only controls carry a label. An ellipsis `…` means work in progress (`Loading…`) and appears in no command,
  button, tooltip or placeholder.
  Menu items, commands and dialog titles use Title Case; buttons, fields and headings use sentence case.
- **Keyboard first.** Every action is reachable by keyboard; Escape closes, Enter runs the default. Global shortcuts yield to focused text-editing inputs, native range sliders and focused buttons (`shortcutTarget.ts`). Interactive scrubbers (`PresenceStrip`) expose `role="slider"` keyboard control.
- **Fit.** Let dialogs and popovers use available width before adding height or scrolling. Put independent groups
  or repeated controls side by side when they fit; stack them as space narrows. Let short dialogs hug their content.
  Each page opens without scrolling, clipping or squeezed fields at normal size and at 960×600 with 150% zoom.
  Split dense pages into tabs or groups. Scroll only content that grows with the
  user's data; long lists (sidebar trees, Objects, Events) are virtualized.
- **Pointer sharing.** Give an element that others should see the pointer on a stable `data-cursor-id` inside a
  `data-cursor-region`, named like its neighbours (`menu:<label>`, `row:<id>`, `tab:<item>`, `transport:<control>`,
  `share…`, `sessions:…`). Popups and dialogs are regions of their own and share no pointer.
- **A new user preference** is a row in the [settings table](../../../docs/architecture/access.md#settings), applied live when possible.

## Verify

Run in isolation per [testing](../../../docs/runbooks/testing.md#desktop-suite-and-screenshots). `make test-desktop`
writes `artifacts/screenshots/` in both themes; add your surface as a scenario (`desktop/smoke-<name>.cjs`, listed in `desktop/smoke-groups.cjs`) or to the Gallery and its fit
check at the 960×600 window minimum and 150% zoom. Open the screenshots (`.webp`): nothing clipped, overlapping or unreadable, and the new UI
matches its neighbours. Test behaviour and cut-offs, not fonts, colours or paddings. Report
which screenshots you looked at and what a virtual display cannot show.
