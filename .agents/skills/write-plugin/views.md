# Views, commands and the bus

A **view** is a page the plugin ships, shown in a sandboxed frame inside ax-devil. A **command** is a menu entry and
rebindable key that runs one of the plugin's own handlers. A plugin of only views and commands needs no `program` or
`code`. Manifest fields beside `decoder` and `task` are in [reference.md](reference.md).

```json
{"kind": "view", "id": "review", "title": "Label review", "icon": "images", "place": "video", "document": "views/review/index.html"}
{"kind": "command", "id": "export_coco", "title": "Export COCO", "on": "lane", "shortcut": "Ctrl+Alt+E", "runs": "coco"}
```

- `place` is `sidebar` (an activity bar button that opens it in the sidebar), `main` (an activity bar button that opens
  it in the main area, full-width or side-by-side with open viewers), or `video` (a layer over one lane's viewer,
  switched on in the lane menu; it ignores the pointer until `viewer.set {"capture": true}`, and Escape releases).
- `document` is a file of the plugin's `views/` folder; only that folder is served. `icon` is optional.
- `on` is `app`, `item` or `lane`: where the command appears. `runs` names an own `derived_lane` handler, a
  `task` or a `view`; a view receives the `command` event. Running a decoder or task opens a dialog to pick lanes and
  options. A `shortcut` that is reserved or already taken ships unbound.
- A `view` or `command` whose `document` or `runs` does not resolve is skipped with the reason, like an unknown kind.
- A view's or command's id need only be unique within its plugin; outside it they are `<plugin id>.<id>`. Every id
  matches `[a-z0-9][a-z0-9_-]*`.

## The frame

The page loads from its own address, `<script>` and `<style>` inline or from its own files, and nothing else: no
network, no other site, no forms, no storage or cookies (the frame has an opaque origin). Persist UI state with
`state.set` (saved in the workspace) and cross-workspace plugin defaults with `settings.set` (saved in `plugins.json`);
keep derived-lane inputs in a lane's options.
Navigating the frame closes it ("view left its page"). Nothing but the bus reaches ax-devil.

## The bus

On its first load the host posts one `MessagePort`; everything below travels over it as JSON messages, each with a
`type`.

- The view sends `{"type": "call", "id", "call", "epoch", "args"}`; `id` is a number it picks. The reply is
  `{"type": "reply", "id", "ok": true, "value"}` or `{"type": "reply", "id", "ok": false, "error", "reason"}`, where
  `error` is `stale`, `no_viewer`, `refused`, `not_found`, `too_large`, `invalid`, `unknown_slot`, `unknown_call`,
  `cancelled` or `failed`.
- The view sends `{"type": "key", "key", "epoch"}` for a key it did not handle, with no reply; a key of another `epoch` is dropped.
- The host sends the events below, each `{"type": ...}`.
- Every call but `cancel` carries the `epoch` of the last `context` event. The epoch changes when the workspace is
  replaced or the view is bound to another viewer, item or entry (not when only the lanes, selection, theme, video
  rectangle, settings or state change), and a call with another epoch, or before any `context`, is answered `stale`
  before anything happens: ask again with the new one.
  An effect names its item, entry and slot, so it cannot land on a later binding.
- No call takes a path: `lanes.set`, `task.run` and `settings.set` refuse (`refused`) an option or setting the manifest
  declares as `file` or `folder` (or `handler`, `decoder_options`, `scan` on plugin settings), and cap payloads at
  256 KiB (`lanes.set`), 8 MiB (`task.run`), 64 KiB (`state.set`) or 16 KiB (`settings.set`) (`too_large`).
- A call reaches only the plugin's own handlers: `handler` must be a `decoder` (`lanes.set`) or `task` (`task.run`) of
  this plugin, and `lanes.set` takes only a `slot` named `<plugin id>.<name>`, otherwise `refused`. A lane is addressed
  by its slot, and each slot in `lanes` must be a slot of the bound viewer's lanes or of a derived lane this view set
  earlier under the same binding, otherwise `unknown_slot`.

| Call | Does |
|------|------|
| `viewer.set {frame?, playing?, select?, capture?}` | Moves the bound viewer: `frame` a whole number, `select` `{slot, entity}` or `null`; `no_viewer` when none is bound or it no longer shows the item and entry |
| `scenes.read {slot, from, count}` | The lane `slot` (any slot of the entry) as a lane file text, `count` samples from sample number `from`; the backend caps `count` at 2,000 and fails (`failed`) an answer over 8 MiB |
| `lanes.set {slot, handler, lanes, options, label}` or `{slot, remove: true}` | Adds, changes or removes the derived lane `<plugin id>.<name>`; `handler` is one of the plugin's `derived_lane` ids and `lanes` maps each input key it declares to a slot. A changed option derives again, and a result already built is reused |
| `task.run {handler, lanes?, options?, grants?}` | Runs one of the plugin's own tasks; `lanes` is omitted when the task declares no lanes and `video: false` (works without a bound viewer), and `grants` maps `file`/`folder` option keys to grant tokens owned by this plugin. `progress` events carry the call's id and the reply resolves to any `result` carried by the task's `done` line |
| `state.set {values}` | Merges top-level keys (`[A-Za-z0-9_.-]{1,64}`, `null` deletes) into this plugin's workspace view state (64 KiB cap); works without a viewer bound and coalesces concurrent writes |
| `settings.set {values}` | Merges declared non-path plugin settings (`text`, `choice`, `integer`; `null` resets to default, 16 KiB cap) and returns the updated view settings; reloads the plugin, so use only for explicit plugin-wide defaults, not interactive UI state |
| `files.pick {mode, title?, extensions?}` | Opens the host picker (`mode`: `file` or `folder`; optional `extensions` like `[".json"]`) and binds the Owner's choice to a persistent opaque grant `{grant, kind, name}`, or `null` when cancelled; never reveals full host paths |
| `files.grants {}` | Lists existing grants owned by this plugin whose targets still exist on disk as `[{grant, kind, name}]`, most recently used first |
| `files.list {grant, path?, recursive?}` | Lists `{entries: [{path, name, kind, size?}], truncated}` under a folder grant owned by this plugin (POSIX relative paths, hidden entries and escaping symlinks omitted); `not_found` if the grant is unknown or gone |
| `files.read {grant, path?, offset?, length?, encoding?}` | Reads a file grant (no `path`) or a relative `path` inside a folder grant, returning `{bytes: ArrayBuffer, totalSize}` (`encoding: "bytes"`, default, transferred zero-copy) or `{text, totalSize}` (`encoding: "utf8"`); capped at 64 MiB per read (`too_large` — pass `offset` + `length` for larger files) |
| `sources.list {}` | Lists resolved workspace media sources as `[{item, entry, label, kind: "live" \| "video", open, lanes: [{slot, label}]}]` without paths or credentials |
| `source.snapshot {item, entry?}` | Grabs a JPEG frame for a resolved workspace source, returning `{bytes: ArrayBuffer, mime}` transferred zero-copy; `not_found` if the source is missing or has no snapshot |
| `entity.snapshot {item, entry?, entity, slot?}` | Fetches the newest cropped picture for one tracked entity on a resolved workspace source, returning `{bytes: ArrayBuffer, mime, timestampUs}` transferred zero-copy, or `null` when none exists |
| `scenes.watch {sources: [{item, slot}]}` | Replaces this view's watched `(item, slot)` pairs (up to 32; `[]` stops watching); pushes throttled `scene` events as open viewers present frames and `snapshots` events when watched live sources index new entity pictures, clearing automatically on workspace change or close |
| `cancel {id}` | Aborts that outstanding call of this view, which then fails `cancelled`; always answered `ok`, whatever the epoch |

| Event | Content |
|-------|---------|
| `context` | `epoch`, `item`, `entry` (null while no viewer is bound), `lanes` as `[{slot, label, basis, complete}]`, `selection` (`{slot, entity}` or null), `theme` (`light` or `dark`), `video` (`{x, y, width, height}` in CSS pixels of the page; only for a `video` view), `settings` (this plugin's effective non-path settings), `state` (this plugin's persisted workspace view state) |
| `playhead` | `frame`, `time` (microseconds or null), `playing`; at most every 33 ms, only the latest |
| `scene` | `item`, `slot`, `entities` (`[{id, className, box: [l, t, r, b], score, confidence}]`) for each watched open viewer; at most every 33 ms |
| `snapshots` | `item`, `revision` when a watched live source indexes a newer entity snapshot |
| `sources` | `sources` (same shape as `sources.list`), pushed whenever workspace media items or open viewers change |
| `command` | `id`: `<plugin id>.<id>` of a `command` whose `runs` is this view |
| `progress` | `id` of the `task.run`, with `done`, `total`, `text` as the task gave them |

`key` runs a command only if it is a built-in command of scope `view` or one of the plugin's own. A plugin command runs
on the viewer the view is bound to; a built-in one runs only while that viewer is in front.

A view reads what it needs with `scenes.read` and plots `values`, notes and events itself. It is not a place for secrets:
it gets the whole bus and what it reads can be passed to a task ([trust](../../../docs/plugins.md#trust)).

## Helper

Copy into the view as a module. It waits for the first `context`; `call` resolves with the reply's `value`, rejects
with an `Error` whose `code` is the reply's `error`, and carries the call's `id` for `call("cancel", {id})`.

```js
let port, epoch = 0, next = 0;
const pending = new Map(), handlers = new Map();
const ready = new Promise((resolve) => addEventListener("message", (e) => {
  port = e.ports[0];
  port.onmessage = ({ data }) => {
    if (data.type === "context") { epoch = data.epoch; resolve(); }
    if (data.type === "progress") pending.get(data.id)?.progress?.(data);
    if (data.type === "reply") {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (data.ok) p?.ok(data.value);
      else p?.fail(Object.assign(new Error(data.reason ?? data.error), { code: data.error }));
    }
    for (const fn of handlers.get(data.type) ?? []) fn(data);
  };
}, { once: true }));
export const on = (type, fn) => handlers.set(type, [...(handlers.get(type) ?? []), fn]);
export const key = (k) => port?.postMessage({ type: "key", key: k, epoch });
export const call = (name, args = {}, progress) => {
  const id = ++next;
  const reply = ready.then(() => new Promise((ok, fail) => {
    pending.set(id, { ok, fail, progress });
    port.postMessage({ type: "call", id, call: name, epoch, args });
  }));
  return Object.assign(reply, { id });
};
```

A `stale` reply means a newer `context` has arrived: ask again.
