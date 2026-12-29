# Testing

See the [write-tests skill](../../.agents/skills/write-tests/SKILL.md) for what to test and the
[oracle fixtures](../../fixtures/oracle/README.md) for reference outputs and comparison rules.

## Running tests

```bash
make test                          # Every suite
make test-frontend TEST=App        # React component tests (Vitest, jsdom); TEST filters by name or file
make test-backend CRATE=scene TEST=info  # Rust tests, one crate or all, without and with the embedded frontend
make test-integration              # Development supervisor (starts the services, stops the whole tree) and the desktop's argument forwarding
make test-desktop SMOKE=media     # Electron app on a private display, SMOKE picks groups or scenarios; screenshots in artifacts/screenshots/
make bench                         # Rust benchmarks (sample item encode); numbers on stdout, nothing asserted
make bench-export                  # Export speed through the real render page, SwiftShader and GPU; numbers on stdout
make check                         # The gate: every static check, then every suite
make check-fast                    # Static checks only, file-size check on changed files only
```

Targets install what they need and exit after one run. The first run downloads the Rust toolchain (into
`.cargo-cache/` and `.toolchain/` when no `rustup` is on `PATH`), crates, npm packages, Watchexec and cargo-deny (built
into `.tools/` unless `PATH` has Watchexec 2.x, or cargo-deny at the Makefile's pinned version) and the Electron binary
(into the user's download cache). After that, every target runs offline as long as `Cargo.lock`, `pnpm-lock.yaml`,
`rust-toolchain.toml` and the pinned tool versions in the Makefile are unchanged. Test output and evidence go in
`artifacts/`. The system FFmpeg libraries and clang that the
`media` crate builds against are prerequisites no target installs ([build from source](../building.md)).

Debug and test builds carry line tables only (backtraces keep `file:line`; dependencies have none) to keep `target/`
small. For a debugger, add `--profile dev-full` to a `scripts/cargo` build or test; it builds into `target/dev-full`.

A crate's integration tests are one binary, `tests/it/main.rs`: add a file there and a `mod` line, not a new `tests/*.rs`. The root crate keeps the tests that set environment variables in two more, `tests/export/` and `tests/live_transport.rs`.

## Tests never touch the user's files or session

Every suite runs through `scripts/isolated`:

- `HOME` and the XDG config, data, cache, state and runtime folders point into a fresh temporary folder, removed
  afterwards. Toolchains keep their real locations. Tests therefore load no user plugins, and the private settings
  turn the startup network scan off; devices and transports are faked.
- `DISPLAY`, `WAYLAND_DISPLAY` and the session bus are unset, so nothing can reach the user's desktop.
- `--display` starts a private Xvfb server for that run only (`xvfb-run -a`), so parallel runs never share a display
  or compete for focus. The Linux `native` smoke group opts into `--window-manager`: Openbox manages that private
  display and XTest drives native input through Python. Missing Openbox, Python or XTest fails the run. Other groups
  keep plain Xvfb; neither path falls back to the user's display.
- Before and after, it records path, size and modification time under `~/.ax_devil` and the `ax-devil` folders in
  the user's XDG config, data, cache and state homes, and fails the run if anything changed.

Run any ad-hoc GUI check the same way: `make app ISOLATE=1 ARGS=...` runs the release app on a private display and
`make cli ISOLATE=1 ARGS=...` the backend. What a virtual display cannot verify (physical GPU, compositor, other window managers, fractional scaling on a real screen) is reported as
not run.

What an ad-hoc check creates outside `artifacts/` and the run's temporary folder is removed when the check finishes
(anything over ~100 MB first), and no process it started (test runner, Electron, browser, dev server) is left running.

## Export end to end

`tests/export/export.rs` and `tests/export/catalog_check.rs` run the real Electron render page, forced to SwiftShader so pixels do
not depend on the machine's graphics (`AX_DEVIL_RENDER_GRAPHICS=software`), through the routes and the command, and
read the written MP4 and PNG back with `media`. They skip, saying why on stderr, when Electron or the built render
page is missing; `make test-backend` builds both and sets `AX_DEVIL_REQUIRE_ELECTRON`, which makes a skip a failure.

## Plugin tests

`crates/plugins/tests` and `tests/it/plugins.rs` run the plugins in `fixtures/plugins` as real processes. The
Python ones need `python3`; without it those tests skip, saying why on stderr, unless `AX_DEVIL_REQUIRE_PYTHON` is
set, which makes the skip a failure.

## Desktop suite and screenshots

`make test-desktop` builds the debug backend and runs the smoke scenarios in the Electron window. A scenario is
`desktop/smoke-<name>.cjs` exporting `run(ctx)`, listed once in `desktop/smoke-groups.cjs` (the launcher refuses a
scenario in no group). A group is one fresh app launch and runs its scenarios in order, each inheriting the state the
one before left, so add a scenario after the one whose state it needs. `SMOKE=<token>` names a group, which runs whole,
or a scenario, which runs with the ones before it in its group; without it every group runs. Each scenario has its own
timeout, shorter than the launch's own deadline, so a hang fails by scenario name. Screenshots are captured only after the compositor has drawn a frame for
the current state; capturing earlier fails. In smoke
mode the desktop's listener for other machines takes a free loopback port through the hidden `--share-address`, so
nothing leaves the machine. `desktop/fit-coverage.test.cjs` fails until each new dialog names the scenario that fit-checks it, or a reason for exclusion. `desktop/smoke-hygiene.test.cjs` fails if a smoke script uses raw Electron input or geometry calls instead of `desktop/smoke-input.cjs` / `desktop/smoke-kit.cjs`.

## Sharing across two machines

Automated checks cannot cut a real network or open a real LAN listener, so run this by hand on release builds
(`make build`; a development build serves no frontend) when sharing changes. Host A and host B must reach each other.

1. On host A, start sharing in the Sessions view of the app. Alternatively run `ax-devil serve --bind 0.0.0.0` on
   A, open its printed link in a browser on B and start sharing there.
2. On B, open the HTTPS join link in a browser and then with `ax-devil app --server <link>` or
   `ax-devil://open?url=<encoded link>`. Verify any self-signed certificate with A before accepting it.
3. Check that both cursors show on each side and that follow, explore and Follow presenter behave as in the smoke
   scenario.
4. Cut a Guest's network for 10 s: it resumes with the same Guest N. Cut it for 60 s (the server notices after 25 s
   and holds the seat 30 s more): the owner's list drops the seat.
5. With the owner in a browser on B and the server on A, cut B's network for 10 s: the session continues, with the
   Guests seeing the owner away meanwhile. Cut it for 60 s: the session ends and Guests are told the owner
   left (`OwnerGone`).
6. With a desktop owner, close its window without stopping sharing: Guests must not stay on a live session. They see
   the owner away and then the session end, or lose the connection once the app's backend has stopped.

## Fixtures

Committed inputs live in `fixtures/` with their provenance and license. Each test owns its temporary files and
caches; nothing is shared between tests through the filesystem.

`fixtures/session/` holds Session Docs, steps and seat rights written by the backend's own projection (`src/session/frontend_fixtures`). Backend tests compare them without writing; regenerate explicitly with `UPDATE_GOLDENS=1 make test-backend TEST=frontend_fixture`. Session and catalog feed fixtures share the same containment checks and update path. Frontend tests take backend-derived values from them through `frontend/src/session/fakeScenario.ts`; a new shape is a new scenario in `src/session/frontend_fixtures`, never built or patched in TypeScript. A command a test sends changes the fake's Doc only through a recorded step; one with none fails the test unless it is in `UNRECORDED` in `fakeSession.ts` (random ids or file work, so no live edit).

## CI

[CI](../../.github/workflows/ci.yml) runs on pull requests, pushes to `main` and `rewrite`, and `v*` tags.
Only superseded PR runs are cancelled. For `rewrite` into `main`, [the plan](../../scripts/ci-plan.cjs) reuses the
exact push run when its tree matches the proposed merge. If the trees differ or no run is found, the PR runs everything.
Require `Ready for main` on `main` to gate merges on both the suite (including any reused result) and the Mac package.

- `check` (Ubuntu 24.04) runs `make check SKIP_DESKTOP=1`: every check and suite except the desktop one. It builds
  and tests against the Linux package's FFmpeg recipe (`FFMPEG_DIR`, separate caches per Ubuntu version) and installs clang
  for the `media` crate's bindings. The make target fails when its checks leave generated files changed. Only pushes save the Cargo cache;
  pull requests restore it (a copy per pull request ref would pass the repository's 10 GB cache cap).
- Two `Desktop` jobs split the groups by their time budgets. Each runs `make test-desktop` once with a comma-separated
  `SMOKE` selection. Each group still gets a fresh launch, private home, display and verdict.
- `Windows source` runs `make check SKIP_DESKTOP=1` on a disposable runner. The backend tests still launch Electron,
  so they need a separate Windows desktop even with the isolated profile.
- `package` runs `make package` and `make smoke-packaged` against a pinned shared FFmpeg built from source by
  [ffmpeg-build.sh](../../scripts/ffmpeg-build.sh). Linux and Windows run on every tree. Apple Silicon runs on PRs into
  `main`, pushes to `main` and release tags. If GitHub cannot assign a Mac, rerun the failed jobs. Logs and screenshots
  are best-effort uploads. Package uploads are required. Windows builds the libraries in MSYS2
  MINGW64 with make, nasm, pkgconf and mingw-w64-x86_64-gcc, then packages from Git Bash with `FFMPEG_DIR` set.
  Linux packaging needs NASM and zlib development headers. Packaged export tests install Cisco's module
  on the runner, outside caches and release assets. Tests against the optional build use `AX_DEVIL_TEST_OPENH264`
  pointing to the verified module for that platform, copied into each isolated data home.
- Tag a commit on `main` with `v` and the root Cargo package version. `make verify-release-version TAG=v1.2.3`
  previews the matching changelog entry. Tag CI uses it to draft the release with all five packages and checksums
  after the other jobs pass. A version with a prerelease suffix produces a GitHub prerelease.

Node is pinned in `.node-version`, pnpm in `packageManager`, Rust in `rust-toolchain.toml` and actions by commit SHA.
