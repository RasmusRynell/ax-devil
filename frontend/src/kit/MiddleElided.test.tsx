import { afterEach, expect, it } from "vite-plus/test";
import { cleanup, render, screen } from "@testing-library/react";
import { MiddleElided } from "./MiddleElided";

afterEach(cleanup);

it("keeps the full identifier available as text and a tooltip", () => {
  const id = "vehicle-0123456789-abcdef01";
  render(<MiddleElided text={id} />);
  expect(screen.getByTitle(id).textContent).toBe(id);
});
