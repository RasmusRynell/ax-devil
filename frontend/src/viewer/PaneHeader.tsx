import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Header {
  navigation: HTMLDivElement | null;
  overlays: HTMLDivElement | null;
  title: string;
  pinned: boolean;
  width: number;
}

/** Each viewer contributes controls to its own pane while keeping its playback and menu contexts. */
export const PaneHeader = createContext<Header | null>(null);

/** Render in the pane's title row. Standalone viewers and a fullscreen picture keep their controls locally. */
export function HeaderSlot({
  slot,
  local,
  children,
}: {
  slot: "navigation" | "overlays";
  local?: boolean;
  children: ReactNode;
}) {
  const header = useContext(PaneHeader);
  if (!header || local) return children;
  const target = header[slot];
  return target && createPortal(children, target);
}
