# Access And Settings

Who may do what, and where each setting lives.

## Four Facts

Every access or settings decision reads exactly one of these. Never derive one from another.

| Fact | Values | Known by | Decides |
|------|--------|----------|---------|
| Role | Owner, Guest | the backend, from the credential | what a caller may do |
| Seat | one connection's place in one Session | the backend | what a caller sees |
| Scope | Global, User | the settings table | where a setting is stored and who gets it |
| Native features | what the shell offers this window | the desktop shell | file dialogs, restart, opening logs |

## Role

- **Owner**: a holder of the Local listener's per-launch credential or the Server Password (from `serve`, or from
  enabling Remote access in the desktop Sharing panel). Every Owner has full access to ax-devil on the server's
  machine; there is no per-device identity or reduced Owner tier.
- **Guest**: the holder of a Join Link. A Guest exists inside that one Session and has no access outside it.
- There is no third role.

The Local backend publishes a fresh secret in the user's private state folder, `ax-devil/local/<port>.key`,
after binding and before announcing readiness. The desktop, development supervisor and catalog CLI use the same
state home to find it. A loopback address alone grants no role. Processes running as that user are trusted.

## Routes

Each route names its callers and listeners. Only the Local listener accepts the launch hand-off.
A session socket is seated by its first message. No handler checks an address, a listener or a list of grants itself.

A plugin's frontend files (`/plugins/{token}/...`) are served from the frontend entry's parent directory as
token-gated **Public** rows on every listener (`Local`, `Server`), with `X-Content-Type-Options: nosniff` and
the app's CSP. Owners receive the random token via `GET /api/plugins`, and Guests of a session with plugin views
allowed receive it via `Doc.plugin_frontends`; the token rotates on plugin reload. **Plugin view read** routes admit
the Owner, or a Guest presenting `X-Seat-Token` or `X-Join-Link` for a session with plugin views allowed, and keep
that Guest scoped to its own session (and for file grants, only tokens referenced in that session's `view_state`).

Only the Local app page may also connect to `ws://127.0.0.1:*/ax-devil-task/` for a task's ephemeral
WebSocket. This path is not authentication: tasks must validate the origin and require a per-run capability.

## Sessions And Seats

- A Session has one Presenter View. Every Owner seat drives it and shows it; an Owner has no private view.
  The one exception is presentation-only: whether a plugin's video layer is on is window-local, not Session state, and
  nothing a Guest or the host acts on reads it.
- A Guest seat follows the Presenter View, or explores its own view when the Sharing options allow it.
- Guest inspection and object pictures require object details in the current view at admission and delivery.
  Following uses the Presenter View and exploring uses the Guest's own view. Guest picture requests need the
  current `X-Seat-Token` to identify that view. Owners may always inspect.
- Sharing options are what the Owner allows every Guest of a Session (Watch or Explore, and whether plugin views are
  allowed). Plugin views are off by default. Sharing options are Session state, never settings.
- An Owner who opens a server attaches to one of its Sessions as an Owner seat, or starts a new one.
- A Session lives while an Owner seat is attached. When the last one disconnects the grace period runs; when the
  last one leaves, the Session ends. A Guest never keeps a Session alive.
- A Guest's demand never runs plugin code on the server: an open from a Guest seat reuses a stored result, else the
  lane fails as Not Built. Owner seats compute. The listing of plugins and the task and lane-scene routes are Owner's;
  when the Owner opts in to plugin views for the session, Guests receive read-only `plugin_frontends` (choice/integer
  settings only) and `view_state` and run those frontend ES modules with a read-only `PluginContext`.
- A Guest receives a projection of the Session: never a Global setting, a text or path plugin setting, a
  credential, a reference, a host path or the detail of a failure.
- A viewer's viewport is part of the Presenter View, as a rectangle in video coordinates, so a follower on a
  window of another shape sees the same region.

## Settings

One table declares every setting. A row states its scope and whether it is `secret` (`secret` defaults to no, and
every row names its scope).

| Scope | Stored | Owner | Guest |
|-------|--------|-------|-------|
| Global | the server's settings file | reads and writes | gets the built-in default (never sees secrets or server paths) |
| User | the user's device: the shell's own file in the desktop app, browser storage in a browser | reads and writes | reads and writes |

Choose the scope with the first question that answers yes:

1. Must everyone looking at the same Session have the same value to see the same thing? It is not a setting. It
   belongs to the Session: the Presenter View or the Workspace.
2. Does the right value belong to this user's screen or browser (theme, text size, agent access)? **User**.
3. Otherwise it is shared across the server: **Global** (shortcuts, scan/camera defaults, storage, playback, overlay defaults).

Rules:

- A setting has one home. No client keeps a second copy, and no value is merged from two places.
- The server never stores or receives a User value. A Guest gets the built-in default of every Global row and the
  standard shortcuts, and cannot change them.
- Shortcuts are Global and saved in the same request as the rows, but they are not rows.
- A save names the keys it changes; the last write to a key wins. The server sends every Owner connection a
  `Changed` notice for the topic (settings, sessions, recents, plugins) with its new revision and no value; the
  client then fetches again. A client does not poll; it retries a failed read a bounded number of times. A Guest connection is told no topic: each topic's routes
  are the Owner's.
- A secret is write-only. A client learns whether it is set and, if it is a reference, its `$NAME`; the value
  never leaves the server.
- What can be chosen (render catalogs, plugins, decoders) lives with the server and is listed to whoever may
  choose. Which one is chosen is a setting with its own scope. The theme choices are a fixed list declared in the
  settings table row.

## Native Features

Restart and opening the log folder exist only in a desktop window on the server's own machine; the frontend asks the
shell bridge and shows the control only then, never inferring it from the Role. File and folder dialogs have a
server-side stand-in: `usePickPath` uses the shell's dialog when offered, else the path picker, which an Owner uses
to browse the server through `GET /api/files/folder`.

Only a local Owner document with completed setup and a saved Device choice of On advertises an
MCP connection in the user's private state folder. A chat attaches to one document, receives no backend
credential or seat and loses access on reload. The pointer and captions stay local.
Actions that change the Presenter View are shared normally.

Once access is granted, MCP screenshots include video by default. When video is disabled or its
Device setting is invalid, the renderer reconstructs the UI with only the viewer's overlay layer on
black. A failure must never fall back to a native capture. Neither the agent nor a remote window
can change these permissions.

## Adding Something

| Adding | Decide |
|--------|--------|
| A route | Public, Owner, Plugin view read, Object details or socket upgrade, and which listeners serve it |
| A setting | One table row: scope (`global` or `user`), `secret` |
| A frontend plugin capability | Exposed via `PluginContext` in `frontend/src/plugins/types.ts` and `context.ts`; read-only when running in a Guest seat |
| A Session field | Whether a Guest receives it; if so, it passes the projection rule |
| A native feature | The shell bridge offers it; what a remote Owner uses instead |
| Something to choose from | The list lives with the server; the choice is a setting |
