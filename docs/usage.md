# Using ax-devil

## Install

Download the package for your system from [GitHub Releases](https://github.com/RasmusRynell/ax-devil/releases).
Builds are unsigned. Windows SmartScreen or macOS Gatekeeper may block the first launch.

- **Debian/Ubuntu x64:** `sudo apt install ./ax-devil-*-linux-amd64.deb` adds `ax-devil` to `PATH`, creates
  an application menu entry and registers `ax-devil://` links.
- **Linux x64 without root:** `chmod +x ax-devil-*-linux-x86_64.AppImage` and run the AppImage. For terminal use,
  move it to `~/.local/bin/ax-devil`. Without FUSE, pass `--appimage-extract-and-run`. If Ubuntu blocks
  Chromium's sandbox, prefer the Debian package over disabling the sandbox.
- **Windows x64:** run the `.exe` installer (no admin rights needed) or unpack the portable `.zip` and run
  `ax-devil.exe`.
- **macOS (Apple Silicon):** open the `.dmg` and copy `ax-devil.app` to `/Applications`. If Gatekeeper blocks
  a build you trust, use **Open Anyway** in System Settings under Privacy & Security. For terminal use,
  symlink `/Applications/ax-devil.app/Contents/MacOS/ax-devil` into a folder on `PATH`.

## Connecting a chat

Use the local desktop's MCP configuration with a chat that supports stdio servers. The server
provides its own instructions. Copy the configuration again if you move the app. Both programs
must run as the same user with the same state folder.

For chats with terminal access, `ax-devil mcp --help` shows how to guide the window without server
setup. The installed CLI prints its offline [agent skill](../.agents/skills/ax-devil/SKILL.md)
with `ax-devil skill` or installs it in your chat's skills folder with `ax-devil skill --install <SKILLS_DIR>`.

Quick Setup asks once per device. With access on, chats under your account can operate the window
and its plugins without a separate prompt. They can select a window by title and focus. Closing or
reloading it ends the connection. Stopping the agent turns access off across this device.

Your AI provider may receive MCP screenshots, including video by default. Turning off video sharing
blacks out video and thumbnails and hides unverified plugin images and canvases. Overlays, text,
file names and other data remain visible. This choice applies to all local windows on this device
and only to ax-devil's MCP screenshots. Other screen capture tools and file access are unaffected.

## Comparing overlays

For a frame-by-frame comparison, attach both results to **one recording**. Its lanes share playback, zoom and
pan. Two recordings opened side by side have independent clocks, even if they point to the same file.

Built-in decoders read Axis ADF, ONVIF XML, CVAT, UVG-VCM and [MOT annotations](datasets/mot-challenge.md).
`ax-devil list-handlers` includes [installed plugins](plugins.md). If an extension such as `.json` could mean
several formats, specify a decoder for **every** overlay, in order. For example, with two CVAT exports:

```bash
ax-devil local --video recording.mp4 \
  --overlay baseline.xml --handler-type CVAT \
  --overlay candidate.xml --handler-type CVAT
```

If boxes appear early or late, check how each lane matches samples to frames. Matching by frame number assumes
the same frame sequence; matching by timestamp assumes compatible clocks. In a playlist, changing a lane's
matching applies across entries, not just to the clip on screen.

## Workspaces

A `.ax-devil.workspace` file saves what to open, bookmarks, notes and review progress, not copies of the media.
The backend needs access to the original files and any required plugins when it reopens the workspace.
Bookmarks belong to recordings and playlist entries, not live streams.

Workspaces and recovery copies save camera and broker passwords only as `$NAME` references to environment
variables on the backend. A password typed directly, including one in a stream URL, lasts for this session.
Enter it again after reopening. Hosts, usernames and file paths may still be visible in the file.

## Remote access and sharing

- A **Join Link** lets anyone who has it join one session as a Guest. Guests follow the presenter or, if allowed,
  explore independently without changing the presenter's view. They do not need copies of the recordings.
- A **Server Password** grants Owner access to the backend, not just one session. Do not give it to spectators.
- There are no user accounts or per-device identities. One machine runs the backend and owns all files, cameras,
  plugins, and Global settings; User settings stay local to each computer.
- Owners in the same session control one Presenter View. Guests alone cannot keep the session alive.
- Remote connections require an installed package or release build (`make build`); development builds do not serve an
  embedded frontend to other machines.
- Direct LAN sharing uses HTTPS. Verify self-signed certificates with the host. Plain HTTP exposes credentials.
- A remote Owner password configured in settings is write-only, persists across restarts, and is never included in
  copied remote-access links. Without one, ad-hoc remote access generates an in-memory password that rotates on restart
  or toggle and disconnects existing remote Owners.
- For role boundaries, route permissions, and settings scopes, see [docs/architecture/access.md](architecture/access.md).

## Favorites

- Favorites are shared by the backend's Owners across workspaces. Saving one does not run it. Launching a video,
  playlist or live stream creates an independent workspace item. Use defaults or `$NAME` references for live
  usernames and passwords. Plugin actions use the installed plugin and, when needed, the active viewer.

## Export

- Packaged Linux and Windows builds need a one-time Cisco download through `curl` for MP4. On the backend machine, as the
  user running ax-devil, close the app, run `ax-devil openh264 enable`, then reopen it. MP4 works offline
  after setup. `ax-devil openh264 disable` removes the module with the app closed. Playback and PNG need no download.
  [OpenH264 Video Codec provided by Cisco Systems, Inc.](https://www.openh264.org/BINARY_LICENSE.txt)
- Export (video with overlays, or a PNG of one frame) runs on the machine that runs the backend and needs Electron
  there; it needs no display. A window on another machine types a path on that server. It draws on the graphics card
  when it can, else in software; `AX_DEVIL_RENDER_GRAPHICS=software` starts in software.
