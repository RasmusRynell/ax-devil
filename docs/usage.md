# Using ax-devil

## Remote access and sharing

- There are no user accounts or per-device identities. One machine runs the backend and owns all files, cameras,
  plugins, and Global settings; User settings stay local to each computer.
- Any number of Owners (local or remote, browser or desktop app) can attach to the same backend at once. Owners in a
  session share one Presenter View, keep the session alive while at least one Owner is attached, and can each share the
  session with Guests.
- Remote connections require an installed package or release build (`make build`); development builds do not serve an
  embedded frontend to other machines.
- Plain HTTP exposes traffic and credentials on the network; use a trusted LAN or place a TLS reverse proxy in front.
- A remote Owner password configured in settings is write-only, persists across restarts, and is never included in
  copied remote-access links. Without one, ad-hoc remote access generates an in-memory password that rotates on restart
  or toggle and disconnects existing remote Owners.
- For role boundaries, route permissions, and settings scopes, see [docs/architecture/access.md](architecture/access.md).

## Offline history

- Offline history belongs to the backend and is shared by its Owners, not Guests. It keeps the last 20 distinct
  video and playlist setups added from the app or CLI. Favorites stay outside that limit. Reusing a setup reads
  the source files again; editing the setup does not change copies already added to a workspace.

## Export

- Packaged Linux and Windows builds need a one-time Cisco download through `curl` for MP4. On the backend machine, as the
  user running ax-devil, close the app, run `ax-devil openh264 enable`, then reopen it. MP4 works offline
  after setup. `ax-devil openh264 disable` removes the module with the app closed. Playback and PNG need no download.
  [OpenH264 Video Codec provided by Cisco Systems, Inc.](https://www.openh264.org/BINARY_LICENSE.txt)
- Export (video with overlays, or a PNG of one frame) runs on the machine that runs the backend and needs Electron
  there; it needs no display. A window on another machine types a path on that server. It draws on the graphics card
  when it can, else in software; `AX_DEVIL_RENDER_GRAPHICS=software` starts in software.
