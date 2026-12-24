import { afterEach, describe, expect, it } from "vite-plus/test";
import { focusKeeps } from "./shortcutTarget";

afterEach(() => document.body.replaceChildren());

/** An element of `html` placed in the central area, as the viewer's controls are. */
const inMain = (html: string): HTMLElement => {
  const main = document.createElement("main");
  main.innerHTML = html;
  document.body.append(main);
  return main.firstElementChild as HTMLElement;
};

describe("which keys the focused element keeps from the shortcuts", () => {
  it("leaves a text field its caret keys, even with Ctrl, but not other Ctrl shortcuts", () => {
    const field = inMain('<input type="text">');
    expect(focusKeeps(field, "ArrowLeft", true)).toBe(true);
    expect(focusKeeps(field, "Backspace", true)).toBe(true);
    expect(focusKeeps(field, " ", false)).toBe(true);
    expect(focusKeeps(field, "o", true)).toBe(false);
  });

  it("leaves the seek bar its arrow keys and a button Space, but gives the rest to the viewer", () => {
    const seek = inMain('<input type="range">');
    expect(focusKeeps(seek, "ArrowRight", false)).toBe(true);
    expect(focusKeeps(seek, " ", false)).toBe(false);
    expect(focusKeeps(seek, "ArrowRight", true)).toBe(false);
    const button = inMain("<button>Back 1 frame</button>");
    expect(focusKeeps(button, " ", false)).toBe(true);
    expect(focusKeeps(button, "ArrowRight", false)).toBe(false);
    expect(focusKeeps(document.body, " ", false)).toBe(false);
  });

  it("keeps plain keys outside the central area", () => {
    const aside = document.createElement("div");
    document.body.append(aside);
    expect(focusKeeps(aside, "ArrowRight", false)).toBe(true);
    expect(focusKeeps(aside, "ArrowRight", true)).toBe(false);
  });
});
