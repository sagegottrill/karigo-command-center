/**
 * The Lubricant module's shared vocabulary.
 *
 * One department dispenses diesel and gas against a dispatch, so everything the
 * three lubricant screens show is described here once: what a tank looks like,
 * what a restock row is, what a disbursal carries, and how a trip's vehicle is
 * rendered. The COST is never carried in from a screen — it is computed on the
 * server from the Transport Manager's price per litre and snapshotted onto the
 * disbursal, so a price change never re-prices history.
 */
import {
  displayDriverAssigned,
  displayHeadCap,
  displayTailOption,
  looksLikeUuid,
} from "./display-ids";
import { displayDispatchId } from "./request-id";
import { mapDriver, mapTail, mapTruckHead } from "./live-api";

export type LubricantFuel = "Diesel" | "Gas";

/** Litres for diesel, KG for gas — the caption every quantity is shown with. */
export function lubricantUnit(fuelType: string): string {
  return fuelType === "Gas" ? "KG" : "LITRES";
}

export function formatQuantity(value: number | null | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString("en-NG");
}

/** `Diesel (60)` — the Lubricant column on the history table. */
export function lubricantWithQuantity(
  fuelType: string,
  quantity: number | null | undefined,
): string {
  return `${fuelType} (${formatQuantity(quantity)})`;
}

export function formatMoney(value: number | null | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "₦0";
  return `₦${n.toLocaleString("en-NG")}`;
}

export interface LubricantStock {
  id: string;
  fuelType: LubricantFuel;
  quantity: number;
  minLevel: number;
  unit: string;
  low: boolean;
  /**
   * The tank's BLENDED price per litre (weighted average cost, 18 Nov 2026) —
   * every priced delivery averaged against what the tank still held. Dispensing
   * snapshots it onto the draw, so a later tanker never re-prices a past pour.
   */
  wac?: number;
  /** Volume × blended price: what the fuel sitting in the tank is worth. */
  valuation?: number;
  updatedAt: string;
}

export interface LubricantRestock {
  id: string;
  reference: string;
  fuelType: LubricantFuel;
  quantity: number;
  loggedBy: string;
  /** What the delivery cost per litre, when the buyer recorded it. */
  unitCost?: number | null;
  /** The tank's volume and blend BEFORE this delivery, and the blend it left. */
  previousQuantity?: number | null;
  previousWac?: number | null;
  newWac?: number | null;
  createdAt: string;
}

/**
 * The Transport Manager's release of litres to one dispatch.
 *
 * Stored on the trip's own directCosts beside the request it answers, so an
 * authorization can never drift from the litre figure it caps.
 */
export interface LubricantApproval {
  litres: number;
  by: string;
  at: string;
}

/**
 * The approval gatekeeper (PRD §2/§3): a ticket is attendable once the
 * Transport Manager has given his FINAL approval in the request lifecycle —
 * Scheduled or on the road. Fleet Ops' figures ride on the request; the
 * second approval IS the release, so no separate authorization stands
 * between the two. A trip still pending (Requested / Approved / Awaiting
 * Approval) has not cleared the driver to fuel.
 */
const RELEASED_STATUSES = [
  // Scheduled = his second approval given; anything moving or finished was
  // cleared by it earlier. Requested / Approved / Awaiting Approval have not.
  "Scheduled",
  "Loaded",
  "En Route",
  "Offloading",
  "Returning",
  "Delayed",
  "Completed",
  // THE TWO FIELD ENDINGS (18 Nov 2026). A run the Transport Manager closes
  // off the gate lands on one of these words instead of "Completed" — the load
  // went back to the partner, or the yard took the truck back. Both are
  // finished runs in `status-buckets.ts`, yet neither was on this list, so the
  // money they cost vanished from every screen that gates on the release:
  // three ₦82,500 of ALREADY-PAID vouchers disappeared from the manager's
  // voucher register while the Accounts ledger still held them. A run that
  // physically ended was cleared by the same approval as a "Completed" one.
  "Returned to Customer",
  "Returned to Fleet Ops",
];

/** The status test alone — for callers holding only the trip's status word. */
export function statusIsReleased(status: string | null | undefined): boolean {
  return RELEASED_STATUSES.includes(String(status ?? "").trim());
}

export function approvalGate(row: LubricantRequestRow | null | undefined): "released" | "waiting" {
  return statusIsReleased(row?.status) ? "released" : "waiting";
}

export interface LubricantOverview {
  stocks: LubricantStock[];
  prices: Record<string, number>;
  counts: { restock: number; disbursal: number; requests: number };
  daily: { litres: Record<string, number>; amount: number; trucks: number };
  totals: { litres: Record<string, number>; amount: number };
}

/** Raw trip row the API returns alongside the resolved vehicle records. */
export interface LubricantTripRow {
  id: string;
  reference?: string;
  status?: string;
  /** The client the litres are pumped for — the ledger's contract filter. */
  customer?: string | null;
  /** The end customer the partner named on the request (consignee). */
  customerConsignee?: string | null;
  driverName?: string;
  truckReg?: string;
  tailType?: string;
  tailNumber?: string;
  dropoff?: string;
  pickup?: string;
  cargo?: string;
  loadingSite?: string | null;
  createdAt?: string;
  approvedAt?: string | null;
  assignedAt?: string | null;
  dispatchedAt?: string | null;
  driver?: any;
  head?: any;
  tail?: any;
}

export interface LubricantRequestRow extends LubricantTripRow {
  /** The full trip row, when the API carries it alongside the request. */
  trip?: LubricantTripRow | null;
  request: { fuelType: LubricantFuel; quantity: number };
  unitPrice: number;
  estimatedAmount: number;
  /** Present once the Transport Manager has released litres for it. */
  approval?: LubricantApproval | null;
}

export interface LubricantDisbursalRow extends LubricantTripRow {
  tripId: string;
  reference: string;
  fuelType: LubricantFuel;
  quantity: number;
  unit: string;
  unitPrice: number;
  amount: number;
  dispensedBy: string;
  destination?: string | null;
  /** The receiving driver's signature captured at dispense (data URL), when taken. */
  signature?: string | null;
  createdAt: string;
  trip?: LubricantTripRow | null;
  /** The authority in force when it was pumped, if there was one. */
  approval?: LubricantApproval | null;
  /**
   * The pour's own state, carried on the `status` the base row declares (the
   * trip's status is on `trip`): Approved when the desk writes it — the pour is
   * priced from the TM's rate and capped by his release, so there is nothing
   * left to endorse — and Declined only if he later flags a wrong entry.
   */
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  reviewNote?: string | null;
}

export interface LubricantFeedItem {
  id: string;
  kind: string;
  severity: string;
  title: string;
  body: string;
  at: string;
  tripId?: string;
  persisted?: boolean;
}

/**
 * One trip's vehicle, ready to render.
 *
 * Trips rarely store the driver/truck ids — the dispatch board carries the plate,
 * the tail number and the driver's name — so the API resolves either form and
 * this turns whatever came back into the five lines the detail block shows.
 */
export interface LubricantVehicle {
  capNumber: string;
  plate: string;
  bodyType: string;
  tailNumber: string;
  driverName: string;
  driverCode: string;
  driverPhone: string;
}

const dash = "—";

export function resolveVehicle(row: LubricantTripRow | null | undefined): LubricantVehicle {
  if (!row) {
    return {
      capNumber: dash,
      plate: dash,
      bodyType: dash,
      tailNumber: dash,
      driverName: dash,
      driverCode: "",
      driverPhone: dash,
    };
  }
  const head = row.head ? mapTruckHead(row.head) : null;
  const tail = row.tail ? mapTail(row.tail) : null;
  const driver = row.driver
    ? mapDriver(row.driver)
    : row.driverName
      ? ({ name: row.driverName, phone: "" } as any)
      : null;

  // "GGE98YK / B035" — how the board stores the assigned vehicle.
  const [headPart, tailPart] = String(row.truckReg ?? "")
    .split("/")
    .map((p) => p.trim());

  const capNumber = displayHeadCap(head) || headPart || dash;
  const plate = head?.registration?.trim() || headPart || dash;
  const tailLabel = tail ? displayTailOption(tail) : tailPart || "";
  const bodyType = tail?.type?.trim() || row.tailType?.trim() || tailLabel || dash;
  const tailNumber = tail?.number?.trim() || row.tailNumber?.trim() || tailPart || dash;

  return {
    capNumber,
    plate,
    bodyType,
    tailNumber,
    driverName: driver?.name?.trim() || row.driverName?.trim() || dash,
    driverCode: driver
      ? displayDriverAssigned(driver, row.driverName ?? null)
          .replace(driver.name, "")
          .replace(/[()]/g, "")
          .trim()
      : "",
    driverPhone: driver?.phone?.trim() || dash,
  };
}

/** "Marcus Sterling (SL-00829)" — the Driver Assigned line. */
export function driverLabel(vehicle: LubricantVehicle): string {
  return vehicle.driverName === dash
    ? dash
    : `${vehicle.driverName}${vehicle.driverCode ? ` (${vehicle.driverCode})` : ""}`;
}

/** What the department is being asked to hand over, e.g. "Diesel · 60 LITRES". */
export function requestLabel(
  request: { fuelType: string; quantity: number } | null | undefined,
): string {
  if (!request) return dash;
  return `${request.fuelType} · ${formatQuantity(request.quantity)} ${lubricantUnit(request.fuelType)}`;
}

/**
 * The dispatch ticket a lubricant row files under — DIS-xxxxx, everywhere.
 *
 * A REQUEST row's `reference` is the trip's own ticket when the API carries
 * one; when it doesn't (production trips store null there, which is why the
 * column printed a dash on every row) the id derives it, the same way every
 * other board names the job. A DISPENSE row's `reference` instead names the
 * pour itself, so history reads the dispatch off the trip it was poured for —
 * never off the dispense record.
 */
export function lubricantDispatchId(
  row: LubricantRequestRow | LubricantDisbursalRow | null | undefined,
): string {
  if (!row) return dash;
  const isPour = "tripId" in row;
  if (isPour) {
    const tripId = (row as LubricantDisbursalRow).tripId || row.trip?.id || row.id;
    return tripId ? displayDispatchId(tripId) : row.reference?.trim() || dash;
  }
  const reference = row.reference?.trim() ?? "";
  return reference && !looksLikeUuid(reference) ? reference : displayDispatchId(row.id);
}

/**
 * Job location — where the load is being collected. Falls back to the loading
 * site the partner named, then to the pickup point.
 */
export function jobLocation(row: LubricantTripRow | null | undefined): string {
  return row?.pickup?.trim() || row?.loadingSite?.trim() || dash;
}

/** Date range presets the reporting screens offer. */
export type LubricantRange =
  "All time" | "Today" | "This week" | "2 weeks" | "This month" | "2 months";

export const LUBRICANT_RANGES: LubricantRange[] = [
  "All time",
  "Today",
  "This week",
  "2 weeks",
  "This month",
  "2 months",
];

/** Start of the window for a preset, or null for all time. */
export function rangeStart(range: LubricantRange, now = new Date()): Date | null {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  switch (range) {
    case "Today":
      return start;
    case "This week": {
      const d = new Date(start);
      // Week starts on Monday, which is how the yard reads a roster week.
      const day = (d.getDay() + 6) % 7;
      d.setDate(d.getDate() - day);
      return d;
    }
    case "2 weeks":
      return new Date(start.getTime() - 13 * 86400000);
    case "This month":
      return new Date(start.getFullYear(), start.getMonth(), 1);
    case "2 months":
      return new Date(start.getFullYear(), start.getMonth() - 1, 1);
    default:
      return null;
  }
}

export function withinRange(iso: string | null | undefined, range: LubricantRange): boolean {
  const start = rangeStart(range);
  if (!start) return true;
  if (!iso) return false;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return false;
  return at >= start;
}

/**
 * `2026-09-15 08:45` for exported files — the spreadsheet column the office
 * actually reconciles against, rather than a locale string Excel must re-parse.
 */
export function csvStamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The date the reporting table keys on: when the TM approved the dispatch. */
export function approvedDate(
  row: LubricantTripRow | null | undefined,
  fallback?: string | null,
): string | null {
  return row?.approvedAt ?? fallback ?? null;
}
