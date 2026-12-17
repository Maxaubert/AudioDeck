// Mirror console.log/error to %APPDATA%\AudioDeck\daemon.log with timestamps.
// Best effort: logging must never crash or slow the daemon.

import { appendFileSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { configDir } from "./config.js";

const MAX_BYTES = 1024 * 1024;
/** The daemon runs for weeks, so the size is re-checked as it writes. */
const CHECK_EVERY = 50;

export function installFileLog(
  file: string = path.join(configDir(), "daemon.log"),
  maxBytes: number = MAX_BYTES,
): void {
  rotateIfLarge(file, maxBytes);
  const counter = { writes: 0 };
  patch("log", file, maxBytes, counter);
  patch("error", file, maxBytes, counter);
}

function patch(level: "log" | "error", file: string, maxBytes: number, counter: { writes: number }): void {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]): void => {
    original(...args);
    try {
      const line = args
        .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.stack ?? String(a) : JSON.stringify(a)))
        .join(" ");
      if (++counter.writes % CHECK_EVERY === 0) rotateIfLarge(file, maxBytes);
      appendFileSync(file, `${new Date().toISOString()} [${level}] ${line}\n`, "utf8");
    } catch {
      // Never let logging break the daemon.
    }
  };
}

/** One-generation rotation keeps the log bounded without a scheduler. */
function rotateIfLarge(file: string, maxBytes: number): void {
  try {
    if (statSync(file).size > maxBytes) renameSync(file, `${file}.old`);
  } catch {
    // Missing file or busy target: nothing to rotate.
  }
}
