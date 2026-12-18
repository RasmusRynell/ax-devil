// jsdom does no layout and has no ResizeObserver; code that reads layout only needs the API to exist. Suites that
// run in the node environment have neither jsdom nor these.
if (typeof document !== "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  // jsdom does not implement modal dialogs.
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute("open");
  };
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute("open", "");
  };

  // jsdom has no WebGL2 implementation; report it as available by default so unrelated suites do not open the
  // graphics-unavailable alert. Tests covering missing WebGL2 spy on `getContext` to return `null`.
  const originalGetContext = Object.getOwnPropertyDescriptor(
    HTMLCanvasElement.prototype,
    "getContext",
  )?.value as ((...args: unknown[]) => unknown) | undefined;
  HTMLCanvasElement.prototype.getContext = function getContext(
    this: HTMLCanvasElement,
    contextId: string,
    ...args: unknown[]
  ) {
    if (contextId === "webgl2") {
      return { getExtension: () => null } as unknown as WebGL2RenderingContext;
    }
    return originalGetContext?.apply(this, [contextId, ...args]) ?? null;
  } as typeof HTMLCanvasElement.prototype.getContext;
}
