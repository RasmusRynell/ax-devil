"""Run one test process in a private Windows console. Closing stdin sends it a real Ctrl+C."""

import ctypes
import os
import subprocess
import sys
import threading

kernel = ctypes.WinDLL("kernel32", use_last_error=True)


def interrupt(pid):
    kernel.FreeConsole()
    # CTRL_C_EVENT cannot target a process group. Only broadcast after attaching to the
    # console we created, ignoring the event in this helper but not in the child.
    if not kernel.AttachConsole(pid) or not kernel.SetConsoleCtrlHandler(None, True):
        raise ctypes.WinError(ctypes.get_last_error())
    if not kernel.GenerateConsoleCtrlEvent(0, 0):
        raise ctypes.WinError(ctypes.get_last_error())


startup = subprocess.STARTUPINFO()
startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
startup.wShowWindow = subprocess.SW_HIDE
# A runner can pass down the flag that ignores Ctrl+C. A new console isolates the
# broadcast, but the child still inherits this flag from us at process creation.
if not kernel.SetConsoleCtrlHandler(None, False):
    raise ctypes.WinError(ctypes.get_last_error())
with subprocess.Popen(
    sys.argv[1:],
    startupinfo=startup,
    creationflags=subprocess.CREATE_NEW_CONSOLE,
    stdin=subprocess.DEVNULL,
    stdout=sys.stdout,
    stderr=sys.stderr,
) as child:
    # Propagate an early exit even if the caller is still waiting for the readiness message.
    trigger = threading.Thread(target=os.read, args=(0, 1), daemon=True)
    trigger.start()
    try:
        while trigger.is_alive() and child.poll() is None:
            trigger.join(0.05)
        if child.poll() is None:
            interrupt(child.pid)
        sys.exit(child.wait(timeout=10))
    finally:
        if child.poll() is None:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(child.pid)], check=True)
