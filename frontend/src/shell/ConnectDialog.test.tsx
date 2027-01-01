import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConnectDialog } from "./ConnectDialog";
import type { WindowBridge } from "../client/windowBridge";

afterEach(() => {
  cleanup();
  delete window.axDevilWindow;
});

function connectWith(connect: NonNullable<WindowBridge["connect"]>) {
  window.axDevilWindow = { connect } as WindowBridge;
}
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Connect" }));

describe("connect dialog", () => {
  it("asks for a password only with a plain server address, passes a link through, and shows the shell's refusal", async () => {
    const connect = vi.fn<NonNullable<WindowBridge["connect"]>>().mockResolvedValue(undefined);
    connectWith(connect);
    const onClose = vi.fn();
    render(<ConnectDialog onClose={onClose} />);
    const address = "Server address or join link";
    expect(screen.queryByLabelText("Password")).toBeNull();

    type(address, "http://host:7340");
    type("Password", "hunter2");
    type(address, "http://host:7340/#join=ann.abc");
    expect(screen.queryByLabelText("Password")).toBeNull();
    submit();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(connect).toHaveBeenLastCalledWith("http://host:7340/#join=ann.abc", undefined);

    cleanup();
    render(<ConnectDialog onClose={onClose} />);
    type(address, "http://host:7340");
    type("Password", "hunter2");
    submit();
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith("http://host:7340", "hunter2"));

    cleanup();
    render(<ConnectDialog onClose={onClose} />);
    const reason = "Enter a server address or a join link.";
    connect.mockRejectedValue(
      new Error(`Error invoking remote method 'window:connect': Error: ${reason}`),
    );
    type(address, "nope");
    submit();
    expect((await screen.findByRole("alert")).textContent).toBe(reason);
  });

  it("says the address is missing instead of connecting without one", () => {
    const connect = vi.fn<NonNullable<WindowBridge["connect"]>>().mockResolvedValue(undefined);
    connectWith(connect);
    render(<ConnectDialog onClose={() => {}} />);
    expect(screen.queryByRole("alert")).toBeNull();
    submit();
    expect(screen.getByRole("alert").textContent).toBe("Required");
    expect(connect).not.toHaveBeenCalled();
  });

  it("says before connecting that a password the server's header cannot carry is no use", () => {
    const connect = vi.fn<NonNullable<WindowBridge["connect"]>>().mockResolvedValue(undefined);
    connectWith(connect);
    render(<ConnectDialog onClose={() => {}} />);
    type("Server address or join link", "http://host:7340");
    for (const password of ["秘密", " hunter2", "hunter2 "]) {
      type("Password", password);
      submit();
      expect(screen.getByRole("alert").textContent).toContain("cannot be used");
    }
    expect(connect).not.toHaveBeenCalled();
  });
});
