import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installFileLog } from "./filelog.js";

const origLog = console.log;
const origError = console.error;
afterEach(() => {
  console.log = origLog;
  console.error = origError;
});

describe("installFileLog", () => {
  it("rotates while running, not only at startup", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "filelog-"));
    const file = path.join(dir, "daemon.log");
    try {
      console.log = () => undefined; // quiet: the patch wraps this stub
      console.error = () => undefined;
      installFileLog(file, 2000);
      for (let i = 0; i < 400; i++) console.error("x".repeat(100));
      expect(existsSync(`${file}.old`)).toBe(true);
      expect(statSync(file).size).toBeLessThan(2000 + 50 * 130);
    } finally {
      console.log = origLog;
      console.error = origError;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
