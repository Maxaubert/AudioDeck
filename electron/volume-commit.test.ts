import { describe, expect, it } from "vitest";
import { createVolumeCommitter } from "./volume-commit.js";

function setup(opts: { refreshOk?: boolean; actual?: () => number | null } = {}) {
  const writes: number[] = [];
  const changes: Array<[string, boolean]> = [];
  const locked = new Set<string>();
  let current: number | null = null;
  const commit = createVolumeCommitter({
    write: async (_id, level) => {
      writes.push(level);
      current = level;
    },
    refresh: async () => opts.refreshOk ?? true,
    readVolume: () => (opts.actual ? opts.actual() : current),
    locked,
    onLockedChange: async (id, l) => {
      changes.push([id, l]);
    },
  });
  return { commit, writes, changes, locked };
}

describe("createVolumeCommitter", () => {
  it("does not lock a device that accepts the level", async () => {
    const s = setup();
    await s.commit("a", 40);
    expect(s.locked.size).toBe(0);
    expect(s.changes).toEqual([]);
  });

  it("locks a device that reverts the level", async () => {
    const s = setup({ actual: () => 10 });
    await s.commit("a", 40);
    expect(s.locked.has("a")).toBe(true);
    expect(s.changes).toEqual([["a", true]]);
  });

  it("does not lock during a drag: older writes are superseded", async () => {
    const s = setup();
    const p = [s.commit("a", 40), s.commit("a", 45), s.commit("a", 50)];
    await Promise.all(p);
    expect(s.writes).toEqual([50]);
    expect(s.locked.size).toBe(0);
    expect(s.changes).toEqual([]);
  });

  it("treats a failed refresh as unknown, not as a mismatch", async () => {
    const s = setup({ refreshOk: false, actual: () => 10 });
    await s.commit("a", 40);
    expect(s.locked.size).toBe(0);
  });

  it("unlocks when the device accepts again", async () => {
    let actual = 10;
    const s = setup({ actual: () => actual });
    await s.commit("a", 40);
    actual = 40;
    await s.commit("a", 40);
    expect(s.locked.has("a")).toBe(false);
    expect(s.changes).toEqual([["a", true], ["a", false]]);
  });
});
