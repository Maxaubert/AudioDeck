// Typed wrapper around vendor/headsetcontrol.exe: spawn `-o json`, parse, map errors.
// Consumers treat any HeadsetControlError as "power unknown" and fail open.

import path from "node:path";
import { execQuiet } from "./spawn-quiet.js";

/** Battery statuses HeadsetControl 4.x reports. */
export type BatteryStatus =
  | "BATTERY_AVAILABLE"
  | "BATTERY_CHARGING"
  | "BATTERY_UNAVAILABLE"
  | "BATTERY_HIDERROR"
  | "BATTERY_TIMEOUT";

export interface HeadsetBattery {
  status: BatteryStatus;
  /** Percent 0-100; -1 when unavailable. */
  level: number;
}

export interface HeadsetDevice {
  /** "success" when the device answered; anything else means unreadable. */
  status: string;
  /** Full display name, e.g. "SteelSeries Arctis Nova Pro Wireless". */
  device: string;
  vendor: string;
  product: string;
  id_vendor: string;
  id_product: string;
  capabilities: string[];
  battery?: HeadsetBattery;
}

export interface HeadsetSnapshot {
  version: string;
  devices: HeadsetDevice[];
}

/**
 * The headset-power query surface the daemon consumes. HeadsetControl
 * implements it by spawning the vendor binary; the e2e mock backend
 * implements it in memory.
 */
export interface HeadsetQuerier {
  query(): Promise<HeadsetSnapshot>;
}

export class HeadsetControlError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "HeadsetControlError";
  }
}

/** Default location of the bundled binary, relative to the app root. */
export function defaultHeadsetControlPath(appRoot: string = process.cwd()): string {
  return path.join(appRoot, "vendor", "headsetcontrol.exe");
}

export interface HeadsetControlOptions {
  /** Path to headsetcontrol.exe; defaults to vendor/headsetcontrol.exe. */
  exePath?: string;
  timeoutMs?: number;
}

export class HeadsetControl implements HeadsetQuerier {
  private readonly exePath: string;
  private readonly timeoutMs: number;

  constructor(options: HeadsetControlOptions = {}) {
    this.exePath = options.exePath ?? defaultHeadsetControlPath();
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /** One `headsetcontrol -b -o json` shot. Throws HeadsetControlError on any failure. */
  async query(): Promise<HeadsetSnapshot> {
    let stdout: string;
    try {
      // -b queries battery only: querying all capabilities (no flag) makes the
      // firmware answer for chatmix/EQ too, which fails while the headset is
      // off and degrades status to "partial". Battery is all we need, and
      // fewer HID transactions also means less contention with other tools.
      // HeadsetControl exits non-zero when no supported device is connected but
      // still prints valid JSON, so parse stdout before judging the exit code.
      const result = await execQuiet(this.exePath, ["-b", "-o", "json"], this.timeoutMs);
      stdout = result.stdout;
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: unknown };
      stdout = e.stdout ?? "";
      if (stdout.trim() === "") {
        throw new HeadsetControlError(
          `headsetcontrol failed to run: ${e.message}`,
          typeof e.code === "number" ? e.code : null,
          e.stderr ?? "",
        );
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new HeadsetControlError(
        `headsetcontrol printed invalid JSON: ${stdout.slice(0, 200)}`,
        null,
        "",
      );
    }
    const snapshot = parsed as Partial<HeadsetSnapshot>;
    return {
      version: typeof snapshot.version === "string" ? snapshot.version : "unknown",
      devices: Array.isArray(snapshot.devices) ? snapshot.devices : [],
    };
  }
}

/**
 * Is the headset powered on according to its battery status? Returns null for
 * "unknown" (device did not answer, no battery capability, HID error), which
 * callers must treat as powered on (fail open, never switch away wrongly).
 *
 * Judged on the battery data alone, NOT device.status: HeadsetControl reports
 * status "partial" whenever any of the requested capability queries fails
 * while the battery answer itself is still valid (observed live 2026-07-27 on
 * a Nova Pro Wireless). Gating on status === "success" turns every partial
 * answer into fail-open "powered on", which can suppress the off-switch.
 */
export function headsetPowerState(device: HeadsetDevice): boolean | null {
  if (device.battery === undefined) return null;
  switch (device.battery.status) {
    case "BATTERY_AVAILABLE":
      return true;
    case "BATTERY_CHARGING":
      // On a dock headset, charging means "sitting on the base", i.e. not worn.
      return !isDockHeadset(device);
    case "BATTERY_UNAVAILABLE":
      return false;
    default:
      return null;
  }
}

/**
 * Headsets that charge only on their base station, so "charging" means docked.
 * The base keeps its USB audio endpoints active while the headset rests on it,
 * and the battery status is the only sign that the headset is off the head.
 * Measured live 2026-12-17 on an Astro A50 Gen 5: BATTERY_AVAILABLE off the
 * dock, BATTERY_CHARGING on it. Other headsets (Arctis Nova Pro and friends)
 * charge from a cable while in use, so "charging" must stay "on" for them.
 */
export function isDockHeadset(device: HeadsetDevice): boolean {
  return /astro\s*a50/i.test(device.device) || deviceUsbKey(device) === "046d:0b1c";
}

/** Is this a dock headset that HeadsetControl reports as resting on its base? */
export function headsetDocked(device: HeadsetDevice): boolean {
  return device.battery?.status === "BATTERY_CHARGING" && isDockHeadset(device);
}

/**
 * Match a HeadsetControl device to a Windows endpoint.
 *
 * The USB ids in the endpoint's association are the reliable key, because this
 * app renames endpoints as a feature: a headset renamed "Steelseries (Arctis
 * Nova Pro)" no longer contains the product name, the name match silently
 * stopped matching, and the daemon never saw the headset power off (observed
 * live 2026-07-31). The name match stays as the fallback for endpoints that
 * carry no USB ids, Bluetooth and virtual devices among them.
 */
export function matchesEndpoint(
  device: HeadsetDevice,
  endpoint: { name: string; association: string | null },
): boolean {
  return (
    matchesEndpointUsbIds(device, endpoint.association) ||
    matchesEndpointName(device, endpoint.name)
  );
}

/**
 * "vid:pid" out of a device interface path like `{1}.USB\VID_1038&PID_12E0\...`,
 * or null when the endpoint carries no USB ids. The key names the model, not
 * the port: moving the dongle to another USB port keeps it.
 */
export function endpointUsbKey(association: string | null): string | null {
  if (association === null) return null;
  const found = /VID_([0-9a-f]{4})&PID_([0-9a-f]{4})/i.exec(association);
  if (found === null || found[1] === undefined || found[2] === undefined) return null;
  return `${found[1].toLowerCase()}:${found[2].toLowerCase()}`;
}

/** The same "vid:pid" key for a HeadsetControl device. */
export function deviceUsbKey(device: HeadsetDevice): string {
  return `${hexId(device.id_vendor)}:${hexId(device.id_product)}`;
}

function matchesEndpointUsbIds(device: HeadsetDevice, association: string | null): boolean {
  const key = endpointUsbKey(association);
  return key !== null && key === deviceUsbKey(device);
}

/** "0x12e0", "12E0" and "0X12E0" are the same id. */
function hexId(id: string): string {
  return id.trim().toLowerCase().replace(/^0x/, "");
}

/**
 * Match by name: every word of the product name must appear in the endpoint's
 * friendly name (Windows names look like "Speakers (Arctis Nova Pro Wireless)"
 * while HeadsetControl says "SteelSeries Arctis Nova Pro Wireless").
 */
function matchesEndpointName(device: HeadsetDevice, endpointName: string): boolean {
  const haystack = endpointName.toLowerCase();
  const words = device.product
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  return words.length > 0 && words.every((w) => haystack.includes(w));
}
