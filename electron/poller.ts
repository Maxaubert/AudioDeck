// The 2 s daemon loop: gather state, evaluate rules, act via audioctl.
// External manual default changes surface as a default that deviates from the
// winner with no availability event; the rules engine turns that into an
// override hold, and this loop persists it.

import { HeadsetPowerMemory, evaluateAvailability } from "./availability.js";
import { decide, diffEvents, pruneMissing, rebindRanks, seedPriorityList } from "./rules.js";
import { endpointFingerprint, knownHeadsetPresent, shouldQueryHeadsets } from "./headset-gate.js";
import { deviceUsbKey, matchesEndpoint } from "./headsetcontrol.js";
import { dedupeEndpoints } from "./dedupe.js";
import { foldVoiceOutputs, migrateCompanions } from "./companions.js";
import {
  clearContention,
  emptyContention,
  noteAssertion,
  releaseIfGone,
} from "./contention.js";
import { migrateIdentities, migrateSupersessions } from "./identity.js";
import { reapplyCustomizations } from "./reapply.js";
import type { Supersession } from "./dedupe.js";
import type { AudioControl, Endpoint, EndpointFlow } from "./audioctl.js";
import type { AudioDeckConfig } from "./config.js";
import type { ConfigAccess } from "./config-store.js";
import type { DeviceAvailability } from "./availability.js";
import type { HeadsetQuerier, HeadsetSnapshot } from "./headsetcontrol.js";
import type { GateState } from "./headset-gate.js";
import type { ContentionState } from "./contention.js";

/** A flow AudioDeck has stopped asserting, and what is holding it. */
export interface ContentionView {
  flow: EndpointFlow;
  deviceId: string;
}

export interface PollerDeps {
  audioctl: AudioControl;
  headsetControl: HeadsetQuerier;
  /** The one owner of the live config; see config-store.ts. */
  config: ConfigAccess;
}

interface FlowKeys {
  flow: EndpointFlow;
  priorityKey: "outputPriority" | "micPriority";
  overrideKey: "output" | "mic";
}

const FLOWS: FlowKeys[] = [
  { flow: "render", priorityKey: "outputPriority", overrideKey: "output" },
  { flow: "capture", priorityKey: "micPriority", overrideKey: "mic" },
];

/** The daemon's latest view of the machine, for the UI via IPC. */
export interface PollSnapshot {
  endpoints: Endpoint[];
  availability: DeviceAvailability[];
}

/** Ticks in a row a contender must be missing before it counts as gone. */
const CONTENDER_GONE_TICKS = 5;

export class Poller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private paused = false;
  /** Tail of the tick chain; every tick() call appends exactly one gather. */
  private chain: Promise<void> = Promise.resolve();
  /** Last poll's availability snapshot; null before the first completed tick. */
  private previous: DeviceAvailability[] | null = null;
  /**
   * Default endpoint observed on the previous acted-on tick, per flow. Lets the
   * rules engine tell an external default change (moved between ticks, engage
   * the override hold) from our own failed set-default (did not move, retry).
   */
  private lastDefaults = new Map<EndpointFlow, string | null>();
  /** Last successful gather, kept for the UI even while paused. */
  private last: PollSnapshot | null = null;
  /** Consecutive ticks each ranked id has been missing from Windows entirely. */
  private missingTicks = new Map<string, number>();
  /** Fight detection per flow. */
  private contention = new Map<EndpointFlow, ContentionState>();
  /** Consecutive ticks the contender has been missing, per flow. */
  private contenderAbsent = new Map<EndpointFlow, number>();
  /** Whether HeadsetControl is worth asking, and when it was last asked. */
  private headsetGate: GateState | null = null;
  /** Last HeadsetControl answer, reused on ticks that skip the query. */
  private headsets: HeadsetSnapshot | null = null;
  /** USB ids ("vid:pid") of every headset HeadsetControl has matched to an endpoint. */
  private knownHeadsets = new Set<string>();
  /** Last power answer per headset endpoint, to ride out a missed query. */
  private headsetPower = new HeadsetPowerMemory();
  /** Set while HeadsetControl queries fail, so the log gets one line per outage. */
  private headsetQueryFailing = false;
  /** Game endpoint id to the folded voice output of the same headset. */
  private voiceOutputs = new Map<string, string>();

  constructor(private readonly deps: PollerDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tickAndReschedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Pause automation (tray toggle) without stopping the process. */
  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /** Flows AudioDeck has stopped asserting because something keeps winning. */
  contested(): ContentionView[] {
    const out: ContentionView[] = [];
    for (const [flow, state] of this.contention) {
      if (state.contestedBy !== null) out.push({ flow, deviceId: state.contestedBy });
    }
    return out;
  }

  /**
   * Try again, on every flow. The user changing the ranking or picking a device
   * by hand is a new instruction, and deserves a fresh attempt even against a
   * program that won the last one.
   */
  clearContention(): void {
    for (const state of this.contention.values()) clearContention(state);
  }

  /** Latest gathered state, or null before the first completed tick. */
  snapshot(): PollSnapshot | null {
    return this.last;
  }

  /**
   * Run one tick immediately (after a UI mutation). Ticks are serialized, so
   * this always performs a fresh gather even when one is mid-flight, and
   * resolves only after that gather completes; callers can rely on the
   * snapshot reflecting their mutation.
   */
  async refreshNow(): Promise<boolean> {
    try {
      await this.tick();
      return true;
    } catch (err) {
      console.error("[poller] refresh failed:", err);
      return false;
    }
  }

  private async tickAndReschedule(): Promise<void> {
    try {
      await this.tick();
    } catch (err) {
      // Never crash the daemon: log and keep the last known state.
      console.error("[poller] tick failed:", err);
    }
    if (!this.running) return;
    this.timer = setTimeout(() => void this.tickAndReschedule(), this.deps.config.get().pollIntervalMs);
  }

  /** Serialized: a call during a running tick queues one more full gather. */
  private tick(): Promise<void> {
    const run = this.chain.then(() => this.evaluateOnce());
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** One poll: gather, record, then (unless paused) decide and act per flow. */
  private async evaluateOnce(): Promise<void> {
    const listed = await this.listEndpoints();
    if (listed === null) return;

    const endpoints = await this.dedupeAndMerge(listed);
    const headsets = await this.refreshHeadsets(endpoints);

    const availability = evaluateAvailability(endpoints, headsets, this.headsetPower);
    this.last = { endpoints, availability };

    // Recreated endpoints (new id, driver-default name) inherit the dead
    // id's rank and customizations before seeding treats them as strangers.
    const migrated = migrateIdentities(this.deps.config.get(), endpoints);
    if (migrated !== null) await this.deps.config.save(migrated);

    const config = await this.seedLists(endpoints);

    // Keep the user's Windows-side customizations alive: drivers reset names,
    // suffixes, and types on re-enumeration (HDMI handshakes, VR services).
    await reapplyCustomizations(this.deps.audioctl, config.customizations, endpoints);

    // While paused, keep the snapshot fresh so unpausing does not replay
    // stale availability transitions, but take no action.
    if (this.paused) {
      this.previous = availability;
      return;
    }

    await this.actOnFlows(config, endpoints, availability);
    this.previous = availability;
  }

  /** Ask audioctl for the endpoints; null means keep the last known state. */
  private async listEndpoints(): Promise<Endpoint[] | null> {
    let listed: Endpoint[];
    try {
      listed = await this.deps.audioctl.list();
    } catch (err) {
      console.error("[poller] audioctl list failed, keeping last known state:", err);
      return null;
    }

    // Windows mid-update or mid-restart can answer with nothing at all. That is
    // not "every device was unplugged"; keep what we know and ask again.
    if (listed.length === 0) {
      console.error("[poller] audioctl listed no endpoints, keeping last known state");
      return null;
    }
    return listed;
  }

  /**
   * One row per physical device: Windows keeps the old id of anything it
   * re-enumerated, so the same device is listed live and as a leftover.
   * Settings the leftover carried move to the live id before anything else
   * reads the config, so the device stays ranked exactly where it was.
   */
  private async dedupeAndMerge(listed: Endpoint[]): Promise<Endpoint[]> {
    const { endpoints, supersessions } = dedupeEndpoints(listed);
    if (supersessions.length > 0) {
      const merged = migrateSupersessions(this.deps.config.get(), supersessions);
      if (merged !== null) await this.deps.config.save(merged);
    }
    const folded = foldVoiceOutputs(endpoints);
    this.voiceOutputs = new Map(folded.companions.map((c) => [c.mainId, c.voiceId]));
    const unranked = migrateCompanions(this.deps.config.get(), folded.companions);
    if (unranked !== null) await this.deps.config.save(unranked);
    return folded.endpoints;
  }

  /**
   * Asking HeadsetControl costs ~0.7 s of USB HID transaction, and answers
   * nothing at all for hardware it does not support. Skip it in that case,
   * reusing the last snapshot so availability still reads the same.
   */
  private async refreshHeadsets(endpoints: Endpoint[]): Promise<HeadsetSnapshot | null> {
    const endpointKey = endpointFingerprint(endpoints);
    let headsets: HeadsetSnapshot | null = this.headsets;
    if (!shouldQueryHeadsets(this.headsetGate, endpointKey, Date.now())) return headsets;

    try {
      headsets = await this.deps.headsetControl.query();
      if (this.headsetQueryFailing) console.log("[poller] headset detection is working again");
      this.headsetQueryFailing = false;
    } catch (err) {
      if (!this.headsetQueryFailing) {
        console.error("[poller] headset detection failed, dock and power state unknown:", err);
      }
      this.headsetQueryFailing = true;
      // HeadsetControl unavailable: fall back to endpoint-state detection.
      headsets = null;
    }
    let answered = false;
    for (const d of headsets?.devices ?? []) {
      if (!endpoints.some((e) => matchesEndpoint(d, e))) continue;
      answered = true;
      this.knownHeadsets.add(deviceUsbKey(d));
    }
    // A probe that missed while the known dongle is still plugged in is a
    // glitch (replug, HID not ready yet), not a reason to stop asking.
    const relevant = answered || knownHeadsetPresent(endpoints, this.knownHeadsets);
    if (this.headsetGate !== null && this.headsetGate.relevant !== relevant) {
      console.log(`[poller] headset polling ${relevant ? "on" : "idle"}`);
    }
    this.headsetGate = { relevant, probedAt: Date.now(), endpointKey };
    this.headsets = headsets;
    return headsets;
  }

  /** Decide and act for each flow, then persist any override change once. */
  private async actOnFlows(
    config: AudioDeckConfig,
    endpoints: Endpoint[],
    availability: DeviceAvailability[],
  ): Promise<void> {
    const isFirstTick = this.previous === null;
    let override = { ...config.override };
    let overrideChanged = false;

    for (const keys of FLOWS) {
      const { overrideKey } = keys;
      const before = override[overrideKey];
      override = await this.actOnFlow(keys, config, endpoints, availability, override, isFirstTick);
      if (override[overrideKey] !== before) overrideChanged = true;
    }

    if (overrideChanged) {
      await this.deps.config.update((c) => ({ ...c, override }));
    }
  }

  /** One flow: log availability events, decide, track the hold, set the default. */
  private async actOnFlow(
    { flow, priorityKey, overrideKey }: FlowKeys,
    config: AudioDeckConfig,
    endpoints: Endpoint[],
    availability: DeviceAvailability[],
    overrideIn: AudioDeckConfig["override"],
    isFirstTick: boolean,
  ): Promise<AudioDeckConfig["override"]> {
    let override = overrideIn;
    const flowAvailability = availability.filter((a) => a.endpoint.flow === flow);
    const flowPrevious = this.previous?.filter((a) => a.endpoint.flow === flow) ?? [];
    const events = isFirstTick ? [] : diffEvents(flowPrevious, flowAvailability);
    for (const event of events) {
      console.log(
        `[poller] ${flow} availability: ${event.endpointId} is now ` +
          (event.becameAvailable ? "available" : "unavailable"),
      );
    }

    const currentDefaultId = endpoints.find((e) => e.flow === flow && e.isDefault)?.id ?? null;
    const defaultMoved =
      !this.lastDefaults.has(flow) || this.lastDefaults.get(flow) !== currentDefaultId;
    this.lastDefaults.set(flow, currentDefaultId);

    let contention = this.contention.get(flow);
    if (contention === undefined) {
      contention = emptyContention();
      this.contention.set(flow, contention);
    }
    // Nothing else clears this: once we stop asserting there is no more
    // fight to see, so the contender leaving is the only signal that comes
    // on its own.
    // Windows keeps a removed endpoint listed as notpresent, so only active
    // ones count as still there. A program like Virtual Desktop drops and
    // recreates its endpoint on every cycle, so one missing tick means
    // nothing: it counts as gone only after CONTENDER_GONE_TICKS in a row.
    const activeIds = new Set(endpoints.filter((e) => e.state === "active").map((e) => e.id));
    const contender = contention.contestedBy;
    if (contender !== null && !activeIds.has(contender)) {
      const absent = (this.contenderAbsent.get(flow) ?? 0) + 1;
      this.contenderAbsent.set(flow, absent);
      if (absent < CONTENDER_GONE_TICKS) activeIds.add(contender);
    } else {
      this.contenderAbsent.set(flow, 0);
    }
    releaseIfGone(contention, activeIds);

    const decision = decide(
      config[priorityKey],
      flowAvailability,
      events,
      currentDefaultId,
      override[overrideKey],
      defaultMoved,
      contention.contestedBy !== null,
    );

    if (decision.engageOverride && !override[overrideKey]) {
      console.log(`[poller] ${flow}: external default change detected, holding override`);
      override = { ...override, [overrideKey]: true };
    }
    if (decision.releaseOverride && override[overrideKey]) {
      console.log(`[poller] ${flow}: availability event released the override hold`);
      override = { ...override, [overrideKey]: false };
    }

    if (decision.setDefaultTo !== null) {
      await this.assertDefault(flow, decision.setDefaultTo, currentDefaultId, contention);
    }
    return override;
  }

  /** Make a device the default; its voice output, if any, takes the calls. */
  async setDefault(id: string): Promise<void> {
    await this.deps.audioctl.setDefault(id);
    const voice = this.voiceOutputs.get(id);
    if (voice !== undefined) await this.deps.audioctl.setDefault(voice, "communications");
  }

  /** Set the default and note the assertion for fight detection. */
  private async assertDefault(
    flow: EndpointFlow,
    target: string,
    currentDefaultId: string | null,
    contention: ContentionState,
  ): Promise<void> {
    console.log(`[poller] ${flow}: setting default to ${target}`);
    try {
      await this.setDefault(target);
      // Having to do this repeatedly is what a fight looks like from here:
      // in a settled system the default is set when something changes, and
      // things do not change several times a minute on their own.
      const wasContested = contention.contestedBy;
      noteAssertion(contention, target, currentDefaultId, Date.now());
      if (contention.contestedBy !== null && wasContested === null) {
        console.log(
          `[poller] ${flow}: ${contention.contestedBy} keeps taking the default back, ` +
            "standing down",
        );
      }
    } catch (err) {
      console.error(`[poller] ${flow}: set-default failed:`, err);
    }
  }

  /** Ticks an id must be gone from Windows entirely before its rank is pruned. */
  private static readonly PRUNE_TICKS = 90;

  /** First-run seeding, new-device append, orphan pruning; persisted on change. */
  private async seedLists(endpoints: Endpoint[]): Promise<AudioDeckConfig> {
    let config = this.deps.config.get();

    // Devices Windows re-identified take back their old rank (and settings)
    // before seeding can mistake them for strangers.
    const pairs: Supersession[] = [];
    for (const { flow, priorityKey, overrideKey } of FLOWS) {
      const { moved } = rebindRanks(
        config[priorityKey],
        endpoints,
        flow,
        config.rankNames,
        config.excluded[overrideKey],
      );
      for (const [ghostId, liveId] of Object.entries(moved)) pairs.push({ ghostId, liveId });
    }
    if (pairs.length > 0) {
      const rebound = migrateSupersessions(config, pairs);
      if (rebound !== null) {
        config = rebound;
        await this.deps.config.save(config);
      }
    }

    const presentIds = new Set(endpoints.map((e) => e.id));
    const outputPriority = pruneMissing(
      seedPriorityList(config.outputPriority, endpoints, "render", config.excluded.output),
      presentIds,
      this.missingTicks,
      Poller.PRUNE_TICKS,
    );
    const micPriority = pruneMissing(
      seedPriorityList(config.micPriority, endpoints, "capture", config.excluded.mic),
      presentIds,
      this.missingTicks,
      Poller.PRUNE_TICKS,
    );
    const rankNames = rememberNames(config.rankNames, [...outputPriority, ...micPriority], endpoints);
    if (
      sameList(outputPriority, config.outputPriority) &&
      sameList(micPriority, config.micPriority) &&
      rankNames === config.rankNames
    ) {
      return config;
    }
    // Applied to the newest config, not the copy read above: a writer that ran
    // during an await here must not be overwritten with older values.
    return this.deps.config.update((c) => ({ ...c, outputPriority, micPriority, rankNames }));
  }
}

/** Record the name of every ranked endpoint on show; same object back when nothing changed. */
function rememberNames(
  known: Record<string, string>,
  ranked: string[],
  endpoints: Endpoint[],
): Record<string, string> {
  const live = new Map(endpoints.map((e) => [e.id, e.name]));
  const rankedSet = new Set(ranked);
  let next = known;
  for (const id of rankedSet) {
    const name = live.get(id);
    if (name !== undefined && known[id] !== name) next = { ...next, [id]: name };
  }
  for (const id of Object.keys(next)) {
    if (!rankedSet.has(id)) {
      if (next === known) next = { ...known };
      delete next[id];
    }
  }
  return next;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
