import { afterEach, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MenuButton } from "./Button";

afterEach(cleanup);

it("opens the menu, hands over the chosen command and returns focus to the button", () => {
  const onSelect = vi.fn();
  render(
    <MenuButton
      label="Export"
      entries={[{ kind: "action", id: "csv", label: "As CSV" }]}
      onSelect={onSelect}
    />,
  );
  const button = screen.getByRole("button", { name: "Export" });
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.click(button);
  fireEvent.click(screen.getByRole("menuitem", { name: "As CSV" }));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "csv" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(button);
});
