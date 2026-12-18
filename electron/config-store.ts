// The one owner of the live config. Main creates a single ConfigStore; the
// poller, the IPC handlers and the tray all read and write through it.
//
// Rules that keep writers from overwriting each other:
//  - get() always returns the newest value.
//  - update(fn) runs fn against the newest value at the moment it runs, so a
//    writer that awaited something in between never saves a stale copy.
//  - The in-memory value changes at once; disk writes are queued in order, so
//    an older write can never land after a newer one.

import { saveConfig as saveConfigToDisk } from "./config.js";
import type { AudioDeckConfig } from "./config.js";

/** What the poller and IPC need from the store. */
export interface ConfigAccess {
  get(): AudioDeckConfig;
  /** Replace the config with `next`. Prefer update() when anything was awaited. */
  save(next: AudioDeckConfig): Promise<void>;
  /**
   * Read-modify-write on the newest config. Return null to change nothing.
   * Resolves with the config in force afterwards.
   */
  update(fn: (current: AudioDeckConfig) => AudioDeckConfig | null): Promise<AudioDeckConfig>;
}

export class ConfigStore implements ConfigAccess {
  private current: AudioDeckConfig;
  /** Tail of the disk-write queue. */
  private writes: Promise<void> = Promise.resolve();

  constructor(
    initial: AudioDeckConfig,
    private readonly persist: (config: AudioDeckConfig) => Promise<void> = (c) =>
      saveConfigToDisk(c),
  ) {
    this.current = initial;
  }

  get(): AudioDeckConfig {
    return this.current;
  }

  save(next: AudioDeckConfig): Promise<void> {
    this.current = next;
    return this.enqueue(next);
  }

  async update(
    fn: (current: AudioDeckConfig) => AudioDeckConfig | null,
  ): Promise<AudioDeckConfig> {
    const next = fn(this.current);
    if (next === null || next === this.current) return this.current;
    this.current = next;
    await this.enqueue(next);
    return next;
  }

  private enqueue(config: AudioDeckConfig): Promise<void> {
    const run = this.writes.then(() => this.persist(config));
    // A failed write must not block the ones after it.
    this.writes = run.catch(() => undefined);
    return run;
  }
}
