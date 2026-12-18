// Captures docs/screenshots/{devices,settings}.png from the real app
// window (built output, AUDIODECK_TEST_MODE=1: no tray, no registry writes).
// Run `npm run build` first; `npm run screenshots` does both.

import { _electron as electron } from "@playwright/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(repoRoot, "docs", "screenshots");
await mkdir(outDir, { recursive: true });

// A throwaway profile: the real %APPDATA%\AudioDeck config is never read or
// written, and guideSeen is true so the first-run guide modal does not cover
// the pages being captured.
const appData = await mkdtemp(path.join(os.tmpdir(), "audiodeck-shots-"));
await mkdir(path.join(appData, "AudioDeck"), { recursive: true });
await writeFile(path.join(appData, "AudioDeck", "config.json"), JSON.stringify({ guideSeen: true }), "utf8");

const app = await electron.launch({
  args: ["."],
  cwd: repoRoot,
  // Hidden: a window that flashes up and away is distracting, and
  // page.screenshot captures an unshown window just the same.
  env: { ...process.env, AUDIODECK_TEST_MODE: "1", AUDIODECK_HIDDEN_WINDOW: "1", APPDATA: appData },
});

const page = await app.firstWindow();
await page.setViewportSize({ width: 1180, height: 900 });
await page.waitForSelector('[data-loaded="true"]', { timeout: 30_000 });
// Let the first real poll land so badges and volumes are populated.
await page.waitForTimeout(2500);

const views = [
  { tab: "Devices", file: "devices.png" },
  { tab: "Settings", file: "settings.png" },
];

for (const { tab, file } of views) {
  await page.getByRole("button", { name: tab, exact: true }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, file) });
  console.log(`captured ${file}`);
}

await app.close();
await rm(appData, { recursive: true, force: true });
