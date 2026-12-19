// ipcMain handlers backing the AudioDeckApi contract. Maps renderer requests
// onto the daemon's services; owns no state of its own.

import { app, BrowserWindow, ipcMain } from "electron";
import { deviceTypeByKey } from "../shared/deviceTypes.js";
import { evaluateAvailability } from "./availability.js";
import { mergeVisibleOrder } from "./rules.js";
import { dedupeEndpoints } from "./dedupe.js";
import { foldVoiceOutputs } from "./companions.js";
import { restartShellHost } from "./reapply.js";
import { groupSessions } from "./mixer.js";
import { flatProfile } from "../shared/eq.js";
import { runEqualizerApoSetup } from "./eqapo/install.js";
import { IPC } from "../shared/ipc.js";
import type { EffectsService } from "./eqapo/service.js";
import type { EffectsStatusView, EqProfileView, MixerState } from "../shared/ipc.js";
import type { AudioControl, EndpointFlow } from "./audioctl.js";
import type { AppIconCache } from "./icons.js";
import type { AudioDeckConfig } from "./config.js";
import type { ConfigAccess } from "./config-store.js";
import type { Poller, PollSnapshot } from "./poller.js";
import { createVolumeCommitter } from "./volume-commit.js";
import type { AppState, DeviceView } from "../shared/ipc.js";

/**
 * AUDIODECK_GUIDE=1: reopen the first-run guide on every launch and throw the
 * dismissal away, so it can be worked on with `npm run dev` without resetting
 * config or reinstalling between attempts. `npm run dev:guide` sets it.
 */
const guideAlways = process.env.AUDIODECK_GUIDE === "1";

export interface IpcDeps {
  audioctl: AudioControl;
  poller: Poller;
  effects: EffectsService;
  icons: AppIconCache;
  /** The one owner of the live config; every read and write goes through it. */
  config: ConfigAccess;
  /** Toggle automation pause; main keeps poller and tray checkbox in sync. */
  setPaused: (paused: boolean) => Promise<void>;
  /** Apply the autostart flag to the HKCU Run key. */
  applyAutostart: (enabled: boolean) => Promise<void>;
}

export function registerIpc(deps: IpcDeps): void {
  const { audioctl, poller } = deps;

  ipcMain.handle(IPC.getState, async (): Promise<AppState> => {
    const snapshot = poller.snapshot() ?? (await freshSnapshot(audioctl));
    const config = deps.config.get();
    // Read from the config each time: identity migration rewrites it too.
    const lockedIds = new Set(config.volumeLocked);
    const devices: DeviceView[] = snapshot.availability.map((a) => ({
      id: a.endpoint.id,
      name: a.endpoint.name,
      alias: config.aliases[a.endpoint.id] ?? null,
      flow: a.endpoint.flow,
      state: a.endpoint.state,
      isDefault: a.endpoint.isDefault,
      isDefaultComms: a.endpoint.isDefaultComms,
      formFactor: a.endpoint.formFactor ?? null,
      volume: a.endpoint.volume,
      mute: a.endpoint.mute,
      volumeLocked: lockedIds.has(a.endpoint.id),
      available: a.available,
      availabilityReason: a.reason,
    }));
    return {
      devices,
      outputPriority: config.outputPriority,
      micPriority: config.micPriority,
      override: { ...config.override },
      paused: poller.isPaused(),
      contested: poller.contested().map((c) => ({
        ...c,
        deviceName: devices.find((d) => d.id === c.deviceId)?.name ?? "Another program",
      })),
      autostart: config.autostart,
      pollIntervalMs: config.pollIntervalMs,
      guideSeen: guideAlways ? false : config.guideSeen,
      appVersion: app.getVersion(),
    };
  });

  ipcMain.handle(IPC.setPriority, async (_e, flow: EndpointFlow, ids: string[]) => {
    const key = flow === "capture" ? "micPriority" : "outputPriority";
    const cleaned = Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
    poller.clearContention();
    const config = deps.config.get();
    // The renderer sends the rows it can see, which is not the whole list: the
    // ranked view hides endpoints Windows only remembers. Removing a device is
    // removeFromPriority's job, so an id missing from this call never means
    // "drop it".
    await deps.config.save({ ...config, [key]: mergeVisibleOrder(config[key], cleaned) });
    await poller.refreshNow();
  });

  ipcMain.handle(IPC.addToPriority, async (_e, flow: EndpointFlow, id: string) => {
    if (typeof id !== "string" || id === "") return;
    poller.clearContention();
    const config = deps.config.get();
    const priorityKey = flow === "capture" ? ("micPriority" as const) : ("outputPriority" as const);
    const excludedKey = flow === "capture" ? ("mic" as const) : ("output" as const);
    if (config[priorityKey].includes(id)) return;
    await deps.config.save({
      ...config,
      [priorityKey]: [...config[priorityKey], id],
      excluded: {
        ...config.excluded,
        [excludedKey]: config.excluded[excludedKey].filter((x) => x !== id),
      },
    });
    await poller.refreshNow();
  });

  ipcMain.handle(IPC.removeFromPriority, async (_e, flow: EndpointFlow, id: string) => {
    if (typeof id !== "string" || id === "") return;
    poller.clearContention();
    const config = deps.config.get();
    const priorityKey = flow === "capture" ? ("micPriority" as const) : ("outputPriority" as const);
    const excludedKey = flow === "capture" ? ("mic" as const) : ("output" as const);
    const excludedIds = config.excluded[excludedKey];
    await deps.config.save({
      ...config,
      [priorityKey]: config[priorityKey].filter((x) => x !== id),
      excluded: {
        ...config.excluded,
        [excludedKey]: excludedIds.includes(id) ? excludedIds : [...excludedIds, id],
      },
    });
    await poller.refreshNow();
  });

  ipcMain.handle(IPC.setDefault, async (_e, id: string) => {
    // A user-chosen default is a manual override; the rules engine sees the
    // deviation on the next tick and engages the hold (design: behavior rules).
    // It also counts as a fresh instruction, so a flow AudioDeck gave up on
    // gets another attempt.
    poller.clearContention();
    await poller.setDefault(id);
    await poller.refreshNow();
  });

  // Hardware that owns its own level accepts the call and then reverts, so
  // each write is read back. See volume-commit.ts for why that is serialized.
  // The locked set lives in the config alone: has() reads it, and the config
  // update in onLockedChange is the only writer.
  const commitVolume = createVolumeCommitter({
    write: (id, level) => audioctl.setVolume(id, level),
    refresh: () => poller.refreshNow(),
    readVolume: (id) => poller.snapshot()?.endpoints.find((e) => e.id === id)?.volume ?? null,
    locked: {
      has: (id) => deps.config.get().volumeLocked.includes(id),
      add: () => undefined,
      delete: () => undefined,
    },
    onLockedChange: async (id, locked) => {
      console.log(`[ipc] ${id} ${locked ? "ignored a volume change, marking it locked" : "accepts volume again"}`);
      await deps.config.update((c) => ({
        ...c,
        volumeLocked: locked
          ? [...c.volumeLocked.filter((x) => x !== id), id]
          : c.volumeLocked.filter((x) => x !== id),
      }));
    },
  });

  ipcMain.handle(IPC.setVolume, async (_e, id: string, level: number) => {
    await commitVolume(id, level);
  });

  ipcMain.handle(IPC.setMute, async (_e, id: string, mute: boolean) => {
    if (mute) await audioctl.mute(id);
    else await audioctl.unmute(id);
    await poller.refreshNow();
  });

  ipcMain.handle(IPC.setEndpointEnabled, async (_e, id: string, enabled: boolean) => {
    if (enabled) await audioctl.enable(id);
    else await audioctl.disable(id);
    await poller.refreshNow();
  });

  // Exe paths the last sessions poll actually reported. getAppIcon serves only
  // these, so the renderer cannot probe arbitrary files for icons.
  const iconableExes = new Set<string>();

  ipcMain.handle(IPC.getMixer, async (): Promise<MixerState> => {
    const sessions = await audioctl.sessions();
    for (const s of sessions) {
      if (s.exePath !== null) iconableExes.add(s.exePath.toLowerCase());
    }
    return { apps: groupSessions(sessions) };
  });

  ipcMain.handle(IPC.setAppVolume, async (_e, sessionIds: string[], level: number) => {
    const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === "string") : [];
    if (ids.length === 0 || typeof level !== "number" || !Number.isFinite(level)) return;
    await audioctl.setAppVolume(ids, Math.min(100, Math.max(0, Math.round(level))));
  });

  ipcMain.handle(IPC.setAppMute, async (_e, sessionIds: string[], mute: boolean) => {
    const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === "string") : [];
    if (ids.length === 0) return;
    await audioctl.setAppMute(ids, mute === true);
  });

  ipcMain.handle(IPC.getAppIcon, async (_e, exePath: string): Promise<string | null> => {
    if (typeof exePath !== "string" || !iconableExes.has(exePath.toLowerCase())) return null;
    return deps.icons.dataUrl(exePath);
  });

  ipcMain.handle(IPC.setAlias, async (_e, id: string, alias: string | null) => {
    const config = deps.config.get();
    const aliases = { ...config.aliases };
    const trimmed = alias?.trim() ?? "";
    if (trimmed === "") delete aliases[id];
    else aliases[id] = trimmed;
    await deps.config.save({ ...config, aliases });
  });

  ipcMain.handle(IPC.renameDevice, async (_e, id: string, name: string, suffix?: unknown) => {
    if (typeof id !== "string" || typeof name !== "string" || name.trim() === "") return;
    const cleanSuffix =
      typeof suffix === "string" && suffix.trim() !== "" ? suffix.trim() : undefined;
    try {
      await audioctl.rename(id, name.trim(), cleanSuffix);
      console.log(`[ipc] renamed ${id} to "${name.trim()}"${cleanSuffix === undefined ? "" : ` (${cleanSuffix})`}`);
    } catch (err) {
      console.error(`[ipc] rename ${id} failed:`, err);
      throw err;
    }
    // A rename replaces any local alias, and the intent is remembered so the
    // daemon re-applies it when a driver re-enumeration resets the endpoint.
    const config = deps.config.get();
    const aliases = { ...config.aliases };
    delete aliases[id];
    const customizations = { ...config.customizations };
    customizations[id] = {
      ...fingerprintFor(id, config, poller),
      ...customizations[id],
      name: name.trim(),
      ...(cleanSuffix === undefined ? {} : { suffix: cleanSuffix }),
    };
    await deps.config.save({ ...config, aliases, customizations });
    // Windows recomposes the display name asynchronously (~350 ms measured);
    // wait it out so the refresh below already carries the new name.
    await new Promise((resolve) => setTimeout(resolve, 700));
    await poller.refreshNow();
    // The quick-settings flyout (ShellHost) only re-reads device names when
    // its process restarts; bounce it so the rename shows up there too. It
    // respawns on demand and holds no user state.
    restartShellHost();
  });

  ipcMain.handle(IPC.setDeviceType, async (_e, id: string, typeKey: string) => {
    if (typeof id !== "string" || typeof typeKey !== "string") return;
    const type = deviceTypeByKey(typeKey);
    if (type === undefined) return;
    try {
      await audioctl.setType(id, type.formFactor, type.iconPath);
      console.log(`[ipc] set type of ${id} to ${type.key}`);
    } catch (err) {
      console.error(`[ipc] set-type ${id} failed:`, err);
      throw err;
    }
    const config = deps.config.get();
    await deps.config.save({
      ...config,
      customizations: {
        ...config.customizations,
        [id]: {
          ...fingerprintFor(id, config, poller),
          ...config.customizations[id],
          typeKey: type.key,
        },
      },
    });
    await poller.refreshNow();
    // The flyout caches glyphs the same way it caches names.
    restartShellHost();
  });

  ipcMain.handle(IPC.windowMinimize, (e) => {
    BrowserWindow.fromWebContents(e.sender)?.minimize();
  });

  ipcMain.handle(IPC.windowToggleMaximize, (e): boolean => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win === null) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });

  ipcMain.handle(IPC.windowClose, (e) => {
    BrowserWindow.fromWebContents(e.sender)?.close();
  });

  ipcMain.handle(IPC.windowIsMaximized, (e): boolean =>
    BrowserWindow.fromWebContents(e.sender)?.isMaximized() ?? false,
  );

  ipcMain.handle(IPC.getEffectsStatus, async (): Promise<EffectsStatusView> => {
    // Detection is re-run rather than cached: the answer changes the moment
    // the user finishes the setup, and the tab asks again when it opens.
    const install = await deps.effects.refresh();
    return {
      installed: install !== null,
      configPath: install?.configPath ?? null,
      error: deps.effects.status().error,
    };
  });

  ipcMain.handle(
    IPC.getEqProfile,
    async (_e, deviceId: string): Promise<EqProfileView> =>
      deps.config.get().eq[deviceId] ?? flatProfile(),
  );

  ipcMain.handle(IPC.setEqProfile, async (_e, deviceId: string, profile: EqProfileView) => {
    if (typeof deviceId !== "string" || deviceId === "") return;
    const config = deps.config.get();
    const next = { ...config, eq: { ...config.eq, [deviceId]: profile } };
    await deps.config.save(next);
    // Written straight through: Equalizer APO watches the file and applies
    // changes with no restart, so this is the whole of "make it audible".
    await deps.effects.apply(next);
  });

  ipcMain.handle(IPC.installEffects, async () => runEqualizerApoSetup());

  ipcMain.handle(IPC.removeEffects, async () => {
    // Switched off rather than deleted: the tuning is kept so turning effects
    // back on restores it. Without this the daemon simply re-applies every
    // profile on its next start and the removal silently undoes itself, which
    // makes the button's promise to leave the PC as it was untrue.
    const config = deps.config.get();
    const eq = Object.fromEntries(
      Object.entries(config.eq).map(([id, profile]) => [id, { ...profile, enabled: false }]),
    );
    await deps.config.save({ ...config, eq });
    await deps.effects.removeAll();
  });

  ipcMain.handle(IPC.setGuideSeen, async (_e, seen: boolean) => {
    // Under the flag the dismissal is deliberately dropped, so a reload brings
    // the guide straight back and the real config is never written.
    if (guideAlways) return;
    await deps.config.save({ ...deps.config.get(), guideSeen: seen });
  });

  ipcMain.handle(IPC.setPaused, async (_e, paused: boolean) => {
    // Persistence lives in the one setPaused in main, so this page and the
    // tray menu cannot end up writing different things.
    await deps.setPaused(paused);
  });

  ipcMain.handle(IPC.setAutostart, async (_e, enabled: boolean) => {
    await deps.config.save({ ...deps.config.get(), autostart: enabled });
    await deps.applyAutostart(enabled);
  });

  ipcMain.handle(IPC.setPollInterval, async (_e, ms: number) => {
    // Reject non-finite input: NaN would survive min/max clamping, persist to
    // config, and turn the poller's setTimeout into a busy loop.
    if (typeof ms !== "number" || !Number.isFinite(ms)) return;
    const clamped = Math.min(60_000, Math.max(500, Math.round(ms)));
    await deps.config.save({ ...deps.config.get(), pollIntervalMs: clamped });
  });
}

/**
 * On the FIRST customization of a device, remember the name the driver gave
 * it: recreated endpoints come back under a new id wearing exactly this name,
 * which is how identity migration finds them. Existing entries keep theirs.
 */
function fingerprintFor(
  id: string,
  config: AudioDeckConfig,
  poller: Poller,
): { fingerprint?: string } {
  if (config.customizations[id] !== undefined) return {};
  const name = poller.snapshot()?.endpoints.find((e) => e.id === id)?.name;
  return name === undefined ? {} : { fingerprint: name };
}

/** Direct gather for the rare window-open before the poller's first tick. */
async function freshSnapshot(audioctl: AudioControl): Promise<PollSnapshot> {
  const { endpoints } = foldVoiceOutputs(dedupeEndpoints(await audioctl.list()).endpoints);
  return { endpoints, availability: evaluateAvailability(endpoints, null) };
}
