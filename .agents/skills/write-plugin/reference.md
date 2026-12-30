# Plugin reference

Protocol 3 examples in `fixtures/plugins` include `python-tracks` and `shell-times` (decoders), `python-runs`
(playlist resolver) and `derived-demo` (derived lane, task, command and [frontend module](views.md)).
Each backend handler call runs the program once.

## Manifest `ax-devil-plugin.json`

A JSON object in the plugin's folder. Unknown fields, a wrong type or a missing required field refuse it, naming the
field by its path, such as `handlers[1].options[0].kind`.

| Field | Required | Meaning |
|-------|----------|---------|
| `manifest` | yes | `2` |
| `id` | yes | Unique plugin id, 1–64 characters of `a-z 0-9 _ -`, starting with a letter or digit. `builtin` is reserved |
| `name`, `version` | yes | Shown to the user; `version` is free text |
| `protocol` | yes | `3`; any other value does not load |
| `frontend` | no | Entry module relative to the plugin folder. See [frontend modules](views.md) |
| `program` | for process handlers | Program and arguments. A program containing `/` is relative to the folder and must be executable; otherwise it is looked up on `PATH`. Later items that name a file or folder of the plugin become absolute; items starting with `-` are passed as written. Nothing is appended: the request carries the path |
| `env` | no | Names of environment variables to pass through besides the standard few. `AX_DEVIL_*` is refused |
| `code` | no | Paths in the folder (files or folders, no `..`) whose bytes identify the plugin; default the whole folder. Dot-names and `__pycache__` are skipped; at most 20,000 files and 256 MiB |
| `idle_timeout_s` | no | 1 to 86,400; default 120. Seconds the plugin may print nothing before it is killed |
| `settings` | no | A list of fields, below, of kind `text`, `choice`, `file`, `folder` or `integer`; the user's values are sent in every `decode` and `task` request as `settings`, literally (no `$NAME`), and are part of the code hash |
| `handlers` | unless there is a frontend | A list of handlers. A frontend can stand alone |

Each handler has a `kind` and a unique local `id` (same characters as a plugin id). Use that id in the
manifest and expect it in program requests. Elsewhere use `<plugin>.<id>` or `builtin.<id>`. The CLI accepts
unambiguous short names. Unknown kinds are skipped and listed as needing a newer host.

A `command` declares a `title`, `on` (`app`, `item` or `lane`), optional `shortcut` and `runs`, the local id
of a `task` or `derived_lane` in the same manifest. See the [working example](views.md).

Decoder handler (`"kind": "decoder"`):

| Field | Required | Meaning |
|-------|----------|---------|
| `input` | yes | `"document"`: the request line is followed by the raw document bytes on stdin, then EOF. `"stream"`: the records follow on stdin one at a time ([Stream](#stream)); a file is read line by line, and with `time` in `bases` the decoder also takes live sources |
| `scene_version` | yes | The Scene version written, `"4.3"` (`"4.0"` to `"4.2"` output still loads); a different major or a newer minor does not load |
| `extensions` | no | File name endings the decoder opens, lowercase with the dot, such as `.acme.jsonl`. Without any, it is picked only by id |
| `topics` | no | Distinct live topics the decoder guarantees it reads, preferred first. No whitespace. `topic` also matches MQTT `topic#1` |
| `bases` | no | `["frame"]`, `["time"]` or both: what a lane may match your records to video frames by. Frame: record k belongs to frame k (or the frame number you key by); a record is a `skipped` line or the samples in a row with one start key. Time: by the records' timestamps. Default `["frame"]` |
| `default_basis` | no | One of `bases`, the one a lane starts with; default the first listed |
| `options` | no | A list of fields, below, of kind `text`, `choice`, `file`, `folder` or `integer` only |

Task handler (`"kind": "task"`): `id`, `name`, optional `description`, `lanes` (may be empty `[]` when the task reads no lanes) and `video` as under [Lanes](#lanes), and `options`
as a decoder's. Its output has no Scenes: `{"progress":{"done"?,"total"?,"text"?}}`, `warning`, `error` and
`{"done":{"result"?}}`; the exit code decides the end, and the user dropping the run kills the program. A task writes where
its own `folder` option or setting says, and any JSON `result` in `done` is returned to a view calling `tasks.run`.

Playlist resolver handler (`"kind": "playlist_resolver"`): an `id` other than `help`, `description` (one sentence, required) and `settings`, an
optional list of fields, below. The settings become a form in the app and arguments of `ax-devil playlist ID`.
`watches` (optional, default `false`): the plugin answers the `watch` operation ([below](#output-of-scan-and-resolve)).

A field is `{"key","label","kind","required","default","positional", ...}`. `key` is letters, digits, `_` or `-`,
starts with a letter or digit, and in a resolver is not `help`, `config`, `cache-dir` or `log-level`. It is the flag
`--<key>` (`_` as `-`) unless `positional` (which needs `required`, no `default`, and a single value).
`required` defaults to false. `default` is text, or a whole number for an integer. `kind` and what it adds:

| Kind | Value | Adds |
|------|-------|------|
| `text`, `folder` | text | |
| `choice` | one of `choices` | `choices`: non-empty list of distinct non-empty text values |
| `file` | text | `extensions`: lowercase with the dot |
| `integer` | whole number | `min` (default 0) |
| `handler` | one decoder id | |
| `decoder_options` | a map of that decoder's options | `handler_field`: the key of the `handler` field it belongs to |
| `scan` | a list of values the plugin's `scan` found; left out means all | `depends_on` (optional): keys of the other settings the scan reads, not a `scan` or `decoder_options`; `count` (optional): `{"missing","found","none"}` sentences, `found` containing `{count}`, which make the scan only report how many values it found: the setting then holds no value; at most one scan per resolver has it |

After a change to the manifest, settings or `code` files, the next open rebuilds the lane. An open lane
keeps what it read. See [installation](../../../docs/plugins.md#installing) for the plugin registry.

## Running

The host starts `program` in an empty private working folder (also `TMPDIR`), removed at the end. The environment holds only `PATH`, `HOME`, `LANG`,
`LC_ALL`, `LC_CTYPE`, `TZ` (on Windows also `SYSTEMROOT`) and the manifest's `env`. A `document` decoder's stdin gets
one JSON request line, followed by the raw document bytes, then EOF:

```json
{"protocol":3,"op":"decode","handler":"acme_tracks","input":"document","options":{"camera":"front"}}
```

`handler` is the id of the decoder called, so one program can serve several. `options` holds every declared option
that has a value. The request says nothing of the video, so a file in pixels needs its image size as options. Read
the request line from stdin, then read the document from the rest of stdin; write to stdout. (A `stream` decoder is
read differently, below.)
Stderr is drained: its last 20 lines (2 KiB) join a failure's reason, and it is logged at DEBUG only.

### Lanes

A `derived_lane` handler (`"kind": "derived_lane"`, `"op": "derive"`) and a task (the **lane readers**) declare `"lanes": [{"key","label"}]` (the lanes the user picks,
read under `key`) and `"video": true` to also get the entry's video. The host gives exactly those: a missing or extra
key, or a video not declared, fails the run before the program starts. The request carries files, never a bundle:

```json
{"protocol":3,"op":"derive","handler":"acme_iou","input":{"lanes":{"truth":"/abs/a.jsonl","model":"/abs/b.jsonl"},"video":"/abs/v.mp4"},"options":{},"settings":{}}
```

Use `"op":"task"` for a task. Protocol 3 supplies JSON Lines, first `{"lane":{"basis","coverage","metadata"}}`,
then one `{"sample": Scene}` per stored sample, keyed `{"frame":N}` or `{"us":N}`. Ignore additional fields.
Incompatible changes to this input require a new protocol. A Guest can only open a result already built.

### Stream

A decoder with `"input": "stream"` gets a request line, then one line per record, and EOF when the records
end:

```json
{"protocol":3,"op":"decode","handler":"acme_live","input":"stream","options":{"camera":"front"}}
{"record":{"text":"{\"speed\":42}"}}
{"record":{"base64":"/wAB"}}
```

A record is `text`, trimmed, when its bytes are UTF-8 and `base64` otherwise; text that is blank is no record. For a
file a record is a line; for a live source it is one document, such as one message. The host sends a record only after the
plugin has answered the one before: print zero or more output lines for it, then `{"done":{}}`. No sample is "no
overlay for this record"; `{"skipped": "why"}` drops it (counted, and reported at the record's position, not at the
output line's number). `done` is not accepted in a `document` decoder's output.

- One process serves a live source for as long as it stays connected (a reconnect starts a new one, so state the plugin
  keeps starts over), or a file to its end. It is started with the first record and exits 0 at EOF. The `header`, if any, comes once per
  process, before its first sample; the host keeps the first. Live samples are keyed by time (`{"us": N}`).
- `idle_timeout_s` counts only while an answer is owed: a plugin may stay silent between records for as long as it likes.
- A process that ends (exits, prints `error`, goes idle, breaks the protocol) after it answered a record costs the
  record it was working on, which is skipped, and starts again with the next one. One that ends before its own first answer (a restarted one too)
  fails the session with the reason, so a plugin that cannot run is not started once per record.

Scan and resolve send the settings the user has entered, checked against the form with defaults filled in, and no
overlay path:

```json
{"protocol":3,"op":"scan","handler":"acme_runs","field":"runs","settings":{"root":"/abs/runs"}}
{"protocol":3,"op":"resolve","handler":"acme_runs","settings":{"root":"/abs/runs","runs":["a","b"]}}
```

## Output: JSON Lines on stdout

UTF-8, one JSON object per line, `\n` or `\r\n`; blank lines are ignored; a line may be up to 16 MiB. Each line has
exactly one key:

| Line | Meaning |
|------|---------|
| `{"header": {...}}` | At most once, before the first sample. `coverage`: `"dense"` (a frame without a sample is empty and sticky never crosses it) or `"sparse"` (default; nothing is said about it). `filter`: classification options `{"id","label","default" (true),"types" [],"include_empty" (false),"exclude" (false)}`. `metadata`: an object of what the file says about itself |
| `{"sample": Scene}` | One Scene. Samples with the same start key are joined: entities by id (observations added in order), events, relations and debug appended |
| `{"replace": Scene}` | Like `sample`, but drops what its start key already held |
| `{"warning": {"problem","reasons":[],"consequence"}}` | A problem the user should see; texts cut to 200 characters, three reasons |
| `{"skipped": "reason"}` | A record you could not convert; counted |
| `{"error": {"reason","field"?,"path"?}}` | The run cannot go on. Ends it at once as Incomplete with `reason` (`field` and `path` are for other operations and ignored here); later lines are not read |
| `{"done": {}}` | `stream` decoders only: the answer to the record is complete |

A line that is not valid JSON, has none or several of these keys, or holds a Scene that breaks a model rule is skipped
and counted by line number. At the end one warning gives "Skipped N of M records" with up to three reasons. A header
that comes late or twice ends the run as a protocol error.

The run ends **Complete** when the plugin exits 0 after its last line. Any other end is **Incomplete**: an `error` line, a nonzero
exit or signal, nothing printed for `idle_timeout_s`, a line over 16 MiB, a protocol error, an unreadable pipe. The
samples already read stay and the lane shows the reason; if none arrived, the overlay fails to open. On every end,
and when the lane is closed, the host kills the plugin and (not on Windows) everything it started.

## Output of scan and resolve

Same framing and limits; each line has exactly one key. `warning` and `error` are as above, but a scan or resolve
stops at an `error` and fails with its `reason`, about the setting `field` or the folder or file `path` when given,
which a form shows at that setting.

| Line | Op | Meaning |
|------|----|---------|
| `{"choice": {"value","label"?,"detail"?}}` | scan | One value of the `field`; `label` defaults to `value` |
| `{"playlist": {"key","name","matches"?,"sequence_groups"?,"metadata"?}}` | resolve | Starts a playlist. Entries before the first header form a playlist with key `default`. The two counts are whole numbers up to 2^53-1. Duplicate display names are numbered |
| `{"entry": {"key","name","video","overlays"?,"considered"?,"metadata"?}}` | resolve | One video with optional overlays. `"considered": false` starts an entry or overlay hidden |
| `{"watch": "/abs/file"}` | watch | A file, besides the settings' folders and files and the overlays, whose change in place makes the playlist stale, such as a descriptor the entries are read from. Need not exist yet; at most 50,000 files and 2 MiB of path text. Only `watch`, `warning` and `error` lines are allowed |

Use `{"file": "/abs/v.mp4"}` or
`{"image_sequence": {"pattern": "/abs/img1/%06d.jpg","start_number","frame_rate": {"num","den"},"width","height","frame_count"}}`
for `video`. An overlay has `{"label","slot","path","handler","options"?,"considered"?,"metadata"?}`.
Optional `metadata` on a playlist, entry or overlay is an object of facts shown in Information.
The host accepts up to 16 KiB of JSON per metadata object and 2 MiB per resolve.

Give each playlist a stable `key` within the result and each entry a stable `key` within its playlist.
Keys are nonblank strings of at most 1,024 UTF-8 bytes. Duplicates fail the resolve. Use a persistent source id,
never a display name or list position. Bookmarks and review marks depend on it. Keep each overlay's `slot`
stable across entries and renames. Use a qualified decoder id for `handler`.

The request `{"protocol":3,"op":"watch","handler":"acme_runs","settings":{...}}` is sent before every resolve, with the
resolve's settings, and only to a handler whose manifest says `watches`. It runs while the item is opened, so keep it
fast. A failed `watch` (an `error`, a nonzero exit, `idle_timeout_s`) is logged and the resolve goes on without it; its `warning` lines are logged too and not shown to the user.

The host fails the operation, naming the line, when a line is not valid JSON or has the wrong keys, a path is not
absolute, a playlist name is empty, or a slot or label repeats within an entry. A playlist with no entry, or no
playlist at all, fails the resolve. Nothing is used unless the plugin then exits 0; a failed start, a nonzero exit or no output for `idle_timeout_s` fails with the reason and the end of stderr.
A scan or resolve keeps the first 64 warnings and summarizes the rest in one; one that prints more than 50,000 choices or 50,000 entries and playlists is stopped and fails, naming the limit.
A scan or resolve the user abandons kills the plugin.

## Scene

A sample is one Scene in the JSON of `scene::serial`. Times are `{"frame": N}` (frame-keyed) or `{"us": N}`
(microseconds on the video's clock); one file uses one kind. An observation's `time` carries either clock, independently
of the Scene key, or both, `{"frame": N, "us": N}`. Frame numbers are integers; a Scene keyed before frame 0 is skipped
with a warning. Geometry is normalized to `[0,1]` of the frame. Absent
parts may be left out. Within one Scene, observations follow Python's arrival rule: each arrival moves before strictly
greater neighbours on its timestamp clock, if supplied, otherwise its frame clock; a missing clock or equal/smaller
value stops the walk. Same-key `sample` Scenes are each ordered first, then their ordered lists are replayed in receive
order when joined.

```json
{"time": {"start": {"us": 100000}, "end": {"us": 100000}},
 "entities": [{"id": "7", "end_reason": null, "motion_state": "moving",
   "observations": [{"time": {"us": 100000},
     "geometry": {"box": [0.1, 0.2, 0.3, 0.4]},
     "classifications": [{"type": "car", "score": 0.9, "confidence": null, "attributes": {}}],
     "measurements": {"image_velocity": {"vx": 0.01, "vy": 0.0}},
     "source_data": {}, "debug": {}}]}],
 "events": [{"time": {"start": {"us": 100000}, "end": {"us": 100000}},
             "operation": {"rename": {"from": "6", "to": "7"}}}],
 "relations": [{"type": "follows", "source": "7", "target": "6"}]}
```

- The Scene's key is `time.start`. Emit Scenes as the file gives them, one per object or per frame; the host joins equal keys.
- Geometry is `{"box": [left, top, right, bottom]}` or `{"polygon": [[x, y], ...]}`; custom shapes require Scene 4.2 and use
  `{"shape": {"bounds": [left, top, right, bottom], "outline": [[x, y], ...]}}` for custom geometry, with
  `outline: null` when absent. Coordinates are normalized, finite and may extend outside the frame; bounds must
  be ordered and an outline needs at least three points. Custom bounds are independent of outline extrema.
- `type` is any string; `score` and `confidence` are separate finite numbers or `null`. Never derive one from the other.
- `motion_state`: `moving`, `stationary`, `unknown` or `null`. `end_reason`: text or `null`.
- `measurements` (all optional): `image_velocity {vx, vy}`, `world_velocity {pitch, speed, yaw}`,
  `geographic {latitude, longitude, elevation?}`, `world {distance, azimuth, elevation}`.
- `events` operations: `delete {entity}`, `rename {from, to}`, `merge {sources, target}`, `split {source, targets}`.
- `source_data` holds what the file said verbatim; `debug` what the plugin computed. Both hold only null, bool,
  number, string, list and map.
- A classification attribute that is a list of `{"rgb": [r, g, b], "name"?, "score"?}` is a colour list a catalog can
  colour by; bool, number and string attributes are also shown.
- `entities[].images` (`{"timestamp_us", "box", "data": base64}`) carries crops.

## What the user sees while it runs

The lane fills as samples arrive, but only when a header came first and keys ascend. Without a header, or after a
key below an earlier one, frames wait for the end of the run, where the host sorts and joins them. Reopening an
unchanged file reads the stored result and does not run the plugin.
