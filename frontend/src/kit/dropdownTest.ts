import { fireEvent, screen, within } from "@testing-library/react";

/** Opens a `Dropdown` combobox, clicks the matching option by label, and closes it. */
export function pickOption(control: HTMLElement, label: string | RegExp) {
  if (control.getAttribute("aria-expanded") !== "true")
    fireEvent.keyDown(control, { key: "ArrowDown" });
  const listId = control.getAttribute("aria-controls");
  const list = listId ? document.getElementById(listId) : screen.getByRole("listbox");
  if (!list) throw new Error(`No listbox found for ${control.getAttribute("id") ?? "combobox"}`);
  const option =
    typeof label === "string"
      ? within(list)
          .getAllByRole("option")
          .find((item) => item.textContent === label)
      : undefined;
  fireEvent.click(option ?? within(list).getByRole("option", { name: label }));
}

/** Opens a `Dropdown` combobox, reads every option's label, and closes it. */
export function optionLabels(control: HTMLElement): string[] {
  const wasOpen = control.getAttribute("aria-expanded") === "true";
  if (!wasOpen) fireEvent.keyDown(control, { key: "ArrowDown" });
  const listId = control.getAttribute("aria-controls");
  const list = listId ? document.getElementById(listId) : screen.getByRole("listbox");
  const labels = list
    ? within(list)
        .getAllByRole("option")
        .map((option) => option.textContent ?? "")
    : [];
  if (!wasOpen) fireEvent.keyDown(control, { key: "Escape" });
  return labels;
}
