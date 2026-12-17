# Using ax-devil

## Access, Sharing, and Remote Use

ax-devil has two roles and no user accounts or per-device identities:

- **Owner**: full access to the backend machine's files, cameras, plugins, settings, and sessions. A connection is an
  Owner when it comes over localhost (the local desktop app) or presents the **Server Password**.
- **Guest**: holds a session **Join Link** (`#join=<id>.<secret>`). Scoped to that single session: never sees Global
  settings, secrets, or server file paths, never runs plugin code on the server, and cannot keep a session alive on its
  own.

### Using multiple computers as Owner

One machine runs the backend; any number of Owner connections (browser or desktop app) can connect to it at once:

- Every Owner works against the backend machine's files, cameras, plugins, and Global settings. User settings (theme,
  text size, etc.) stay local to each computer.
- All Owners in the same session share one Presenter View — whichever computer acts drives it. The session stays alive
  as long as at least one Owner is attached.
- Any Owner (local or remote) can start or stop sharing a session and copy Guest join links.
- Remote connections require an installed package or a release build (`make build`); development builds do not serve an
  embedded frontend to other machines.

### Setup

**1. Desktop app with persistent remote access (Settings):**

If you normally launch ax-devil from the desktop or CLI (e.g. `ax-devil playlist ...`) and want to connect from another
computer at any time with your own password:

- Open **Settings -> Remote access**, set **Owner password** (printable ASCII without spaces, or a `$NAME` environment
  variable such as `$AX_DEVIL_SERVER_PASSWORD`), and enable **Allow remote access on startup** (off by default).
- Every launch opens the LAN listener (`0.0.0.0:7340`) automatically using that password. The password is write-only
  and never shown in the Remote access link.
- From your other computer, open `http://<host>:7340` in a browser (or use Connect to Server in the desktop app) and
  enter the password.

**2. Ad-hoc from the desktop app (one-time link):**

- If no Owner password is set in Settings, enable **Allow remote access** in the Sessions sidebar's Remote access tab.
  This opens the LAN listener (`0.0.0.0:7340`) and generates a copyable `#password=...` Owner link.
- Open that link on your other computer (browser or desktop app Connect to Server).
- The generated password lives in memory only: restarting the app or toggling remote access off and on rotates it and
  disconnects existing remote Owners.

**3. Dedicated headless server (`serve`):**

```bash
AX_DEVIL_SERVER_PASSWORD='your-password' ax-devil serve --bind 0.0.0.0 --port 7340
```

- `AX_DEVIL_SERVER_PASSWORD` must be printable ASCII without spaces; omit it to generate a random password printed on
  startup.
- Outside a trusted LAN, put a TLS reverse proxy in front and pass `--public-url https://... --behind-proxy`.
- Connect from any computer as Owner:
  - **Browser**: open `http://<host>:7340/#password=<password>` (the `#password=` fragment is moved into session storage
    and removed from the address bar), or open `http://<host>:7340` and enter the password.
  - **Desktop app**: run `ax-devil app --server http://<host>:7340`, or use Connect to Server with the server URL and
    password (or paste the `#password=...` link).

### Sharing with others (Guests)

From any Owner window (local or remote), start sharing the session and hand out its `#join=<id>.<secret>` link. Guests
open it in a browser or the desktop app. Whether Guests can only watch or also explore independently — and whether
read-only plugin views are exposed to them — is controlled per session.

For the full security and architecture rules (routes, projections, settings scopes), see
[docs/architecture/access.md](architecture/access.md).

## Offline history

- Offline history belongs to the backend and is shared by its Owners, not Guests. It keeps the last 20 distinct
  video and playlist setups added from the app or CLI. Favorites stay outside that limit. Reusing a setup reads
  the source files again; editing the setup does not change copies already added to a workspace.

## Export

- Export (video with overlays, or a PNG of one frame) runs on the machine that runs the backend and needs Electron
  there; it needs no display. A window on another machine types a path on that server. It draws on the graphics card
  when it can, else in software; `AX_DEVIL_RENDER_GRAPHICS=software` starts in software.
