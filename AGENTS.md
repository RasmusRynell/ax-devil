# AGENTS.md

## Who You Are Helping

Work out from the request which of two people you are helping; it decides what to read and what you may change.

- **Using ax-devil**: opening recordings, connecting cameras, comparing results, restyling overlays, or making
  ax-devil read their own data. For a walkthrough in the open window, use ax-devil MCP immediately.
  Call known tools directly, including deferred ones. Use `compare` for two results, `review_frames`
  for a selected object or known frames, and `show_setting` for settings.
  Use `perform` for a known path, `start` when only the first safe click is clear, or `observe` to find
  controls. The `ax-devil` skill has details and a CLI fallback.
  For building or running CLI commands, read the `use-cli` skill;
  for their own data, read [plugins](docs/plugins.md) and the `write-plugin` skill. Their catalogs and plugins live outside
  this repository; leave the app's source unchanged. If what they want needs an app change (a bug or missing
  feature), say so and ask before switching to development.
- **Developing ax-devil**: changing the app's code, tests, docs, or built-in plugins and catalogs. Follow everything
  below, read the docs under Read Next, and finish with the Done checks.

Plugins belong to both. A plugin for the user's own data is a separate package outside this repository. A plugin
shipped with ax-devil is development.

## Compatibility

Before changing a saved format, identity, CLI, link or plugin contract, read
[release compatibility](docs/architecture/overview.md#release-compatibility). Remove obsolete internals and
never-released shapes freely. Preserve the meaning of released inputs.

## Agent Skills

Task-specific instructions live in `.agents/skills/<name>/SKILL.md`. For in-app walkthroughs the MCP tools
carry the quick instructions. For other tasks read the matching skill first. `.claude/skills` links to the same folder for Claude Code.
Add no `CLAUDE.md` or agent definitions: this file is the one entry point.
When writing or editing a skill or this file, the `writing-for-agents` and `write-a-skill` skills help if your agent
has them; they are optional and not part of this repository.

| Skill | Use it when |
|-------|-------------|
| `.agents/skills/ax-devil/SKILL.md` | Guiding a user or operating their open ax-devil window over MCP |
| `.agents/skills/review/SKILL.md` | Reviewing changes for real problems, module depth, architectural ownership, tests worth merging, and documentation placement |
| `.agents/skills/write-tests/SKILL.md` | Deciding whether a test is worth having, deleting tests, writing regression coverage, changing assertions, or repairing flaky tests |
| `.agents/skills/write-ui/SKILL.md` | Adding or restyling application UI: windows, dialogs, panels, fonts, spacing, colors |
| `.agents/skills/write-plugin/SKILL.md` | Making ax-devil read an overlay format it does not: writing, checking and installing a plugin |
| `.agents/skills/use-cli/SKILL.md` | Building, verifying, or running `ax-devil` CLI commands for local videos, overlays, playlists, live streams, or workspaces |
| `.agents/skills/verify-headless/SKILL.md` | Running the app, a command or the screenshot harness in isolation and inspecting the result |

## Agent Requirements

- Every agent and subagent working in this repository must read this file before making project changes.
- Every agent and subagent that reads, edits, reviews, or generates code must follow the Rust and TypeScript
  guidance in this file.
- Code that does not follow the guidance in this file will be rejected without exception.
- All code generated in this repository will be evaluated by both a human reviewer and another AI agent.

## Rust and TypeScript Guidance

### Baseline

- Rust edition 2024 on the toolchain pinned in `rust-toolchain.toml`; one Cargo workspace.
- TypeScript in strict mode with React, built, linted, formatted and tested through Vite+ (`vp`).
- Node 24 (`.node-version`) and the pnpm named by `packageManager` in `package.json`; one pnpm workspace with one
  root lockfile.

### Commands

```bash
make check       # The gate: every static check, then every test suite
make check-fast  # Formatting, lint, clippy, types, architecture; file-size check on changed files; no tests
make format      # cargo fmt, Vite+ format and lint fixes
make test        # Every suite on an isolated home; test-frontend, -backend, -integration, -desktop run one
make desktop     # Launch the app with live reload (interactive launches are for the user)
make help        # Every target, with its arguments
```

Targets install what they need on first use; there is no setup step. Use the Make targets rather than parallel
entry points, and keep reusable build and test steps in the Makefile.

### Code Rules

- rustfmt and the Vite+ formatter own formatting; `cargo clippy -D warnings` with the workspace lints and the Vite+
  linter with type-aware rules must pass. Do not silence a lint without a comment saying why.
- Keep each file under 5,000 tokens (bytes / 4); `make check` rejects larger files and prints how to split them.
- App code never prints: no `println!`, `eprintln!` or `dbg!` in Rust, no `console` in the frontend (lints enforce
  it). Report through the UI or the logger.
- Build strings with `format!` and template literals, not concatenation.
- Give public Rust items `///` docs (the `missing_docs` lint enforces it) and exported TypeScript functions and
  components a `/** */` comment.
- Every `unsafe` block carries a `// SAFETY:` comment stating the invariant it relies on.
- Errors are values: return `Result` with a user-facing reason; `unwrap` and `expect` only in tests or where a
  comment proves the case impossible.
- Add a dependency only when justified; it must pass the license allow list in `deny.toml`.
- Prefer minimal diffs. Do not refactor beyond what the task requires.

### Design Guidance

- Prefer simplicity over abstraction and clarity over cleverness.
- Before adding a special case, step back and ask whether a simpler, general design would handle it, and future cases like it, without branching.
- Prefer data structures that make the problem trivial over code that manages complexity.
- Often all you need is the right data in the right collection.
- If multiple places need the same display or behavior decision, move that decision into the model instead of repeating conditional logic.
- For closed sets used across the app, prefer typed domain objects (Rust enums, TypeScript string-literal unions) over raw strings when that removes duplicated branching.
- Treat switching on runtime types (`Any` downcasts, `instanceof`, matching on a type tag to pick behavior) as a code smell. When you find yourself routing by type, ask whether the object can answer the question itself (a trait method), or whether a uniform collection such as a set or map keyed by the object removes the branching entirely.

### Done

- For code, test, dependency or build-configuration changes, `make check` must pass before every push; never push on
  a failing one. It includes every test suite, so do not also run `make test`. While working, run the checks and tests
  that fit the change, as you go: the narrowest one that would catch the problem (`make check-fast`, one suite), and
  never a slow check again when nothing it covers has changed. On Linux, CI splits `make check` between `check`
  (everything except the desktop suite) and two `Desktop` jobs covering all smoke groups. The per-OS `package`
  jobs build and smoke-test the packaged app.
- For prose-only documentation or agent-instruction changes, validate affected links, examples, and consistency,
  instead of running the application checks.
- Tests: delete the tests of code you remove, merge or change before writing new ones. Add a test only for a deep
  module or a rule with real user consequences, once, at the layer that owns it (see the write-tests skill). A change
  that removes or merges code leaves test lines flat or lower; a net increase needs a stated reason.
- Docs: most changes need no doc edit. Before adding to a doc, apply the placement rule under Where A Fact Belongs and delete
  or collapse what the new text makes redundant. Net doc growth needs a stated reason.
- UI changes: inspect both themes from `make test-desktop` and update fit coverage as described in the `write-ui` skill.
- Rendering changes: oracle canonical rows (`fixtures/oracle`) and in-stack goldens reviewed; a benchmark when on the hot path.

## Project Guidance

### Purpose

Desktop app for inspecting Axis camera streams, offline video, and analytics overlays: a Rust backend, a React
frontend and an Electron shell.

### Project Commands (interactive app launches are for the user)

```bash
make desktop    # The app in an Electron window, debug backend, live reload
make web        # The same app in a browser at http://127.0.0.1:7331
make build      # Release build with the frontend embedded
```

### Project Rules

- Keep device credentials out of the repo. Use `AX_DEVIL_TARGET_*` env vars or config overrides.
- In pull request descriptions, identify tested devices only by device model; omit IP addresses, usernames, passwords, and firmware versions.
- Tests must never read or write the user's real files. Every suite runs through `scripts/isolated`, which gives it
  its own home and XDG folders and fails if the user's own ax-devil files change; a test that needs files uses its
  own temporary folder (see `docs/runbooks/testing.md`).
- Agent verification runs in isolation, GUI work on a private Xvfb display (`scripts/isolated --display`). Never use the
  user's desktop, focus, keyboard, mouse, or desktop screenshots for testing. Follow `docs/runbooks/testing.md`;
  report checks that cannot run in isolation. Use separate ports (`PORT`, `UI_PORT`) when a session may already be
  running, stop only processes you started, and put evidence in `artifacts/`.
- When changing names, structure, or shared terminology, carry the change through code, tests and comments. Update a doc only where it states a rule the change affects.
- Documentation follows the placement rule below. The default for a feature or fix is no documentation change.

### Where A Fact Belongs

Write down only what reading the code would not tell you: a rule, a boundary, a decision and its reason, or a
one-sentence summary of a large piece. Do not restate what a type, a test, or a docstring already says. The why of a
change goes in the commit message, not a doc.

A fact lives at the narrowest layer that covers every reader who needs it:

| Who must know it | Home |
|------------------|------|
| Code in two or more modules | `docs/architecture/` for how things fit together, `docs/domain/invariants.md` for rules that must stay true |
| One module | That module's `README.md` in its crate or frontend folder (create a short one if needed) |
| One type or function | Its doc comment or a comment at the surprising line |
| Already enforced by a type, validation, or test | Nowhere |
| Someone using the app | `README.md`, `docs/usage.md`, `docs/plugins.md`, `docs/datasets/`, only for a rule or a thing the UI and `--help` cannot show. Never list routes, menus, shortcuts, buttons, gestures or flags, or describe UI the user sees directly |

Each fact has one home; link to it instead of repeating it. When a fact moves layers, delete it from the old home.

### Read Next

Read what the task needs: `docs/architecture/module-map.md` (where code belongs), the `docs/domain/invariants.md`
sections for the area you change and `CONTEXT.md` (terms); `docs/architecture/overview.md` for seams and data flow;
`docs/architecture/access.md` (who may do what, where a setting lives; read before adding a route, a setting or a
session field);
`docs/runbooks/testing.md` to run or write tests.
