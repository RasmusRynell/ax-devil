<p align="center">
  <img src="assets/ax-devil-banner.png" alt="ax-devil: Axis camera viewer with analytics overlays" width="100%" />
</p>

**ax-devil** is a desktop app for viewing live Axis camera streams and offline recordings together with analytics
overlays, inspecting objects frame by frame, and comparing results side by side.

> **Being rebuilt.** This branch is a from-scratch rewrite in Rust, React and Electron; it plays local recordings
> with analytics overlays, comparison lanes and playlists, and supports shared sessions. Saved workspaces, live
> cameras, inspection and export remain unfinished. What it will do and in which
> order is in the [rebuild playbook](docs/rebuild/README.md); progress is in [docs/parity.md](docs/parity.md). The
> Python app it replaces is readable at commit `e31a7453`.

## Install

Download the package for your system from the
[GitHub Releases](https://github.com/RasmusRynell/ax-devil/releases) page. Builds are unsigned.

- **Linux (Debian/Ubuntu `.deb`, recommended)**: `sudo apt install ./ax-devil-*-linux-amd64.deb`. Puts `ax-devil` on
  `PATH`, adds the application menu entry and registers `ax-devil://` links.
- **Linux (`AppImage`, no root required)**: `chmod +x ax-devil-*-linux-x86_64.AppImage` and move it to
  `~/.local/bin/ax-devil` for terminal use. Without FUSE pass `--appimage-extract-and-run`; on Ubuntu 24.04+ pass
  `--no-sandbox` if Chromium's sandbox refuses to start.
- **Windows (`.exe` installer or portable `.zip`)**: run `ax-devil-*-win-x64.exe` (installs per-user without admin
  rights) or unpack the `.zip` and run `ax-devil.exe`.
- **macOS (Apple Silicon `.dmg`)**: copy `ax-devil.app` into `/Applications` and clear quarantine with
  `xattr -dr com.apple.quarantine /Applications/ax-devil.app`. For terminal use, symlink
  `/Applications/ax-devil.app/Contents/MacOS/ax-devil` into a folder on `PATH`.

## Build from source

Requirements: Make, Node 24 (`.node-version`), the pnpm in `package.json`, curl, a C toolchain (`cc`) with clang and
`pkg-config`, and the FFmpeg 6.1+ development libraries (`libavcodec`, `libavformat`, `libavutil`, `libswscale`;
Debian/Ubuntu: `libavcodec-dev libavformat-dev libavutil-dev libswscale-dev`, macOS: `brew install ffmpeg`). Linux,
macOS and Windows (in Git Bash) build and package; the desktop tests need Linux with Xvfb. Rust comes from
[rustup](https://rustup.rs) if installed; otherwise `make` installs the pinned toolchain inside the checkout on first
use.

```bash
make desktop   # The app in an Electron window, with live reload
make web       # Open the private Owner link printed in the terminal
make build     # Release build: target/release/ax-devil with the frontend embedded
make check     # The gate: every check and test suite
```

`make help` lists every target; there is no separate setup step. Testing is described in
[docs/runbooks/testing.md](docs/runbooks/testing.md).

### Alongside an installed package

Keep the `make web` link private: it grants full Owner access. After a backend restart, open the new link.

The installed `ax-devil` defaults to port `7330`, while `make desktop` and `make web` default to backend port `7332`
(UI `7331`) and skip the single-instance lock and `ax-devil://` registration, so both can run at once without extra
flags. They still share the same config, plugins, state and cache directories; use an isolated home (see `make help`
and [docs/runbooks/testing.md](docs/runbooks/testing.md)) to keep a checkout run separate from your installed settings
and plugins.

## Contributing

Start with [AGENTS.md](AGENTS.md), which coding agents and people follow alike, then the
[architecture overview](docs/architecture/overview.md) and [module map](docs/architecture/module-map.md).

To check staged text before committing, run `ln -s "$PWD/scripts/pre-commit" "$(git rev-parse --git-path hooks)/pre-commit"`
from the repo root. If you already have a pre-commit hook, call `scripts/pre-commit` from it instead.

## License

[MIT](LICENSE). Icons: [Lucide](assets/icons/LICENSE), ISC.
