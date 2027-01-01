const TEXT_INPUTS = new Set(["text", "search", "number", "email", "url", "tel", "password"]);

/** Keys that move the caret or delete in a text field, with or without Ctrl, Alt or Meta (Ctrl+Left jumps a word). */
const EDITING_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "Backspace",
  "Delete",
]);

/** Keys a focused slider moves by. */
const SLIDER_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/** Controls that Space and Enter press. */
const PRESSABLE =
  'button, a[href], summary, input[type="checkbox"], input[type="radio"], [role="button"], [role="checkbox"], [role="switch"], [role="menuitem"], [role="tab"]';

/**
 * Whether the key press belongs to the element that has the focus rather than to the shell's shortcuts. A text field
 * keeps plain keys and its caret keys with any modifier; a slider keeps its arrow, Home, End and page keys; a button
 * or checkbox keeps Space and Enter. Plain keys reach the viewer only from the page or the central area. `modified`
 * says Ctrl, Alt or Meta is held.
 */
export function focusKeeps(target: EventTarget | null, key: string, modified: boolean): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const typing =
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable ||
    (target instanceof HTMLInputElement && TEXT_INPUTS.has(target.type));
  if (typing) return !modified || EDITING_KEYS.has(key);
  if (modified) return false;
  if (target !== document.body && target.closest("main") === null) return true;
  if (target.matches('input[type="range"], [role="slider"]')) return SLIDER_KEYS.has(key);
  return (key === " " || key === "Enter") && target.matches(PRESSABLE);
}
