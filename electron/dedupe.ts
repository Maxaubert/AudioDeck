// Collapse the leftover endpoints Windows keeps for a device it re-enumerated.
// When a driver recreates an endpoint (HDMI displays after a reboot, virtual
// audio services, a driver update) it gets a NEW id, and Windows remembers the
// old id forever in the notpresent state. Both wear the same name, so the same
// physical device appears twice in every list. Same flow + same adapter + same
// composed name means same device; the one in the best state is the real one.

import type { Endpoint, EndpointState } from "./audioctl.js";

/** Best state first: this is the order the surviving endpoint is picked in. */
const STATE_RANK: Record<EndpointState, number> = {
  active: 0,
  unplugged: 1,
  disabled: 2,
  notpresent: 3,
};

/**
 * States that may be dropped as a leftover. Only notpresent is one: Windows
 * keeps it for an id a driver replaced. An active endpoint is selectable
 * right now, a disabled one owns the Enable button, and an unplugged one is a
 * real device with its cable out (two identical monitors on one adapter are
 * two devices, and folding the unplugged one into its sibling would move its
 * rank, alias and EQ onto the wrong monitor).
 */
const DROPPABLE: ReadonlySet<EndpointState> = new Set<EndpointState>(["notpresent"]);

/** A leftover endpoint id and the live id that replaced it. */
export interface Supersession {
  ghostId: string;
  liveId: string;
}

export interface DedupeResult {
  /** Enumeration order, minus the leftovers. */
  endpoints: Endpoint[];
  supersessions: Supersession[];
}

export function dedupeEndpoints(endpoints: Endpoint[]): DedupeResult {
  const groups = new Map<string, Endpoint[]>();
  for (const endpoint of endpoints) {
    const key = identityKey(endpoint);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [endpoint]);
    else group.push(endpoint);
  }

  const dropped = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const survivor = bestOf(group);
    for (const endpoint of group) {
      if (endpoint.id === survivor.id || !DROPPABLE.has(endpoint.state)) continue;
      dropped.set(endpoint.id, survivor.id);
    }
  }

  if (dropped.size === 0) return { endpoints, supersessions: [] };
  return {
    endpoints: endpoints.filter((e) => !dropped.has(e.id)),
    supersessions: [...dropped].map(([ghostId, liveId]) => ({ ghostId, liveId })),
  };
}

/**
 * The association names the adapter, not the individual jack or HDMI pin, so
 * several live endpoints share one; the composed name is what separates them.
 * An unreadable association groups by id, which never matches anything else:
 * without it there is no evidence two endpoints are the same device.
 *
 * NUL joins the parts because no endpoint name or association can contain one,
 * so no two different devices can compose the same key.
 */
function identityKey(endpoint: Endpoint): string {
  const association = endpoint.association ?? `\0id:${endpoint.id}`;
  return [endpoint.flow, association, endpoint.name].join("\0");
}

/** Best state wins; ties break on id so the choice never flips between polls. */
function bestOf(group: Endpoint[]): Endpoint {
  return [...group].sort((a, b) => {
    const byState = STATE_RANK[a.state] - STATE_RANK[b.state];
    return byState !== 0 ? byState : a.id.localeCompare(b.id);
  })[0] as Endpoint;
}
