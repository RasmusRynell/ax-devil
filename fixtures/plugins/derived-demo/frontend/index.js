export function activate(ctx) {
  ctx.ui.mount("sidebar", {
    id: "derived-view",
    title: "Derived demo",
    render(container) {
      container.innerHTML = "<p>Derived demo</p>";
      const stateEl = document.createElement("pre");
      stateEl.dataset.testid = "derived-demo-state";
      container.appendChild(stateEl);
      const update = () => {
        stateEl.textContent = JSON.stringify({
          plugin: ctx.pluginId,
          settings: ctx.settings.get(),
          workspace: ctx.workspace.get(),
        });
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
