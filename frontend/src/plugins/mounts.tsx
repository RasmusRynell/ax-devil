import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { usePluginRegistry, type RegisteredAmbientMount } from "./registry";
import type { SceneSource } from "../viewer/sceneSources";
import type { MountContext, PictureRect, VideoMountContext } from "./types";
import { pluginViewer } from "./viewer";

class MountErrorBoundary extends Component<
  { name: string; children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.error) {
      return (
        <div role="alert" className="p-3 text-xs text-danger">
          Plugin mount {this.props.name} failed: {this.state.error}
        </div>
      );
    }
    return this.props.children;
  }
}

/** A render that throws may already have populated its container and subscribed to events. */
function mount(
  el: HTMLElement,
  setError: (message: string | null) => void,
  render: (signal: AbortSignal) => void | (() => void),
) {
  const controller = new AbortController();
  let cleanup: void | (() => void);
  const dispose = () => {
    controller.abort();
    try {
      if (typeof cleanup === "function") cleanup();
    } catch {
      // A broken plugin disposer must not prevent clearing the mount.
    }
    el.replaceChildren();
  };
  setError(null);
  try {
    cleanup = render(controller.signal);
    return dispose;
  } catch (err) {
    dispose();
    setError(err instanceof Error ? err.message : String(err));
  }
}

/** Renders an imperative DOM mount contributed by a frontend plugin inside an isolated error boundary. */
export function PluginMountHost({
  name,
  render,
  className,
}: {
  name: string;
  render: (container: HTMLElement, ctx: MountContext) => void | (() => void);
  className?: string;
}) {
  return (
    <MountErrorBoundary name={name}>
      <MountInner name={name} render={render} className={className} />
    </MountErrorBoundary>
  );
}

function MountInner({
  name,
  render,
  className,
}: {
  name: string;
  render: (container: HTMLElement, ctx: MountContext) => void | (() => void);
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    return mount(el, setError, (signal) => render(el, { signal }));
  }, [render]);

  return (
    <div className={className ?? "relative h-full w-full min-h-0 min-w-0"}>
      <div
        ref={hostRef}
        data-plugin-contribution={name}
        className={error ? "hidden" : "h-full w-full min-h-0 min-w-0"}
      />
      {error && (
        <div role="alert" className="p-3 text-xs text-danger">
          Plugin mount {name} failed: {error}
        </div>
      )}
    </div>
  );
}

/** Renders an imperative video-pane overlay contributed by a frontend plugin. */
export function VideoPluginMountHost({
  name,
  render,
  viewer,
  live,
  slot,
  pictureRect,
}: {
  name: string;
  render: (container: HTMLElement, ctx: VideoMountContext) => void | (() => void);
  viewer: SceneSource;
  live: boolean;
  slot: string;
  pictureRect: PictureRect;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [capture, setCapture] = useState(false);
  const rectRef = useRef(pictureRect);
  const rectListenersRef = useRef(new Set<(rect: PictureRect) => void>());

  useEffect(() => {
    const prev = rectRef.current;
    if (
      prev.x === pictureRect.x &&
      prev.y === pictureRect.y &&
      prev.width === pictureRect.width &&
      prev.height === pictureRect.height
    ) {
      return;
    }
    rectRef.current = pictureRect;
    for (const fn of rectListenersRef.current) fn(pictureRect);
  }, [pictureRect]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    return mount(el, setError, (signal) => {
      const listeners = rectListenersRef.current;
      signal.addEventListener("abort", () => {
        setCapture(false);
        listeners.clear();
      });
      return render(el, {
        signal,
        item: viewer.item,
        entry: viewer.entry,
        live,
        slot,
        viewer: pluginViewer(viewer, signal),
        pictureRect: {
          get: () => rectRef.current,
          onChange: (fn) => {
            if (!signal.aborted) listeners.add(fn);
            return () => {
              if (!signal.aborted) listeners.delete(fn);
            };
          },
        },
        setCapture: (enabled) => {
          if (!signal.aborted) setCapture(Boolean(enabled));
        },
      });
    });
  }, [render, viewer, slot, live]);

  return (
    <div
      className={`${capture ? "pointer-events-auto" : "pointer-events-none"} absolute inset-0 overflow-hidden`}
    >
      <div
        ref={hostRef}
        data-plugin-contribution={name}
        className={error ? "hidden" : "h-full w-full"}
      />
      {error && (
        <div role="alert" className="pointer-events-none p-2 text-xs text-danger">
          Plugin overlay {name} failed: {error}
        </div>
      )}
    </div>
  );
}

/** Full-viewport ambient layer rendering all `"ambient"` plugin mounts (e.g. seasonal/cinematic effects). */
export function AmbientPluginLayer() {
  const { ambient } = usePluginRegistry();
  if (ambient.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-0 z-40 overflow-hidden">
      {ambient.map((mount: RegisteredAmbientMount) => (
        <PluginMountHost
          key={mount.fullId}
          name={mount.fullId}
          render={mount.render}
          className={
            mount.pointerEvents
              ? "pointer-events-auto absolute inset-0"
              : "pointer-events-none absolute inset-0"
          }
        />
      ))}
    </div>
  );
}
