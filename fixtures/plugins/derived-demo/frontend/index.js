export function activate(ctx) {
  if (ctx.apiVersion !== 1) throw new Error("This view needs frontend API 1");
  ctx.styles.addSheet(`
    .derived-demo-state {
      height: 100%;
      overflow: auto;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      padding: var(--spacing-m);
    }
  `);
  ctx.ui.mount("sidebar", {
    id: "derived-view",
    title: "Derived demo",
    render(container) {
      const stateEl = document.createElement("pre");
      stateEl.className = "derived-demo-state";
      stateEl.dataset.testid = "derived-demo-state";
      container.appendChild(stateEl);
      const update = () => {
        const state = {
          plugin: ctx.pluginId,
          settings: ctx.settings.get(),
          workspace: ctx.workspace.get(),
        };
        stateEl.textContent = JSON.stringify(state, null, 2);
      };
      update();
      const unsubSettings = ctx.settings.onChange(update);
      const unsubWorkspace = ctx.workspace.onChange(update);
      return () => {
        unsubSettings();
        unsubWorkspace();
      };
    },
  });
}
