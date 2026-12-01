import type { Trip } from "@/lib/fleetopsx/types";
import { ACTIVE_DISPATCH_BUCKETS, isInBucket } from "./status-buckets";
import { displayDispatchId } from "./request-id";
import { tripDelay } from "./trip-duration";

export type TrackingDelayStatus = "On Schedule" | "Slight delay" | "Significant Delay";

/**
 * Tracking Operations board = the shared ACTIVE_DISPATCH_BUCKETS definition
 * (scheduled + everything moving). A DECLINED request (`Stopped`) is never on
 * this board, even when a truck had already been assigned to it before the
 * decline — it is not cargo in motion.
 *
 * Tracking sees a dispatch only AFTER the Transport Manager's final approval
 * (status Scheduled). Fleet Ops' "Awaiting Approval" submissions go to the TM
 * alone — showing them here made Tracking receive assignments meant only for
 * the TM (Fortune, 16 Sept).
 */
export function isActiveDispatchTrip(trip: Trip) {
  return isInBucket(trip, ACTIVE_DISPATCH_BUCKETS);
}

/** Latest dispatch first — the board leads with the most recent movement. */
export function sortLatestFirst(a: Trip, b: Trip): number {
  const stamp = (t: Trip) =>
    new Date(t.dispatchedAt || t.assignedAt || t.createdAt || 0).getTime();
  return stamp(b) - stamp(a);
}

export function getTrackingDelayStatus(trip: Trip): TrackingDelayStatus {
  // The Transport Manager's duration is a promise with a date on it: once he has
  // set the days, the CLOCK decides the status (see trip-duration.ts).
  const derived = tripDelay(trip);
  if (derived) return derived.status;
  // No duration set yet — fall back to whatever the trip itself says, so a
  // dispatch somebody marked Delayed by hand still reads as delayed.
  if (trip.status === "Delayed" && (trip.priority === "Critical" || trip.priority === "High")) {
    return "Significant Delay";
  }
  if (trip.status === "Delayed") {
    return "Slight delay";
  }
  return "On Schedule";
}

export const TRACKING_DELAY_COLOR: Record<TrackingDelayStatus, string> = {
  "On Schedule": "#0ACF83",
  "Slight delay": "#F99E1F",
  "Significant Delay": "#FF7262",
};

/** Canonical dispatch display id — defined once in request-id.ts. */
export const dispatchDisplayId = displayDispatchId;

/**
 * Dispatch-trip stages Tracking Ops updates, in physical order. Every stage can
 * carry any number of locations ("sub-dots"): Loading → In Transit →
 * At Destination → Offloaded.
 *
 * NO RETURN LEG (Fortune/Daniel, 21 Oct 2026): the Tracking department used to
 * log a "Return" stage — and the moment they did, the backend flipped the
 * dispatch to Returning, which the gate log reads as the truck already back.
 * Security then lost the track (the row left their "Still out" list while the
 * truck was still on the road) and the movement auto-flipped to Return without
 * Security touching anything. The return belongs to the GATE + check-up flow:
 * Tracking now STOPS at Offloaded, and only Security's gate closes the circle.
 */
export type TrackingLeg = "Loading" | "In Transit" | "At Destination" | "Offloaded";

export const TRACKING_LEGS: TrackingLeg[] = [
  "Loading",
  "In Transit",
  "At Destination",
  "Offloaded",
];

/** Legacy rows stored "Outgoing"; everything maps onto the stage names above.
 * A checkpoint older stores wrote leg "Return"/"Returning" is READ as
 * "Offloaded" so stale history never resurrects the removed stage. */
export function normalizeLeg(leg?: string | null): TrackingLeg {
  const raw = (leg || "").trim().toLowerCase();
  if (raw === "loading" || raw === "loaded") return "Loading";
  if (raw === "at destination" || raw === "destination") return "At Destination";
  if (raw === "offloaded" || raw === "offloading") return "Offloaded";
  if (raw === "return" || raw === "returning") return "Offloaded"; // legacy rows
  return "In Transit";
}

export type LocationCheckpoint = {
  id: string;
  tripId: string;
  location: string;
  leg: TrackingLeg;
  at: string;
  /** The person who logged it — Tracking desk or the partner's loader. */
  loggedBy?: string | null;
};

/** Case/space/punctuation-insensitive key so "Babangida.1" matches "babangida 1". */
export function normalizeSiteKey(value: string | null | undefined): string {
  return (value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

/**
 * The loading sites the REQUEST was raised with, in request order.
 *
 * A partner picks one site for a single-loading request and several for a
 * multiple-loading one; `loadingSite` is the canonical list, `pickup` the
 * legacy single-site fallback. Tracking has to see every one of them, so this is
 * the single place that answers "what is this truck actually collecting?".
 */
/**
 * The partner company behind a dispatch — the key every "show me one partner"
 * filter uses. Never the consignee person: that is the partner's OWN customer.
 */
export function partnerOf(trip: Pick<Trip, "customer" | "customerConsignee">): string {
  return trip.customer && trip.customer !== "Customer Portal"
    ? trip.customer
    : trip.customerConsignee || "";
}

export function tripLoadingSites(trip: Pick<Trip, "loadingSite" | "pickup">): string[] {
  const raw =
    trip.loadingSite && trip.loadingSite.length > 0 ? trip.loadingSite : trip.pickup ? [trip.pickup] : [];
  const sites: string[] = [];
  for (const entry of raw) {
    for (const part of String(entry)
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (!sites.some((s) => s.toLowerCase() === part.toLowerCase())) sites.push(part);
    }
  }
  return sites;
}

/**
 * Do these two names refer to the same place?
 *
 * Exact equality is not enough in the field. A partner raises "18 Creek Road" and
 * "Apapa"; the crew logs the pair as ONE checkpoint, "18 CREEK RD,APAPA"; another
 * writes "H/H" for Happy Home. Under strict comparison a site that HAS been loaded
 * still shows as outstanding — on the partner's timeline, in the loader's
 * checklist and in the board's Loading column alike.
 *
 * So a name that contains the other counts as the same place, but only on a
 * meaningful run of characters: "Ijesha.1" must not be swallowed by a stray "1".
 */
export function sitesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeSiteKey(a);
  const y = normalizeSiteKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const MIN_OVERLAP = 4;
  if (x.length < MIN_OVERLAP || y.length < MIN_OVERLAP) return false;
  return x.includes(y) || y.includes(x);
}

/**
 * One sub-dot under a stage. `logged` is false for a requested loading site the
 * Tracking team has not reached yet — the dot still shows, so the checklist is
 * visible instead of a site silently going missing.
 */
export type StageDot = {
  key: string;
  label: string;
  /** When it was logged (undefined while still outstanding). */
  at?: string;
  /** Who confirmed it, so the history names the person, not just the hour. */
  by?: string | null;
  logged: boolean;
};

/**
 * Sub-dots for a stage, newest-last-log first.
 *
 * Loading is special: the requested sites lead the list in request order —
 * each one already logged with its time, or outstanding — followed by any extra
 * free-text locations. Other stages are simply their logged checkpoints.
 */
export function stageDots(
  stage: TrackingLeg,
  sites: string[],
  checkpoints: LocationCheckpoint[],
): StageDot[] {
  const forStage = checkpoints
    .filter((cp) => normalizeLeg(cp.leg) === stage)
    .slice()
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  if (stage !== "Loading" || sites.length === 0) {
    return forStage.map((cp) => ({ key: cp.id, label: cp.location, at: cp.at, by: cp.loggedBy, logged: true }));
  }

  const claimed = new Set<string>();
  const siteDots: StageDot[] = sites.map((site, i) => {
    const key = normalizeSiteKey(site);
    // Abbreviated / jointly-logged names still count as this site being loaded.
    const hit = forStage.find((cp) => sitesMatch(cp.location, site));
    if (hit) claimed.add(hit.id);
    return {
      key: `${key || "site"}-${i}`,
      label: site,
      at: hit?.at,
      by: hit?.loggedBy,
      logged: Boolean(hit),
    };
  });

  const extras = forStage
    .filter((cp) => !claimed.has(cp.id))
    .map((cp) => ({ key: cp.id, label: cp.location, at: cp.at, by: cp.loggedBy, logged: true }));

  return [...siteDots, ...extras];
}

/** "2 of 3 sites loaded" — how far through a multiple-loading request we are. */
export function loadingSiteProgress(sites: string[], checkpoints: LocationCheckpoint[]) {
  if (sites.length === 0) return null;
  const logged = stageDots("Loading", sites, checkpoints).filter((d, i) => i < sites.length && d.logged).length;
  return { logged, total: sites.length };
}

import { fetchApi } from "./apiClient";

const CHECKPOINT_KEY = "fleetopsx_tracking_checkpoints";

export async function listCheckpoints(tripId: string): Promise<LocationCheckpoint[]> {
  const rows = await fetchApi<LocationCheckpoint[]>(`/tracking/${tripId}`).catch(() => []);
  return (Array.isArray(rows) ? rows : []).map((row) => ({ ...row, leg: normalizeLeg(row.leg) }));
}

export async function addCheckpoint(input: {
  tripId: string;
  location: string;
  leg: LocationCheckpoint["leg"];
}): Promise<LocationCheckpoint> {
  return fetchApi('/tracking', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}
