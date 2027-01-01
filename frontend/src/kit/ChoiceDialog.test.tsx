import { afterEach, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ChoiceDialog } from "./ChoiceDialog";

afterEach(cleanup);

it("uses the explicitly chosen answer when it differs from the default", () => {
  const choose = vi.fn();
  render(
    <ChoiceDialog
      title="Restart"
      message="Restart now?"
      choices={[
        { id: "now", label: "Restart now" },
        { id: "later", label: "Later" },
      ]}
      defaultId="later"
      onChoose={choose}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
  expect(choose).toHaveBeenCalledExactlyOnceWith("now");
});
