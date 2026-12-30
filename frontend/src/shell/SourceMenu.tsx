import type { KeyboardEvent, MouseEvent } from "react";
import { IconButton } from "../kit/IconButton";

type ShowMenu = (key: string, x: number, y: number, from: HTMLElement) => void;

export type SourceMenu = ReturnType<typeof sourceMenu>;

/** A source row, tile or group returns focus to its main button after a context menu. */
export function sourceMenu(key: string, show: ShowMenu) {
  const mainButton = (row: HTMLElement) => row.querySelector("button") ?? row;
  const atButton = (button: HTMLElement) => {
    const { left, bottom } = button.getBoundingClientRect();
    show(key, left, bottom, button);
  };
  return {
    events: {
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault();
        const { currentTarget, clientX, clientY } = event;
        show(key, clientX, clientY, mainButton(currentTarget));
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.key !== "F10" || !event.shiftKey) return;
        event.preventDefault();
        atButton(mainButton(event.currentTarget));
      },
    },
    trigger(label: string, onCanvas = false) {
      return (
        <IconButton
          icon="ellipsis"
          label={`Actions for ${label}`}
          aria-haspopup="menu"
          onCanvas={onCanvas}
          className="rounded-control"
          onClick={({ currentTarget }) => atButton(currentTarget)}
        />
      );
    },
  };
}
