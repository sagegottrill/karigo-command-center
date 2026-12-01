/**
 * The Executive Telemetry Wall's figures.
 *
 * The wall is the SAME operation the Transport Manager's board reports — it is
 * not a second source of truth. Every count here comes from the shared rules
 * (trip buckets, the period window, the six direct-cost commitments, the pump
 * ledgers, the licence check), so the MD reading the wall at 09:00 and the TM
 * reading his dashboard at 09:01 are looking at one set of numbers in two
 * layouts. Anything the wall cannot know is reported as unknown, never zero.
 */
import { isCustomerRequest } from "./daily-stats";
import {
  DIRECT_COST_CATEGORIES,
  lubricantCostOf,
  type CostSheet,
} from "./direct-costs";
import { classifyStoreLine } from "./indirect-categories";
import { licenseExpiry } from "./license";
import { inPeriod, periodRange, sameLagosDay, sameLagosMonth, type PeriodRange } from "./period";
import {
  countBuckets,
  isInBucket,
  isReturnedRequest,
  statusesInBucket,
  tripBucket,
} from "./status-buckets";
import type { LubricantDisbursalRow } from "./lubricant";
import type {
  Driver,
  Expense,
  FuelRequest,
  InventoryMovement,
  Trip,
  TruckHead,
  TruckTail,
  WorkOrder,
} from "./types";

export type WallInput = {
  trips: Trip[];
  heads: TruckHead[];
  tails: TruckTail[];
  drivers: Driver[];
  pours: FuelRequest[];
  disbursals: LubricantDisbursalRow[];
  workOrders: WorkOrder[];
  movements: InventoryMovement[];
  /**
   * OTHER EXPENSES LIVE IN THE ACCOUNTS LEDGER, NOT THE SHELF (18 Nov 2026).
   *
   * `classifyStoreLine` only ever answers with one of the five store categories,
   * so the store loop's `other` bucket was unreachable and the wall's "Other"
   * row was structurally ₦0 — while Accounts' Indirect board carried insurance,
   * police claims and medical against its own total. The two boards reported
   * different indirect figures for the same month. The expense ledger is read
   * here with Accounts' rule and counted in indirect, so Total Cost is the whole
   * operation's cost and not just the store and workshop.
   */
  expenses?: Expense[];
};

/** The six commitments on a sheet, as the board counts them. */
export function roadOf(trip: Trip): number {
  const sheet = (trip.directCosts ?? {}) as CostSheet;
  return DIRECT_COST_CATEGORIES.reduce((sum, c) => sum + Number(sheet[c.key] ?? 0), 0);
}

/** Money only exists once Accounts has released it. */
export function isDisbursedSheet(trip: Trip): boolean {
  const status = String((trip.directCosts as CostSheet | undefined)?.disbursement?.status ?? "");
  return /disburs/i.test(status) || /reconcil/i.test(status);
}

function sheetFuel(trip: Trip): { type: string; qty: number; cost: number } {
  const sheet = (trip.directCosts ?? {}) as CostSheet;
  const type = String(sheet.lubricantType ?? "");
  const requested = Number(sheet.lubricantQuantity ?? 0);
  const approved = (sheet as any).lubricantApprovedLitres as number | undefined;
  const qty = approved !== undefined ? Number(approved) : requested;
  const requestedSpend = Number(sheet.lubricantCost ?? 0);
  const cost = requested > 0 ? (qty / requested) * requestedSpend : lubricantCostOf(sheet);
  return { type, qty, cost };
}

export type WallStatusCount = { heads: number; tails: number };
export type WallPoint = { label: string; dispatched: number; requested: number; diesel: number };

export type WallStats = {
  fleet: {
    units: number;
    heads: number;
    tails: number;
    available: WallStatusCount;
    checkUp: WallStatusCount;
    maintenance: WallStatusCount;
    accident: WallStatusCount;
  };
  staff: {
    total: number;
    available: number;
    onTrip: number;
    onLeave: number;
    verifiedPct: number;
    licenceMissing: number;
  };
  activity: { requests: number; dispatched: number; completed: number; declined: number };
  diesel: { dayLitres: number; dayCost: number; monthLitres: number; monthCost: number };
  live: {
    inTransit: number;
    inTransitByStatus: { status: string; count: number }[];
    pending: number;
    seen: number;
    scheduled: number;
  };
  requests: {
    total: number;
    pending: number;
    seen: number;
    scheduled: number;
    inTransit: number;
    completed: number;
    declined: number;
    returned: number;
  };
  transitCosts: { road: number; dieselLitres: number; dieselCost: number; gasKg: number; gasCost: number };
  cost: {
    direct: number;
    road: number;
    diesel: number;
    gas: number;
    /** The window's own pours, in litres/kg — what the pump actually released. */
    pouredDieselLitres: number;
    pouredGasKg: number;
    indirect: number;
    labour: number;
    spares: number;
    tyres: number;
    lubricant: number;
    battery: number;
    rim: number;
    other: number;
    total: number;
    /** Month-to-date, for the header figure the MD reads first. */
    monthTotal: number;
  };
  pipeline: { received: number; inTransit: number; completed: number; scheduled: number };
  /** The trajectory strip: one point per bucket across the window. */
  points: WallPoint[];
};

const timeOf = (value: string | Date | null | undefined): number => {
  if (!value) return Number.NaN;
  const t = (value instanceof Date ? value : new Date(String(value))).getTime();
  return Number.isFinite(t) ? t : Number.NaN;
};

/**
 * One pump figure, both windows.
 *
 * The wall always shows diesel for TODAY beside diesel for the MONTH — the two
 * numbers the meeting asked to be readable whatever window the rest of the
 * screen is switched to — so they are computed here from the pump's own ledgers
 * rather than from the picker's range.
 */
/**
 * DIESEL POURED TODAY AND THIS MONTH — shared by the dashboard band and the
 * wall, so the two cannot disagree.
 *
 * Both doors to the tank count (the department's dispatch pour and the desk's
 * own draw), only Diesel is taken (gas is KG), and the windows are the yard's
 * Lagos day and month — the same rule the module's Dispensed Today tile uses.
 */
export function dieselWindows(
  pours: FuelRequest[],
  disbursals: LubricantDisbursalRow[],
  now: Date,
): WallStats["diesel"] {
  let dayLitres = 0,
    dayCost = 0,
    monthLitres = 0,
    monthCost = 0;
  const take = (at: string | Date | null | undefined, fuelType: string, qty: number, amount: number) => {
    if (fuelType !== "Diesel") return;
    if (!sameLagosMonth(at, now)) return;
    monthLitres += qty;
    monthCost += amount;
    if (sameLagosDay(at, now)) {
      dayLitres += qty;
      dayCost += amount;
    }
  };
  for (const pour of pours) {
    take(pour.dispensedAt ?? pour.createdAt, String(pour.fuelType ?? ""), Number(pour.quantity ?? 0), Number(pour.amount ?? 0));
  }
  for (const d of disbursals) {
    take(d.createdAt, String(d.fuelType ?? ""), Number(d.quantity ?? 0), Number(d.amount ?? 0));
  }
  return { dayLitres, dayCost, monthLitres, monthCost };
}

/**
 * WHAT THE WINDOW POURED (17 Nov 2026, aligned to the Manager's board).
 *
 * The diesel and gas on a direct-cost board are the desk's own ledger — what
 * the pump actually put in a truck in the window — never the litres a sheet
 * asked for, which can sit priced for weeks before anything is poured. The
 * Manager's board has read it that way since the meeting; the wall priced gas
 * off the sheets instead, so for November it carried ₦13,184,100 where the
 * Manager showed ₦11,379,600. Both sides now take diesel and gas from here, so
 * the two boards cannot drift apart again.
 */
function pouredInRange(
  pours: FuelRequest[],
  disbursals: LubricantDisbursalRow[],
  range: PeriodRange,
): { dieselLitres: number; dieselCost: number; gasKg: number; gasCost: number } {
  let dieselLitres = 0;
  let dieselCost = 0;
  let gasKg = 0;
  let gasCost = 0;
  const take = (
    at: string | Date | null | undefined,
    fuelType: string,
    qty: number,
    amount: number,
  ) => {
    if (!inPeriod(at, range)) return;
    if (fuelType === "Diesel") {
      dieselLitres += qty;
      dieselCost += amount;
    } else if (fuelType === "Gas") {
      gasKg += qty;
      gasCost += amount;
    }
  };
  for (const pour of pours) {
    take(
      pour.dispensedAt ?? pour.createdAt,
      String(pour.fuelType ?? ""),
      Number(pour.quantity ?? 0),
      Number(pour.amount ?? 0),
    );
  }
  for (const d of disbursals) {
    take(d.createdAt, String(d.fuelType ?? ""), Number(d.quantity ?? 0), Number(d.amount ?? 0));
  }
  return { dieselLitres, dieselCost, gasKg, gasCost };
}

/** Buckets for the trajectory strip — hours of one day, thirds of a month. */
function trajectory(
  trips: Trip[],
  pours: FuelRequest[],
  disbursals: LubricantDisbursalRow[],
  range: PeriodRange,
): WallPoint[] {
  const singleDay = range.singleDay;
  const buckets: { label: string; from: number; to: number }[] = [];
  if (singleDay) {
    for (let hour = 6; hour <= 16; hour += 1) {
      const from = new Date(range.from);
      from.setHours(hour, 0, 0, 0);
      const to = new Date(from);
      to.setHours(hour, 59, 59, 999);
      buckets.push({ label: `${String(hour).padStart(2, "0")}:00`, from: from.getTime(), to: to.getTime() });
    }
  } else {
    const span = Math.max(1, Math.round((range.to.getTime() - range.from.getTime()) / 86_400_000) + 1);
    const size = Math.ceil(span / 11);
    for (let i = 0; i < 11; i += 1) {
      const from = new Date(range.from);
      from.setDate(from.getDate() + i * size);
      const to = new Date(from);
      to.setDate(to.getDate() + size - 1);
      to.setHours(23, 59, 59, 999);
      if (from.getTime() > range.to.getTime()) break;
      buckets.push({
        label: `${from.getDate()}/${from.getMonth() + 1}`,
        from: from.getTime(),
        to: Math.min(to.getTime(), range.to.getTime()),
      });
    }
  }

  return buckets.map((b) => {
    const within = (t: number) => Number.isFinite(t) && t >= b.from && t <= b.to;
    const dispatched = trips.filter((t) => within(timeOf(t.dispatchedAt))).length;
    const requested = trips.filter((t) => isCustomerRequest(t) && within(timeOf(t.createdAt))).length;
    let diesel = 0;
    for (const p of pours) {
      if (String(p.fuelType) !== "Diesel") continue;
      if (within(timeOf(p.dispensedAt ?? p.createdAt))) diesel += Number(p.quantity ?? 0);
    }
    for (const d of disbursals) {
      if (String(d.fuelType) !== "Diesel") continue;
      if (within(timeOf(d.createdAt))) diesel += Number(d.quantity ?? 0);
    }
    return { label: b.label, dispatched, requested, diesel };
  });
}

export function buildWallStats(input: WallInput, range: PeriodRange, now: Date): WallStats {
  const { trips, heads, tails, drivers, pours, disbursals, workOrders, movements, expenses } = input;

  /*
   * THE PARTNER BOARD COUNTS EVERY REQUEST, TILL DATE (owner word, 20 Nov 2026).
   *
   * The board was reading two populations as one: its big figure counted the
   * requests RAISED IN THE WINDOW, its state rows counted the desk as it stood,
   * and both were also filtered by `isCustomerRequest` — which drops any trip
   * without a customer name. The Partner Requests page has no such filter and
   * no window, so it read 24 Seen while this card read 10, and the TM was right
   * to call the board dishonest: the same word meant two different things.
   *
   * One population now — every trip on the partner board, whatever its age, the
   * same list the partner page lists. `counts` therefore holds the desk's whole
   * life: 784 completed, 25 seen, etc., never "6 today".
   */
  const requestsAll = trips;
  const requestsInWindow = requestsAll.filter((t) => inPeriod(t.createdAt, range));
  const counts = countBuckets(requestsAll);

  const liveOnRoad = trips.filter((t) => tripBucket(t) === "inTransit");
  const inTransitByStatus = statusesInBucket("inTransit")
    .map((status) => ({ status, count: liveOnRoad.filter((t) => t.status === status).length }))
    .filter((s) => s.count > 0)
    .sort((a, b) => b.count - a.count);

  const livePending = requestsAll.filter((t) => tripBucket(t) === "pending" && !isReturnedRequest(t));
  const liveSeen = requestsAll.filter((t) => {
    const b = tripBucket(t);
    return b === "approved" || b === "awaiting";
  });
  const liveScheduled = requestsAll.filter((t) => tripBucket(t) === "scheduled");

  // TILL DATE, like the card below it: what the operation has done since day
  // one, not what it happened to do after midnight.
  const activity = {
    requests: requestsAll.length,
    dispatched: trips.filter((t) => Boolean(t.dispatchedAt)).length,
    completed: counts.completed,
    declined: counts.declined,
  };

  const diesel = dieselWindows(pours, disbursals, now);

  // ---- money ---------------------------------------------------------------
  /** The same money rules, run over any window (the wall needs this window and
   * the month for the header). */
  const costFor = (window: PeriodRange) => {
    let road = 0;
    for (const trip of trips) {
      const bucket = tripBucket(trip);
      if (bucket === "pending" || bucket === "declined") continue;
      if (String(trip.status) === "Cancelled") continue;
      if (!inPeriod(trip.createdAt, window)) continue;
      if (isDisbursedSheet(trip)) road += roadOf(trip);
    }
    let labour = 0;
    for (const o of workOrders) {
      if (String(o.status) === "Cancelled") continue;
      const moment = (o as any).completedAt || (o as any).reportedAt;
      if (inPeriod(moment, window)) labour += Number((o as any).cost ?? 0);
    }
    let spares = 0,
      tyres = 0,
      lubricant = 0,
      battery = 0,
      rim = 0,
      other = 0;
    for (const m of movements) {
      const kind = String((m as any).kind ?? "");
      const isReturn = kind === "Return";
      // MONEY LEAVES THE OFFICE WHEN THE PART IS BOUGHT, NOT ONLY WHEN IT IS
      // ISSUED (owner word, 20 Nov 2026). This board counted issues alone, so
      // the one tyre purchase on the ledger (₦5.8M) was invisible and the card
      // said tyres cost nothing while Accounts' own indirect ledger showed it.
      // Purchases count here exactly as they count there — one rule, two boards.
      const isPurchase = kind === "Purchase";
      if (kind !== "Issue" && !isReturn && !isPurchase) continue;
      if (!inPeriod((m as any).actedAt, window)) continue;
      const value = (isReturn ? -1 : 1) * Math.abs(Number((m as any).value ?? 0));
      switch (// The bucket stored on the movement decides; the name is only the
        // fallback for rows written before the store started recording it.
        classifyStoreLine(`${(m as any).costCategory ?? ""} ${(m as any).itemName ?? ""} ${(m as any).sku ?? ""}`)) {
        case "Tyres":
          tyres += value;
          break;
        case "Lubricant":
          lubricant += value;
          break;
        case "Battery":
          battery += value;
          break;
        case "Rim":
          rim += value;
          break;
        case "Spare Parts":
          spares += value;
          break;
        default:
          other += value;
          break;
      }
    }
    /*
     * Accounts' own rule for "Other" (tm-accounts.tsx): type Other, not
     * rejected, not an engineering request, a real amount — so the wall and the
     * indirect ledger cannot count the same money differently.
     */
    for (const expense of expenses ?? []) {
      const row = expense as any;
      if (String(row.type ?? "") !== "Other") continue;
      if (String(row.status ?? "") === "Rejected") continue;
      if (/engineering/i.test(String(row.requester ?? ""))) continue;
      const amount = Number(row.amount ?? 0);
      if (!(amount > 0)) continue;
      if (!inPeriod(row.date ?? row.createdAt, window)) continue;
      other += amount;
    }
    const indirect = labour + spares + tyres + lubricant + battery + rim + other;
    return { road, labour, spares, tyres, lubricant, battery, rim, other, indirect };
  };

  const monthWindow = periodRange("month", now);
  const monthMoney = costFor(monthWindow);
  const money = costFor(range);
  // The pump is the current figure: what the desk actually poured in the window
  // (the same ledger the Manager's board reads for its diesel and gas lines).
  const poured = pouredInRange(pours, disbursals, range);
  const dieselCost = poured.dieselCost;
  const road = money.road;
  const gasCost = poured.gasCost;
  const labour = money.labour;
  const spares = money.spares;
  const tyres = money.tyres;
  const lubricant = money.lubricant;
  const battery = money.battery;
  const rim = money.rim;
  const other = money.other;
  const indirect = money.indirect;
  const direct = road + dieselCost + gasCost;
  const monthPoured = pouredInRange(pours, disbursals, monthWindow);
  const monthTotal = monthMoney.road + monthPoured.dieselCost + monthPoured.gasCost + monthMoney.indirect;

  // ---- money committed on the trucks out right now -------------------------
  let transitRoad = 0;
  let transitDieselLitres = 0;
  let transitDieselCost = 0;
  let transitGasKg = 0;
  let transitGasCost = 0;
  for (const trip of liveOnRoad) {
    if (isDisbursedSheet(trip)) transitRoad += roadOf(trip);
    const fuel = sheetFuel(trip);
    if (fuel.type === "Diesel") {
      transitDieselLitres += fuel.qty;
      transitDieselCost += fuel.cost;
    } else if (fuel.type === "Gas") {
      transitGasKg += fuel.qty;
      transitGasCost += fuel.cost;
    }
  }

  // ---- fleet & staff -------------------------------------------------------
  const byStatus = <T extends { status?: string | null }>(rows: T[], status: string) =>
    rows.filter((r) => String(r.status ?? "").trim().toLowerCase() === status.toLowerCase()).length;

  const fleet = {
    units: heads.length + tails.length,
    heads: heads.length,
    tails: tails.length,
    available: { heads: byStatus(heads, "Available"), tails: byStatus(tails, "Available") },
    checkUp: { heads: byStatus(heads, "Check Up"), tails: byStatus(tails, "Check Up") },
    maintenance: { heads: byStatus(heads, "Maintenance"), tails: byStatus(tails, "Maintenance") },
    accident: { heads: byStatus(heads, "Accident"), tails: byStatus(tails, "Accident") },
  };

  const verified = drivers.filter((d) => licenseExpiry(d.licenseExpiry).tone === "valid").length;
  const staff = {
    total: drivers.length,
    // The roster's own word for "ready" is Available; older rows still say
    // Active, so both count rather than reporting a confident zero.
    available: byStatus(drivers, "Available") + byStatus(drivers, "Active"),
    onTrip: byStatus(drivers, "On Trip"),
    onLeave: byStatus(drivers, "On Leave") + byStatus(drivers, "Off Duty"),
    verifiedPct: drivers.length ? Math.round((verified / drivers.length) * 100) : 0,
    licenceMissing: drivers.filter((d) => licenseExpiry(d.licenseExpiry).tone === "missing").length,
  };

  const scheduledNow = liveScheduled.length;
  const activeTrips = trips.filter((t) => isInBucket(t, ["scheduled", "inTransit"])).length;

  return {
    fleet,
    staff,
    activity,
    diesel,
    live: {
      inTransit: liveOnRoad.length,
      inTransitByStatus,
      pending: livePending.length,
      seen: liveSeen.length,
      scheduled: scheduledNow,
    },
    requests: {
      total: requestsAll.length,
      /**
       * THE SAME SIX NUMBERS THE TM'S BOARD SHOWS (17 Nov 2026).
       *
       * The wall used to break its "raised today" total into window states
       * (26 seen, 2 scheduled, 5 in transit), while the Manager's own six cards
       * report the desk as it STANDS — 35 seen, 0 scheduled, 89 on the road —
       * because a request raised on Monday and still waiting is a live fact
       * today. Two boards labelled "Live Operations Dashboard" then disagreed
       * on screen, and the MD was right to ask which one was lying. The wall now
       * reads the live figures for the four states the desk holds, and keeps the
       * window's own word for the two that record an event (completed, declined)
       * — exactly the split the Manager's cards use.
       */
      pending: livePending.length,
      seen: liveSeen.length,
      scheduled: liveScheduled.length,
      inTransit: liveOnRoad.length,
      completed: counts.completed,
      declined: counts.declined,
      returned: requestsAll.filter(isReturnedRequest).length,
    },
    transitCosts: {
      road: transitRoad,
      dieselLitres: transitDieselLitres,
      dieselCost: transitDieselCost,
      gasKg: transitGasKg,
      gasCost: transitGasCost,
    },
    cost: {
      direct,
      road,
      diesel: dieselCost,
      gas: gasCost,
      pouredDieselLitres: poured.dieselLitres,
      pouredGasKg: poured.gasKg,
      indirect,
      labour,
      spares,
      tyres,
      lubricant,
      battery,
      rim,
      other,
      total: direct + indirect,
      monthTotal,
    },
    pipeline: {
      received: activity.requests,
      inTransit: counts.inTransit,
      completed: counts.completed,
      scheduled: counts.scheduled,
    },
    points: trajectory(trips, pours, disbursals, range),
  };
}

export const activeDispatchCount = (trips: Trip[]) =>
  trips.filter((t) => isInBucket(t, ["scheduled", "inTransit"])).length;
