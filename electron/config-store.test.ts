import { describe, expect, it } from "vitest";
import { ConfigStore } from "./config-store.js";
import { defaultConfig } from "./config.js";
import type { AudioDeckConfig } from "./config.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("ConfigStore", () => {
  it("makes a saved value visible at once, before the disk write ends", async () => {
    const gate = deferred();
    const store = new ConfigStore(defaultConfig(), () => gate.promise);
    const done = store.save({ ...defaultConfig(), autostart: false });
    expect(store.get().autostart).toBe(false);
    gate.resolve();
    await done;
  });

  it("update runs against the newest config, so a late writer keeps earlier changes", async () => {
    const store = new ConfigStore(defaultConfig(), async () => undefined);
    const stale = store.get();
    await store.save({ ...stale, autostart: false });
    await store.update((c) => ({ ...c, pollIntervalMs: 4000 }));
    expect(store.get().autostart).toBe(false);
    expect(store.get().pollIntervalMs).toBe(4000);
  });

  it("writes to disk in the order of the changes", async () => {
    const written: AudioDeckConfig[] = [];
    const first = deferred();
    let n = 0;
    const store = new ConfigStore(defaultConfig(), async (c) => {
      if (n++ === 0) await first.promise;
      written.push(c);
    });
    const a = store.save({ ...defaultConfig(), pollIntervalMs: 1000 });
    const b = store.save({ ...defaultConfig(), pollIntervalMs: 2000 });
    first.resolve();
    await Promise.all([a, b]);
    expect(written.map((c) => c.pollIntervalMs)).toEqual([1000, 2000]);
  });

  it("does not write when update returns null", async () => {
    let writes = 0;
    const store = new ConfigStore(defaultConfig(), async () => void writes++);
    await store.update(() => null);
    expect(writes).toBe(0);
  });

  it("keeps writing after one write fails", async () => {
    let n = 0;
    const written: number[] = [];
    const store = new ConfigStore(defaultConfig(), async (c) => {
      if (n++ === 0) throw new Error("disk full");
      written.push(c.pollIntervalMs);
    });
    await expect(store.save({ ...defaultConfig(), pollIntervalMs: 1000 })).rejects.toThrow("disk full");
    await store.save({ ...defaultConfig(), pollIntervalMs: 2000 });
    expect(written).toEqual([2000]);
  });
});
