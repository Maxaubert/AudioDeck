import { beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "./config-store.js";
import { defaultConfig } from "./config.js";
import { Poller } from "./poller.js";
import type { AudioControl, Endpoint } from "./audioctl.js";
import type { AudioDeckConfig } from "./config.js";
import type { HeadsetQuerier } from "./headsetcontrol.js";

beforeAll(() => {
  process.env.AUDIODECK_TEST_MODE = "1";
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

const SPEAKERS = "{p-speakers}";
const HEADSET = "{p-headset}";
const MIC = "{p-mic}";

function ep(id: string, over: Partial<Endpoint> = {}): Endpoint {
  return {
    id,
    name: id,
    flow: "render",
    state: "active",
    isDefault: false,
    isDefaultComms: false,
    formFactor: 1,
    association: null,
    volume: 50,
    mute: false,
    ...over,
  };
}

/** audioctl whose endpoint list the test controls; records set-default calls. */
function fakeAudio(initial: Endpoint[]) {
  const state = { endpoints: initial, setDefaults: [] as string[], listError: null as Error | null };
  const audioctl = {
    list: async () => {
      if (state.listError !== null) throw state.listError;
      return state.endpoints;
    },
    setDefault: async (id: string) => {
      state.setDefaults.push(id);
      // A set-default sticks: move the default flag like Windows would.
      const target = state.endpoints.find((e) => e.id === id);
      state.endpoints = state.endpoints.map((e) =>
        target !== undefined && e.flow === target.flow ? { ...e, isDefault: e.id === id } : e,
      );
    },
    rename: async () => undefined,
    setType: async () => undefined,
  } as unknown as AudioControl;
  return { audioctl, state };
}

const noHeadsets: HeadsetQuerier = {
  query: async () => ({ devices: [] }) as never,
};

function setup(endpoints: Endpoint[], config: Partial<AudioDeckConfig> = {}) {
  const audio = fakeAudio(endpoints);
  const saved: AudioDeckConfig[] = [];
  const store = new ConfigStore({ ...defaultConfig(), ...config }, async (c) => void saved.push(c));
  const poller = new Poller({ audioctl: audio.audioctl, headsetControl: noHeadsets, config: store });
  return { ...audio, store, saved, poller };
}

describe("Poller state loop", () => {
  it("publishes a snapshot after the first tick and none before", async () => {
    const { poller } = setup([ep(SPEAKERS, { isDefault: true })]);
    expect(poller.snapshot()).toBeNull();
    await poller.refreshNow();
    expect(poller.snapshot()?.endpoints.map((e) => e.id)).toEqual([SPEAKERS]);
  });

  it("seeds a first-run priority list with the current default first", async () => {
    const { poller, store } = setup([ep(HEADSET), ep(SPEAKERS, { isDefault: true })]);
    await poller.refreshNow();
    expect(store.get().outputPriority).toEqual([SPEAKERS, HEADSET]);
  });

  it("does not take over a default the user chose before the first tick", async () => {
    // A default that is available but not the winner reads as a manual choice.
    const { poller, state, store } = setup(
      [ep(SPEAKERS, { isDefault: true }), ep(HEADSET)],
      { outputPriority: [HEADSET, SPEAKERS] },
    );
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([]);
    expect(store.get().override.output).toBe(true);
  });

  it("switches to the top ranked device when it becomes available", async () => {
    const { poller, state } = setup(
      [ep(SPEAKERS, { isDefault: true }), ep(HEADSET, { state: "unplugged" })],
      { outputPriority: [HEADSET, SPEAKERS] },
    );
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([]);
    state.endpoints = [ep(SPEAKERS, { isDefault: true }), ep(HEADSET)];
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([HEADSET]);
  });

  it("switches away from a device that drops out", async () => {
    const { poller, state } = setup(
      [ep(HEADSET, { isDefault: true }), ep(SPEAKERS)],
      { outputPriority: [HEADSET, SPEAKERS] },
    );
    await poller.refreshNow();
    state.endpoints = [ep(HEADSET, { isDefault: true, state: "unplugged" }), ep(SPEAKERS)];
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([SPEAKERS]);
  });

  it("does nothing while paused, but keeps the snapshot fresh", async () => {
    const { poller, state } = setup(
      [ep(HEADSET, { isDefault: true }), ep(SPEAKERS)],
      { outputPriority: [HEADSET, SPEAKERS] },
    );
    poller.setPaused(true);
    await poller.refreshNow();
    state.endpoints = [ep(HEADSET, { isDefault: true, state: "unplugged" }), ep(SPEAKERS)];
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([]);
    expect(poller.snapshot()?.availability.find((a) => a.endpoint.id === HEADSET)?.available).toBe(false);
    expect(poller.isPaused()).toBe(true);
  });

  it("does not replay a drop-out that happened while paused", async () => {
    const { poller, state } = setup(
      [ep(HEADSET, { isDefault: true }), ep(SPEAKERS)],
      { outputPriority: [HEADSET, SPEAKERS] },
    );
    poller.setPaused(true);
    await poller.refreshNow();
    state.endpoints = [ep(HEADSET, { state: "unplugged" }), ep(SPEAKERS, { isDefault: true })];
    await poller.refreshNow();
    poller.setPaused(false);
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([]);
  });

  it("handles output and capture flows separately", async () => {
    const mic2 = "{p-mic2}";
    const { poller, state } = setup(
      [
        ep(SPEAKERS, { isDefault: true }),
        ep(MIC, { flow: "capture", state: "unplugged" }),
        ep(mic2, { flow: "capture", isDefault: true }),
      ],
      { outputPriority: [SPEAKERS], micPriority: [MIC, mic2] },
    );
    await poller.refreshNow();
    state.endpoints = [
      ep(SPEAKERS, { isDefault: true }),
      ep(MIC, { flow: "capture" }),
      ep(mic2, { flow: "capture", isDefault: true }),
    ];
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([MIC]);
  });

  it("keeps the last state when audioctl fails", async () => {
    const { poller, state } = setup([ep(SPEAKERS, { isDefault: true })]);
    await poller.refreshNow();
    const before = poller.snapshot();
    state.listError = new Error("boom");
    await poller.refreshNow();
    expect(poller.snapshot()).toBe(before);
  });

  it("keeps the last state when audioctl lists nothing", async () => {
    const { poller, state, store } = setup([ep(SPEAKERS, { isDefault: true })]);
    await poller.refreshNow();
    const ranked = store.get().outputPriority;
    state.endpoints = [];
    await poller.refreshNow();
    expect(poller.snapshot()?.endpoints).toHaveLength(1);
    expect(store.get().outputPriority).toEqual(ranked);
  });

  it("holds the override when something else moves the default, and persists it", async () => {
    const { poller, state, store, saved } = setup(
      [ep(SPEAKERS, { isDefault: true }), ep(HEADSET)],
      { outputPriority: [SPEAKERS, HEADSET] },
    );
    await poller.refreshNow();
    expect(store.get().override.output).toBe(false);
    // The user picks the headset by hand, outside AudioDeck.
    state.endpoints = [ep(SPEAKERS), ep(HEADSET, { isDefault: true })];
    await poller.refreshNow();
    expect(state.setDefaults).toEqual([]);
    expect(store.get().override.output).toBe(true);
    expect(saved.at(-1)?.override.output).toBe(true);
  });

  it("re-applies a customization the driver reset, even while paused", async () => {
    const renames: string[][] = [];
    const { poller, audioctl } = setup(
      [ep("{p-custom}", { name: "Driver Default (HD Audio)", isDefault: true })],
      { customizations: { "{p-custom}": { name: "Desk" } } },
    );
    audioctl.rename = async (id: string, name: string) => void renames.push([id, name]);
    poller.setPaused(true);
    await poller.refreshNow();
    expect(renames).toEqual([["{p-custom}", "Desk"]]);
  });

  it("serializes concurrent refreshes", async () => {
    const { poller, state } = setup([ep(SPEAKERS, { isDefault: true })]);
    let active = 0;
    let overlapped = false;
    const original = state.endpoints;
    const audio = (poller as unknown as { deps: { audioctl: AudioControl } }).deps.audioctl;
    audio.list = async () => {
      active++;
      if (active > 1) overlapped = true;
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return original;
    };
    await Promise.all([poller.refreshNow(), poller.refreshNow(), poller.refreshNow()]);
    expect(overlapped).toBe(false);
  });

  it("keeps a config change made during seeding", async () => {
    const { poller, store } = setup([ep(HEADSET), ep(SPEAKERS, { isDefault: true })]);
    const original = store.update.bind(store);
    let injected = false;
    // A writer lands between seedLists reading the config and saving its result.
    store.update = async (fn) => {
      if (!injected) {
        injected = true;
        await store.save({ ...store.get(), autostart: false });
      }
      return original(fn);
    };
    await poller.refreshNow();
    expect(store.get().autostart).toBe(false);
    expect(store.get().outputPriority).toEqual([SPEAKERS, HEADSET]);
  });
});

describe("Poller headset query failures", () => {
  it("logs one line per outage and one on recovery", async () => {
    let fail = true;
    const flaky: HeadsetQuerier = {
      query: async () => {
        if (fail) throw new Error("timed out");
        return { devices: [] } as never;
      },
    };
    const audio = fakeAudio([ep(SPEAKERS, { isDefault: true })]);
    const store = new ConfigStore(defaultConfig(), async () => undefined);
    const poller = new Poller({ audioctl: audio.audioctl, headsetControl: flaky, config: store });
    const lines = (spy: typeof console.log, text: string) =>
      vi.mocked(spy).mock.calls.filter((c) => String(c[0]).includes(text)).length;

    // A changed endpoint list makes the gate ask again on the next tick.
    await poller.refreshNow();
    audio.state.endpoints = [...audio.state.endpoints, ep(HEADSET)];
    await poller.refreshNow();
    expect(lines(console.error, "headset detection failed")).toBe(1);

    fail = false;
    audio.state.endpoints = [...audio.state.endpoints, ep(MIC, { flow: "capture" })];
    await poller.refreshNow();
    expect(lines(console.log, "headset detection is working again")).toBe(1);
  });
});

describe("Poller headset with game and voice outputs", () => {
  const usb = (mi: string): string => `{1}.USB\\VID_046D&PID_0B1C&MI_${mi}\\9&59BC529&0&00${mi}`;

  it("shows one row, switches to game and gives voice the calls", async () => {
    const audio = fakeAudio([
      ep(SPEAKERS),
      ep("{game}", { name: "Headphones (A50 Game)", association: usb("04") }),
      ep("{voice}", { name: "Earphone (A50 Voice)", association: usb("00"), isDefault: true }),
    ]);
    const roles: string[] = [];
    const set = audio.audioctl.setDefault;
    audio.audioctl.setDefault = async (id, role) => {
      roles.push(`${id} ${role ?? "all"}`);
      if (role === undefined) await set(id);
    };
    const store = new ConfigStore(
      { ...defaultConfig(), outputPriority: ["{voice}", SPEAKERS, "{game}"] },
      async () => undefined,
    );
    const poller = new Poller({ audioctl: audio.audioctl, headsetControl: noHeadsets, config: store });

    await poller.refreshNow();
    expect(poller.snapshot()?.endpoints.map((e) => e.id)).toEqual([SPEAKERS, "{game}"]);
    expect(store.get().outputPriority).toEqual(["{game}", SPEAKERS]);
    expect(roles).toEqual(["{game} all", "{voice} communications"]);
  });
});

describe("Poller contention", () => {
  it("reports no contested flows at the start and clears on request", async () => {
    const { poller } = setup([ep(SPEAKERS, { isDefault: true })]);
    await poller.refreshNow();
    expect(poller.contested()).toEqual([]);
    poller.clearContention();
    expect(poller.contested()).toEqual([]);
  });
});
