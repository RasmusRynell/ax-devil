# workspace-files

How a workspace lives on disk. `workspace` is the domain model; this crate owns the file format, the atomic write,
recovery copies with their locks, and the recent workspaces list.

- **Format (`version: 3`).** Keep disk types independent of the model. Reject pre-release v2 files because
  a numbered name cannot reliably identify a playlist entry after reload. Reject a damaged document or
  ambiguous item ids as a whole. Preserve an unreadable item verbatim, including the original id used by
  its bookmarks and review marks, so an unrelated edit cannot discard it.
- **Paths.** Only `video` and overlay `path` are rebased: a path inside the file's folder is written relative with
  `/`, any other absolute, both folded lexically (`.`, `..`); "inside" compares where the path's folder and the file's folder really are, through symlinks; a link as the last part stays the link. Playlist settings, overlay
  options and unreadable items are opaque. A symlinked workspace file is read and written at its target and anchors to
  the target's folder; the link stays.
- **Live items.** Only a direct local hand-off can carry session logins. A malformed live item containing a
  literal password fails the whole load because an opaque copy would persist that password.
- **Favorites.** The versioned list shares locking and atomic replacement with recents. The
  [launch format](../../src/session/files/favorites/disk.rs) preserves unset defaults and unavailable commands.
- **Saving.** Temporary file in the target's folder, `sync_all`, rename. A failure keeps the old bytes and mode and
  leaves no temporary file. A new file is 0600; an existing file keeps its mode.
- **Recovery copies.** Named `<name><SUFFIX>`, then `<name> 2<SUFFIX>`, in one folder. Each is locked by the OS lock
  on a sidecar `<copy>.lock` (the atomic replace changes the copy's inode, so it cannot hold the lock). The OS drops
  the lock when the process dies, so there are no stale locks. A copy also records the workspace file it recovers.
- **Recents.** A lenient, unversioned JSON list, at most 8, newest first, deduplicated by lexical absolute path (a
  symlink is its own entry). Listing never touches the files named. Every change holds a lock on `<file>.lock`, so
  concurrent windows and backends lose nothing.
