import { describe, expect, it } from "vitest";
import { HEADSET_MEMORY_MS, HeadsetPowerMemory, evaluateAvailability } from "./availability.js";
import type { Endpoint } from "./audioctl.js";
import type { BatteryStatus, HeadsetSnapshot } from "./headsetcontrol.js";

const HEADSET: Endpoint = {
  id: "nova",
  name: "Steelseries (Arctis Nova Pro Wireless)",
  flow: "render",
  state: "active",
  isDefault: false,
  isDefaultComms: false,
  formFactor: 3,
  association: String.raw`{1}.USB\VID_1038&PID_12E0&MI_00\7&771F741&0&0000`,
  volume: 100,
  mute: false,
} as Endpoint;

function snapshot(status: BatteryStatus | null): HeadsetSnapshot {
  if (status === null) return { version: "4.0.0", devices: [] };
  return {
    version: "4.0.0",
    devices: [
      {
        status: "partial",
        device: "SteelSeries Arctis Nova Pro Wireless",
        vendor: "SteelSeries",
        product: "Arctis Nova Pro Wireless",
        id_vendor: "0x1038",
        id_product: "0x12e0",
        capabilities: ["CAP_BATTERY_STATUS"],
        battery: { status, level: -1 },
      },
    ],
  };
}

function reason(headsets: HeadsetSnapshot | null, memory: HeadsetPowerMemory, now: number) {
  return evaluateAvailability([HEADSET], headsets, memory, now)[0]?.reason;
}

describe("evaluateAvailability with headset memory", () => {
  it("keeps a headset off when the next query misses it (dongle replug)", () => {
    const memory = new HeadsetPowerMemory();
    expect(reason(snapshot("BATTERY_UNAVAILABLE"), memory, 0)).toBe("headset-off");
    expect(reason(snapshot(null), memory, 2_000)).toBe("headset-off");
    expect(reason(null, memory, 4_000)).toBe("headset-off");
  });

  it("keeps the last answer through a HID error", () => {
    const memory = new HeadsetPowerMemory();
    reason(snapshot("BATTERY_UNAVAILABLE"), memory, 0);
    expect(reason(snapshot("BATTERY_HIDERROR"), memory, 2_000)).toBe("headset-off");
  });

  it("falls back to plain endpoint state once the memory is stale", () => {
    const memory = new HeadsetPowerMemory();
    reason(snapshot("BATTERY_UNAVAILABLE"), memory, 0);
    expect(reason(snapshot(null), memory, HEADSET_MEMORY_MS + 1)).toBe("endpoint-active");
  });

  it("does not refresh the memory from a recalled state", () => {
    const memory = new HeadsetPowerMemory();
    reason(snapshot("BATTERY_UNAVAILABLE"), memory, 0);
    reason(snapshot(null), memory, HEADSET_MEMORY_MS - 1);
    expect(reason(snapshot(null), memory, HEADSET_MEMORY_MS + 1)).toBe("endpoint-active");
  });

  it("a fresh answer always wins over the memory", () => {
    const memory = new HeadsetPowerMemory();
    reason(snapshot("BATTERY_UNAVAILABLE"), memory, 0);
    expect(reason(snapshot("BATTERY_AVAILABLE"), memory, 1_000)).toBe("headset-on");
  });

  it("fails open with no memory, as before", () => {
    const memory = new HeadsetPowerMemory();
    expect(reason(snapshot("BATTERY_TIMEOUT"), memory, 0)).toBe("headset-unknown-fail-open");
    expect(reason(snapshot(null), memory, 0)).toBe("endpoint-active");
  });
});

describe("evaluateAvailability for a dock headset", () => {
  const A50: Endpoint = {
    ...HEADSET,
    id: "a50",
    name: "Headphones (2- A50 Game)",
    association: String.raw`{1}.USB\VID_046D&PID_0B1C&MI_04\9&59BC529&0&0004`,
  } as Endpoint;

  function a50(status: BatteryStatus): HeadsetSnapshot {
    return {
      version: "4.0.0",
      devices: [
        {
          status: "success",
          device: "Logitech ASTRO A50 Gen 5",
          vendor: "Logitech",
          product: "A50",
          id_vendor: "0x046d",
          id_product: "0x0b1c",
          capabilities: ["CAP_BATTERY_STATUS"],
          battery: { status, level: 57 },
        },
      ],
    };
  }

  it("is unavailable while docked and available once lifted off", () => {
    const memory = new HeadsetPowerMemory();
    const docked = evaluateAvailability([A50], a50("BATTERY_CHARGING"), memory, 0)[0];
    expect(docked?.available).toBe(false);
    expect(docked?.reason).toBe("headset-docked");
    const worn = evaluateAvailability([A50], a50("BATTERY_AVAILABLE"), memory, 1_000)[0];
    expect(worn?.available).toBe(true);
    expect(worn?.reason).toBe("headset-on");
  });
});
