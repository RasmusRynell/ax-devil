# Using ax-devil

- Offline history belongs to the backend and is shared by its Owners, not Guests. It keeps the last 20 distinct
  video and playlist setups added from the app or CLI. Favorites stay outside that limit. Reusing a setup reads
  the source files again; editing the setup does not change copies already added to a workspace.
- Export (video with overlays, or a PNG of one frame) runs on the machine that runs the backend and needs Electron
  there; it needs no display. A window on another machine types a path on that server. It draws on the graphics card
  when it can, else in software; `AX_DEVIL_RENDER_GRAPHICS=software` starts in software.
