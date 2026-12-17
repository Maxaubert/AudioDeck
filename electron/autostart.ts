// Autostart with Windows via the HKCU Run key, on by default, toggleable in UI.
// Uses reg.exe so no native module is needed; HKCU writes need no elevation.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const VALUE_NAME = "AudioDeck";

/**
 * Marks a launch as Windows starting AudioDeck rather than someone opening it.
 *
 * Only that case should go straight to the tray. Opening the app by hand and
 * getting no window looks like it failed to start, which is exactly how it read
 * after an install.
 */
export const STARTUP_FLAG = "--startup";

/** Whether this process was launched by the Run key rather than by a person. */
export function startedByWindows(): boolean {
  return process.argv.includes(STARTUP_FLAG);
}

/**
 * The command the Run key launches, quoted against spaces.
 *
 * A portable build runs from a temp copy that is deleted when it exits, so it
 * must register the portable exe the user started, not process.execPath.
 */
export function launchCommand(): string {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath;
  return `"${exe}" ${STARTUP_FLAG}`;
}

export async function setAutostart(enabled: boolean): Promise<void> {
  if (enabled) {
    await execFileAsync(
      "reg.exe",
      ["add", RUN_KEY, "/v", VALUE_NAME, "/t", "REG_SZ", "/d", launchCommand(), "/f"],
      { windowsHide: true },
    );
    return;
  }
  try {
    await execFileAsync("reg.exe", ["delete", RUN_KEY, "/v", VALUE_NAME, "/f"], {
      windowsHide: true,
    });
  } catch {
    // Already absent: disabling is idempotent.
  }
}
