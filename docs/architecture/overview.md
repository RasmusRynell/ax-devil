# Architecture Overview

ax-devil is a Rust backend and a React frontend. The desktop app is an Electron window that starts the backend and
loads the frontend from it; the same frontend also runs in a browser, locally or against a shared server. Where code goes is in the
[module map](module-map.md); the rules it must keep are in the [invariants](../domain/invariants.md).

## Release compatibility

A newer rewrite release must still open earlier work and run documented commands, links, catalogs and plugins.
Keep explicit selections, option keys and defaults meaningful. Help text, UI labels and automatic detection can
evolve. If a provider is missing, keep its references intact and name it in the error.

Keep file formats separate from current request types. Prefer additive changes. For an incompatible change, read
the old version into the new model at the file boundary, following the [settings example](../../crates/settings/README.md#changing-the-format).
Refuse unsupported data before any write, including automatic recovery and background updates.

Keep an input from the shipping build in the owning suite. Exercise it unchanged with the new reader, edit and
reopen it, and check the target and effect. Keep old fixtures when adding a version. The
[workspace and favorites examples](../../fixtures/compat) illustrate this rule.

The paired frontend and backend, private transport, caches and internal models can change together. A remote
desktop shell can be older than the server, so detect optional bridge features and change the bridge version for
incompatible ones. The [plugin contracts](../../.agents/skills/write-plugin/reference.md) evolve independently.

## Processes

| Process | Owns |
|---------|------|
| Backend (`ax-devil`, Rust) | Application state and work: domain, sources, decoding, overlay data, files, settings, [sessions](../../crates/sessions/README.md) |
| Frontend (React, in Chromium) | The UI: a projection of backend state that sends user intent back, the owner of its own view state, and overlay presentation per lane |
| Desktop shell (Electron) | Windows, one trusted origin each, and the local backend's lifetime; no application features |

The frontend talks to the backend that served it over HTTP and WebSockets: on `127.0.0.1` for a local backend, on
the server's own address for another machine's. Types that cross that boundary are Rust types exported to TypeScript;
the frontend never declares its own copy. A JSON route answers its value or an `ErrorWire`, which the frontend reads
through `ask` (`frontend/src/client/ask.ts`). Plain data is defined once, in the crate that owns it, with `serde` and
`ts-rs` derives (layers 1-3 may use both); `crates/api-types` holds the socket protocols and the projections that
decide what an audience sees. The hand-parsed formats are the binary playback
envelope (its constants are exported and its layout is in `api_types::playback`) and the Sample Item
columns, written by `scene::serial::columns` and read by `frontend/src/present/columns.ts`.

How offline playback divides its work between them is in the [invariants](../domain/invariants.md#offline-delivery).

### Listeners and principals

This section describes today's code; [access](access.md) is the model new code follows.

| Listener | Reached by | Admits |
|----------|------------|--------|
| Local: `127.0.0.1`, for the desktop and development | Local clients | Per-launch Owner credential, plus Host and Origin checks against other websites |
| `serve` or desktop LAN (opened when a session is shared or Remote access is enabled) | Anyone who can reach it | The server password (Owner, while Remote access or `serve` is active), join links, resume secrets and playback tickets |

Each request resolves to an Owner or to no credential; [access](access.md) says who may do
what. A join link or resume secret admits one seat of one Session and is checked by the Session socket, and a playback
ticket admits one stream and is checked by the playback socket. A Guest never learns a host path. The table in
`src/routes/mod.rs` is the only place a route is mounted: method, path, the listeners that serve it and who may call it. A method it does not list answers
405, and a conformance test calls every row as every kind of caller.

Local playback sends decoded planes. Shared viewers choosing their own frames can decode cached groups of
packets with WebCodecs. Followers and fallback viewers receive JPEGs compressed once per `playback::SharedFrame`
(`src/routes/playback/`).

### Desktop shell

The shell starts the local backend on first use, or reuses a compatible one on its port. It can instead load another
server's own frontend, so client and server always run the same version. Before loading, it checks the server's
`/api/info` for this app and its shell interface version; a failure opens a native dialog (retry, return to local,
quit). A window trusts one origin: IPC answers only that origin's main frame, and navigation elsewhere is blocked. It
opens `ax-devil://` links (as an argument or a macOS `open-url`) after asking, and keeps one instance running: a later
launch's server, link or command (`local --video`, `playlist`, `open`) reaches it, and a command opens in a new window
of the running app, read in the folder it was typed in (`--hand-off`, `/api/launch`). A packaged app registers the
`ax-devil://` scheme with the system.

Electron supplies Chromium, so rendering and media behave the same on every desktop instead of depending on the
system webview.

## Workspace

A window's Workspace is the Doc of its Session: the items (videos, playlists), each item's resolution, the hidden
refs and which items are open, as one pure `WorkspaceState` (`workspace::store`). It changes only by a `DocCommand`
the Session applies under its lock (add items, open and close a viewer, hide and unhide); resolving an item runs as
a job outside the lock and commits through it. The runner records the files each item was read from (a video's
overlays, a playlist resolver's folders, the overlays its Content names), and a poll in `sessions` reports a change:
an item nobody has open resolves again, and an open one only counts the change, which its viewer offers to reload,
because resolving again would end the stream. A playlist resolves to Content with entries, each with its lanes; a
video is one entry whose id is the Content's id. Each seat is sent the Doc as `project` builds it for its audience,
sidebar rows included, so a Guest sees open items only, never a path or a failure's reason. Which entry a viewer
shows is decided in one place, `restrict`, and a stream is ticketed for one entry of one generation of the Content.
Opening, saving and recovering a workspace is `src/session/files/` over `workspace-files`: it reads and writes
files, then tells the Session what happened through `Replace` and `MarkSaved`, and the store only compares the
workspace with what was last saved.

## Overlays

The backend supplies data and does the work every lane and session shares; the frontend does all presentation. An
overlay file is decoded once into an on-disk artifact that every viewer opening it shares (`scene-store`); memory holds
the sample keys and a bounded cache of Scenes. On the playback socket `overlays` sends two kinds of items. A Sample Item
is the immutable, per-source encoding of one sample: its latest observations as typed columns and a class mask from the
decoder's filter policy; the rest of an entity's fields (history, source data, debug data) come from bounded `Inspect` pages
and value reads, answered only for a sample the viewer holds and gated like data; `InspectFields` is the same for the leaves of every object at the paths a Frame scope search names. A Frame Map is per lane: which
sample belongs to each frame, as `scene::matching` selects it under the lane's Lane Policy (match basis, tolerance, sticky, whether the
lane is shown). Items and maps rank with the video frames by the same playhead rule and pass the same authority gate.
They travel inside the sample window: per source, the samples that subscribed lanes' Frame Maps assign to the frames of
the data window, never wider than the frame window and sized from a share of the viewer's frame budget. The backend
tells the viewer its data window and every sample it stops holding, within a byte budget the viewer sets when it
opens; the viewer evicts only on that word. Revisions drop stale items, so there are no acknowledgements or per-seek
epochs.

File scope reaches beyond the playback window only for viewers that choose their own frames, after ingest ends.
Each kind of query returns a page under the lane's data and policy revisions; a newer query replaces the older one.
Replies name no presentation frame, so the gate never holds them. Lists use `scene-store` history. Diff compares
Scenes before display filters. Scans return changed ranges; playback requests nearby row masks independently.

Per lane, `frontend/src/present/` compiles the lane's catalog document (served over the socket, built-in or user; a
changed user file is pushed to the sockets that asked for it), filters rows, evaluates Marks from the Sample Item, lays
them out for the lane's cell, and paints them through one WebGL2 context per viewer. A lane's Lane Style (catalog,
theme, hidden features, filters, sticky opacity) stays in the client and its Lane Policy in its socket; neither is
shared with followers; an export carries the style frozen. The viewer's viewport is part of the view and its selection is client state;
picking runs over the lane's filtered rows. Export runs the same code in the Render Page, a hidden
offscreen Electron page (`desktop/render.cjs`, no display) that Rust talks to over a private loopback socket: Rust
freezes the job's inputs, sends the page each frame's picture and Sample Items, and encodes the pixels it returns.
`catalog check` runs the compiler in Electron-as-Node from a bundle `make` builds with the frontend
(`desktop/generated/catalog-check.cjs`).

## Layers

Dependencies point down only.

| # | Layer | Lives in | Check |
|---|-------|----------|-------|
| 1 | Foundation | Rust crates, `layer = "foundation"` | Workspace crates only; no server crates |
| 2 | Domain and contracts | Rust crates, `layer = "domain"` | same |
| 3 | Runtime services | Rust crates, `layer = "services"` | same |
| 3a | Event-loop adapters: routes, sockets, wire types | `crates/api-types` and `crates/live` (`layer = "adapters"`) and the routes in `src/lib.rs` and `src/routes/` | May use the server crates |
| 4–7 | UI support, generic display, workflows, shell | `frontend/src/` | Folder layers in `FRONTEND_LAYERS` |
| 8 | Entry and bootstrap | `src/main.rs` (backend), `desktop/` (window and backend lifetime) | The root crate holds the routes and `main.rs`, so it declares `layer = "entry"` |

Every crate declares its layer in `[package.metadata.ax-devil]`; `scripts/check-architecture.cjs` (part of
`make check`) rejects a crate that depends on a higher layer, a layer 1–3 crate that depends on the HTTP server, and the
pairs it lists (for example `playback` on `media`).
Each `frontend/src` folder and root-level file sits in one layer of `FRONTEND_LAYERS` in `scripts/check-frontend-layers.cjs`, lowest first; a file imports only its own layer or below, so code two layers share moves to the lower one, and UI two features share to `frontend/src/kit/`.

## Runtime

- **Development** (`make web`, `make desktop`): Vite serves the frontend with live reload and proxies `/api` to a
  debug backend that `scripts/dev.cjs` rebuilds and restarts on Rust changes. The command that starts a service owns
  it; a second command reuses running services that report a compatible API version.
- **Release** (`make build`): the backend embeds the built frontend and serves it. The desktop shell starts the
  release binary when it needs one, waits for its readiness line, and stops it on quit. A development build serves no
  frontend, so it refuses to open a listener other machines would use.
