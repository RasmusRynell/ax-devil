# Frontend Modules And Commands

Start from the tested [manifest](../../../fixtures/plugins/derived-demo/ax-devil-plugin.json) and
[ES module](../../../fixtures/plugins/derived-demo/frontend/index.js). The command's `runs` names a task in
the same manifest. A frontend-only plugin can omit `program` and use `"handlers": []`. Keep `manifest: 2` and
`protocol: 3` even for a view with no backend.

Put the `frontend` entry (`.js` or `.mjs`) in a dedicated subfolder. Its parent directory is served to the
page, so keep private files elsewhere. Use `ctx.assetUrl("style.css")` for assets there. Handle a read-only
Guest context when [sharing allows plugin views](../../../docs/architecture/access.md#sessions-and-seats).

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

[Frontend API 1](../../../frontend/src/plugins/types.ts) is versioned by `ctx.apiVersion`, independently of
the process protocol. Check optional capabilities before using them. For example, `ctx.viewer.front()?.seek?.(7)`
can seek a recording when permitted. The same viewer interface is available on a video mount. Its snapshot
expires on close, entry change or disposal. Subscribe again when the target changes.

Use `workspace.listSources()` to find open viewers. Bind `watchScenes` to a specific `{ viewer, item, entry, slot }`.
The callback receives that target and an empty list when it closes. Pass the entry to snapshot requests if several
are open. `onPlayhead` follows the active viewer's presented picture and reports `null` when none is shown.

Use a local handler id for your own `tasks.run` and `viewer.setLane`, or a qualified id to address another plugin.
