import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../client/api";

/** One authenticated still per visible source. The virtual list overscans rows, but those never start decodes. */
export function useStill(url: string | undefined, live: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [picture, setPicture] = useState<{ url: string; src: string | null }>();
  useEffect(() => {
    const element = box.current;
    if (!element || !url || typeof IntersectionObserver === "undefined") return;
    let pending: AbortController | undefined;
    let held: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };
    const load = async (signal: AbortSignal, attempt = 0) => {
      try {
        const response = await apiFetch(url, { signal });
        // A live feed can report Live before the first decoded picture reaches the preview encoder.
        if (live && response.status === 404 && attempt < 4 && !signal.aborted) {
          timer = setTimeout(() => void load(signal, attempt + 1), 1000);
          return;
        }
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
  }, [url, live]);
  return { box, src: picture?.url === url ? picture?.src : undefined };
}
