// The Device owner announces persisted snapshots to every trusted window, independent of invoke replies.
function installDeviceIpc({ ipcMain, device, sender, windows }) {
  device.subscribe((snapshot) => {
    for (const window of windows()) {
      try {
        window.webContents.send("device:changed", snapshot);
      } catch {
        /* A window can close after enumeration; persistence already succeeded. */
      }
    }
  });
  ipcMain.on("device:values", (event) => {
    try {
      sender(event);
      event.returnValue = device.read();
    } catch {
      event.returnValue = { values: {}, sequence: 0 };
    }
  });
  ipcMain.handle("device:set", async (event, changes, batch) => {
    try {
      const { remote } = sender(event);
      if (remote && Object.keys(changes).some((key) => key.startsWith("ui.agent_")))
        throw new Error("Not allowed");
      const sequence = await device.write(changes, batch);
      return { sequence, reason: null };
    } catch (error) {
      return {
        sequence: error.sequence ?? null,
        reason: `Could not save the device settings: ${error.message}`,
      };
    }
  });
}
module.exports = { installDeviceIpc };
