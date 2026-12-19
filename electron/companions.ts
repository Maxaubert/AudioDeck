// Gaming headsets give Windows two outputs, "Game" and "Voice" (or "Chat").
// AudioDeck shows one row for the headset: the Game output. The Voice output
// is folded away and gets the communications role when Game is chosen.

import type { Endpoint } from "./audioctl.js";
import type { AudioDeckConfig } from "./config.js";

/** A folded voice output and the game output that stands for the headset. */
export interface Companion {
  mainId: string;
  voiceId: string;
}

export interface FoldResult {
  endpoints: Endpoint[];
  companions: Companion[];
}

/** One key per physical USB device; null for anything that is not one. */
function usbDeviceKey(association: string | null): string | null {
  const found = /USB\\(VID_[0-9A-F]{4}&PID_[0-9A-F]{4})&MI_[0-9A-F]{2}\\(.+)&[0-9A-F]{4}$/i.exec(
    association ?? "",
  );
  return found === null ? null : `${found[1]} ${found[2]}`.toLowerCase();
}

export function foldVoiceOutputs(endpoints: Endpoint[]): FoldResult {
  const games = new Map<string, Endpoint>();
  for (const e of endpoints) {
    const key = usbDeviceKey(e.association);
    if (key !== null && e.flow === "render" && /\bgame\b/i.test(e.name)) games.set(key, e);
  }

  const companions: Companion[] = [];
  const kept = endpoints.filter((e) => {
    if (e.flow !== "render" || !/\b(voice|chat)\b/i.test(e.name)) return true;
    const main = games.get(usbDeviceKey(e.association) ?? "");
    // A Game output that cannot play (disabled, gone) must not hide a working one.
    if (main === undefined || (main.state !== "active" && e.state === "active")) return true;
    companions.push({ mainId: main.id, voiceId: e.id });
    return false;
  });

  return { endpoints: kept, companions };
}

/**
 * Take folded voice outputs out of the ranking. The headset keeps whichever of
 * the two ranks was higher. Null when nothing changes.
 */
export function migrateCompanions(
  config: AudioDeckConfig,
  companions: readonly Companion[],
): AudioDeckConfig | null {
  let priority = config.outputPriority;
  for (const { mainId, voiceId } of companions) {
    const voiceAt = priority.indexOf(voiceId);
    if (voiceAt === -1) continue;
    const mainAt = priority.indexOf(mainId);
    priority =
      mainAt === -1 || voiceAt < mainAt
        ? priority.filter((id) => id !== mainId).map((id) => (id === voiceId ? mainId : id))
        : priority.filter((id) => id !== voiceId);
  }
  return priority === config.outputPriority ? null : { ...config, outputPriority: priority };
}
