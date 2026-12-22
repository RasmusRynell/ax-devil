# Build from source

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

`make help` lists every target; there is no separate setup step. See the [testing runbook](runbooks/testing.md).

## Alongside an installed package

Keep the `make web` link private: it grants full Owner access. After a backend restart, open the new link.

The installed `ax-devil` defaults to port `7330`, while `make desktop` and `make web` default to backend port `7332`
(UI `7331`) and skip the single-instance lock and `ax-devil://` registration, so both can run at once without extra
flags. They still share the same config, plugins, state and cache directories; use an isolated home (see `make help`
and [test isolation](runbooks/testing.md#tests-never-touch-the-users-files-or-session)) to keep a checkout run separate from your installed settings
and plugins.

## Contributing

Start with [AGENTS.md](../AGENTS.md), then the
[architecture overview](architecture/overview.md) and [module map](architecture/module-map.md).

To check staged text before committing, run `ln -s "$PWD/scripts/pre-commit" "$(git rev-parse --git-path hooks)/pre-commit"`
from the repo root. If you already have a pre-commit hook, call `scripts/pre-commit` from it instead.
