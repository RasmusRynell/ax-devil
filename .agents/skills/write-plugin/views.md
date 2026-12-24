# Frontend Modules And Commands

A plugin can ship an in-process ES module via `"frontend"` in `ax-devil-plugin.json`, and/or declare `"command"` handlers in `"handlers"`.

```json
{
  "id": "my-plugin",
  "name": "My plugin",
  "version": "1.0.0",
  "frontend": "frontend/index.js",
  "handlers": [
    {"kind": "command", "id": "export_coco", "title": "Export COCO", "on": "lane", "shortcut": "Ctrl+Alt+E", "runs": "coco"}
  ]
}
```

- `"frontend"` is a relative path inside the plugin directory (`.js` or `.mjs`, no `..` or absolute paths).
- Files under the frontend entry's parent directory are served at `/plugins/{token}/...` (so `ctx.assetUrl("style.css")` resolves relative to that directory, and backend scripts outside it are not served). When [sharing allows plugin views](../../../docs/architecture/access.md#sessions-and-seats), handle a read-only Guest context too.
- A plugin with `"frontend"` does not need `"program"` unless it also declares backend handlers (`decoder`, `playlist_resolver`, `task`).

## Module Lifecycle

Export `activate(ctx)` (sync or async). Return a cleanup function (or register cleanup via `ctx.signal` and returned disposers). On plugin reload or removal, ax-devil calls every disposer and aborts `ctx.signal`.

```js
export function activate(ctx) {
  const stopTheme = ctx.styles.setTokens({ "--accent": "#c0392b" });

  ctx.ui.mount("sidebar", {
    id: "panel",
    title: "My panel",
    icon: "sparkles",
    render(container) {
      container.innerHTML = "<p>Hello from plugin</p>";
      return () => {
        container.innerHTML = "";
      };
    },
  });

  return () => stopTheme();
}
```

## `PluginContext` Surface

The exact contract lives in `frontend/src/plugins/types.ts`. Top-level namespaces:

- Identity & lifecycle: `pluginId`, `assetUrl(relPath)`, `signal`, `onDispose(fn)`
- `ui.mount(slot, def)`: `"sidebar"`, `"main"`, `"video"` (overlay over each video viewer), `"ambient"` (full-window layer)
- `styles`: `addSheet(css)`, `setTokens(tokens)` (auto-restored on dispose)
- `commands`, `settings`, `state`, `theme`, `workspace`, `viewer`, `tasks`, `files`
