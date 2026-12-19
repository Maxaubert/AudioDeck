import { describe, expect, it } from "vitest";
import { foldVoiceOutputs, migrateCompanions } from "./companions.js";
import { defaultConfig } from "./config.js";
import type { Endpoint } from "./audioctl.js";

const usb = (mi: string, instance = "9&59BC529&0"): string =>
  `{1}.USB\\VID_046D&PID_0B1C&MI_${mi}\\${instance}&00${mi}`;

function ep(id: string, name: string, association: string | null, over: Partial<Endpoint> = {}): Endpoint {
  return {
    id,
    name,
    flow: "render",
    state: "active",
    isDefault: false,
    isDefaultComms: false,
    formFactor: 1,
    association,
    volume: 50,
    mute: false,
    ...over,
  };
}

const game = ep("game", "Headphones (2- A50 Game)", usb("04"));
const voice = ep("voice", "Headset Earphone (2- A50 Voice)", usb("00"));

describe("foldVoiceOutputs", () => {
  it("folds the voice output into the game output of the same device", () => {
    const { endpoints, companions } = foldVoiceOutputs([voice, game]);
    expect(endpoints.map((e) => e.id)).toEqual(["game"]);
    expect(companions).toEqual([{ mainId: "game", voiceId: "voice" }]);
  });

  it("keeps a voice output whose game sibling is on another device", () => {
    const other = ep("other", "Headphones (A50 Game)", usb("04", "A&29944B1C&0"));
    expect(foldVoiceOutputs([voice, other]).endpoints).toHaveLength(2);
  });

  it("keeps a working voice output when the game output cannot play", () => {
    const off = { ...game, state: "disabled" as const };
    expect(foldVoiceOutputs([voice, off]).endpoints).toHaveLength(2);
  });

  it("leaves microphones and non-USB devices alone", () => {
    const mic = ep("mic", "Chat Mic", usb("02"), { flow: "capture" });
    const virtual = ep("v", "Virtual Voice", null);
    expect(foldVoiceOutputs([game, mic, virtual]).endpoints).toHaveLength(3);
  });
});

describe("migrateCompanions", () => {
  const run = (outputPriority: string[]) =>
    migrateCompanions({ ...defaultConfig(), outputPriority }, [
      { mainId: "game", voiceId: "voice" },
    ])?.outputPriority ?? null;

  it("gives the headset the higher of the two ranks", () => {
    expect(run(["a", "voice", "game", "b"])).toEqual(["a", "game", "b"]);
    expect(run(["a", "game", "b", "voice"])).toEqual(["a", "game", "b"]);
    expect(run(["voice", "a"])).toEqual(["game", "a"]);
  });

  it("changes nothing when voice is not ranked", () => {
    expect(run(["game", "a"])).toBeNull();
  });
});
