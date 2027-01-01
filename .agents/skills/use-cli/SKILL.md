---
name: use-cli
description: Build, verify, or run ax-devil CLI commands to open local videos with analytics overlays, load dataset or simulator playlists, compare runs, connect to live Axis cameras, open saved workspaces, or manage plugins and render catalogs. Use whenever a user asks how to open or inspect recordings, folders, or camera streams with ax-devil, asks you to generate an ax-devil command for files in a directory, or hits a CLI flag or handler error, even if they do not name a specific subcommand.
---

# Use the ax-devil CLI

Treat the installed `ax-devil` binary as the source of truth for subcommands, flags, overlay decoders, and playlist
resolvers: installed plugins extend `list-handlers`, `--handler-type`, and `playlist <resolver>` dynamically.

## Workflow

1. **Probe what is installed.** Run `ax-devil list-handlers` to list all built-in and plugin overlay decoders
   (`--handler-type`) and playlist resolvers (`playlist <resolver>`). Check the bottom of its output for plugins that
   failed to load. Use provider-qualified ids in scripts so another plugin can reuse the short name.
2. **Inspect the user's data and choose the narrowest subcommand** (in priority order):
   - Saved `.ax-devil.workspace` file → `ax-devil open <FILE>`
   - Folder matching an installed playlist resolver (dataset, simulator output, paired video/overlay folders) →
     `ax-devil playlist <resolver> ...`. Prefer a matching resolver over manually listing files with `local`.
   - Single video with zero or more overlay files → `ax-devil local --video <PATH> ...`
   - Live Axis camera stream (RTSP, MQTT, or DataHub WebSocket overlays) → `ax-devil live --host <HOST> ...`
   - Hosting, connecting to a remote backend, or maintenance → `ax-devil serve`, `ax-devil app`, `ax-devil plugins`,
     `ax-devil catalog`, `ax-devil clear-cache`.
3. **Read the subcommand's `--help` before writing flags.** Run `ax-devil <subcommand> --help` (or
   `ax-devil playlist <resolver> --help` for playlist resolvers) to confirm exact flag names, required positional
   arguments, and valid choice values. Do not guess flags or handler IDs from memory.
4. **Match overlay files to decoders.** When filenames or extensions are ambiguous, inspect the file header or first
   few lines. For plugin decoders, validate a candidate mapping with `ax-devil plugins check <HANDLER> <FILE>` (exits
   non-zero on failure or empty output). If no installed decoder supports the format, switch to
   [write-plugin](../write-plugin/SKILL.md).
5. **Assemble and check the command.** Before replying or running it, verify:
   - Every referenced file and directory exists, with paths containing spaces shell-quoted.
   - Every subcommand, flag, handler ID, and resolver name appears in `--help` or `list-handlers`.
   - In `local`, `--handler-type` count equals `--overlay` count (or is zero), and every `--overlay-option` follows the
     `--overlay` it configures.
   - No literal passwords or credentials appear in the command.

## Gotchas

- **All-or-none `--handler-type` in `local`:** pass one `--handler-type` per `--overlay` (in matching order) or omit
  `--handler-type` for all overlays to auto-pick by file extension. Partial counts fail parsing. Interleave
  `--overlay <PATH> --handler-type <HANDLER>` pairs so the mapping stays readable.
- **Positional `--overlay-option KEY=VALUE`:** each `--overlay-option` attaches to the nearest preceding `--overlay`
  and fails if placed before the first `--overlay`. Repeat the flag for multiple options.
- **Multiple decoders on one file:** pass `--overlay <PATH>` again with the second `--handler-type` when the same file
  should be decoded in two ways.
- **Parse-time path check:** `local` rejects non-existent `--video` or `--overlay` paths before launching.
- **Print vs. launch:** when the user asks to generate a command, print the ready-to-run command without opening a GUI
  window on their desktop. Only run GUI-opening subcommands (`local`, `live`, `playlist`, `open`, `app`) when asked to
  launch. To test a command without touching the user's desktop or files, follow
  [verify-headless](../verify-headless/SKILL.md).
- **Keep credentials out of commands:** omit `--password` and `--mqtt-password` when saved defaults apply, or use
  placeholders / environment variables rather than literal secrets.

## Examples

```bash
# Single video with explicit decoders and a per-overlay option
ax-devil local \
  --video /path/to/clip.mp4 \
  --overlay /path/to/frames.jsonl --handler-type builtin.ADF_V1_FRAME \
  --overlay /path/to/tracks.txt --handler-type builtin.MOT_FILE --overlay-option width=1920 --overlay-option height=1080

# Paired folders via a built-in playlist resolver (run `ax-devil playlist <resolver> --help` for plugin resolvers)
ax-devil playlist builtin.folder_pair /path/to/videos /path/to/overlays --handler-type builtin.ADF_V1_FRAME

# Live camera stream (omit credentials to use saved settings defaults)
ax-devil live --host 192.0.2.10 --overlay rtsp
```
