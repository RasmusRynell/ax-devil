import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../client/api";

/** Fetch the first frame only when a recording scrolls into view, skipping overscan rows. */
export function useStill(url: string | undefined) {
  const box = useRef<HTMLDivElement>(null);
  const [picture, setPicture] = useState<{ url: string; src: string | null }>();
  useEffect(() => {
    const element = box.current;
    if (!element || !url || typeof IntersectionObserver === "undefined") return;
    let pending: AbortController | undefined;
    let held: string | undefined;
    const cancel = () => {
      pending?.abort();
      pending = undefined;
    };
    const load = async (signal: AbortSignal) => {
      try {
        const response = await apiFetch(url, { signal });
        if (!response.ok) throw new Error(response.statusText);
        const blob = await response.blob();
        if (signal.aborted) return;
        held = URL.createObjectURL(blob);
        setPicture({ url, src: held });
      } catch {
        if (!signal.aborted) setPicture({ url, src: null });
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        if (!pending) {
          pending = new AbortController();
          void load(pending.signal);
        }
      } else if (!held) cancel();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      cancel();
      if (held) URL.revokeObjectURL(held);
    };
  }, [url]);
  return { box, src: picture?.url === url ? picture?.src : undefined };
}
