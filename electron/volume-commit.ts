// Volume writes for one device, one at a time, with a read-back that detects
// hardware which owns its own level (accepts the call, then reverts).
//
// The read-back is only meaningful when nothing else touched the device in
// between. A fader drag commits every ~60 ms, so a write can land while an
// earlier one is still reading back. Writes for one id are therefore queued,
// a write that a newer one has replaced is skipped, and the read-back is
// skipped when a newer write is pending or the refresh did not happen.

export interface VolumeCommitDeps {
  write(id: string, level: number): Promise<void>;
  /** Re-read device state. Resolves false when the read failed. */
  refresh(): Promise<boolean>;
  /** Volume from the latest snapshot, or null when unknown. */
  readVolume(id: string): number | null;
  locked: { has(id: string): boolean; add(id: string): unknown; delete(id: string): unknown };
  /** Called after the locked set changed for one id. */
  onLockedChange(id: string, locked: boolean): Promise<void>;
}

export function createVolumeCommitter(deps: VolumeCommitDeps): (id: string, level: number) => Promise<void> {
  const tails = new Map<string, Promise<void>>();
  const latest = new Map<string, number>();

  return (id, level) => {
    const wanted = Math.round(level);
    const seq = (latest.get(id) ?? 0) + 1;
    latest.set(id, seq);

    const run = (tails.get(id) ?? Promise.resolve()).then(async () => {
      // A newer write for this device is queued: it supersedes this one.
      if (latest.get(id) !== seq) return;
      await deps.write(id, wanted);
      const refreshed = await deps.refresh();
      if (latest.get(id) !== seq || !refreshed) return;
      // Tolerate a point of rounding either way.
      const actual = deps.readVolume(id);
      const ignored = actual !== null && Math.abs(actual - wanted) > 1;
      const before = deps.locked.has(id);
      if (ignored === before) return;
      if (ignored) deps.locked.add(id);
      else deps.locked.delete(id);
      await deps.onLockedChange(id, ignored);
    });

    const tail = run.catch(() => undefined);
    tails.set(id, tail);
    void tail.then(() => {
      if (tails.get(id) === tail) {
        tails.delete(id);
        latest.delete(id);
      }
    });
    return run;
  };
}
