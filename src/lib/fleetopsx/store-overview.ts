/**
 * THE STORE ON THE CENTRAL BOARD (owner word, 22 Nov 2026).
 *
 * The Live Operations board carries every other desk — requests, cost, fleet,
 * roster — but the store was only ever a row inside Indirect Cost, so the TM had
 * to leave the board to answer "what is on the shelf and what is it worth". This
 * is the one read that card needs: valuation at WAC, this month's disbursed
 * value against last month's, the low/stockout counts, the requests still
 * waiting on someone, and where the money sits by category.
 *
 * It is computed from the SAME ledger reads the boards already make (the shelf,
 * the movement ledger, the requisition queue) so the card can never disagree
 * with the Store & Inventory page.
 */
import type { InventoryItem, InventoryMovement, InventoryRequisition } from "./types";

export type StoreCategorySlice = { name: string; value: number; share: number };

export type StoreOverview = {
  /** Shelf lines that carry stock. */
  lines: number;
  units: number;
  /**
   * Whether the reads carried ANY money at all.
   *
   * A session the API is cost-blind to gets the shelf and the movements with
   * every price stripped, so every sum below is arithmetically correct and
   * reads ₦0. The card must not print that zero: it says the figure is
   * unavailable instead (owner word, 23 Nov 2026).
   */
  moneyAvailable: boolean;
  /** stock × WAC, the value the shelf is carried at. */
  valuation: number;
  /** Disbursed value this calendar month, and the month before it. */
  monthValue: number;
  lastMonthValue: number;
  /** Percentage change against last month; null when last month was empty. */
  deltaPct: number | null;
  monthUnits: number;
  low: number;
  out: number;
  /** Requests with the TM or waiting for the store floor to release them. */
  pending: number;
  categories: StoreCategorySlice[];
};

const wacOf = (item: InventoryItem) =>
  Number(item.currentWac ?? 0) || Number(item.unitCost ?? 0);

const valueOf = (m: InventoryMovement) => {
  const stored = Number(m.value ?? 0);
  if (stored) return Math.abs(stored);
  return Math.abs(Number(m.quantity) || 0) * Math.abs(Number(m.unitCost ?? 0) || 0);
};

const TYRE_RX = /tyre|tire|\brims?\b|\bwheels?\b/i;
const LUBE_RX = /lubricant|grease|coolant|hydraulic|engine oil|gear oil|transmission oil|brake oil|\boil\b/i;
const BATTERY_RX = /batter/i;

/** The shelf's own category, or the pile it falls in when the line carries none. */
const categoryOf = (item: InventoryItem) => {
  const named = item.category.trim();
  if (named) return named;
  const haystack = `${item.name} ${item.sku}`;
  if (BATTERY_RX.test(haystack)) return "Batteries";
  if (TYRE_RX.test(haystack)) return "Tyres & Rims";
  if (LUBE_RX.test(haystack)) return "Lubricants";
  return "Spare Parts";
};

const startOfMonth = (d: Date, offset = 0) => new Date(d.getFullYear(), d.getMonth() + offset, 1);

/**
 * Did the ledger bring prices with it?
 *
 * The API's cost-blind view blanks `currentWac`/`unitCost` on the shelf and
 * `value`/`unitCost` on the movements. If not one row in either read carries a
 * positive amount, the zeros are missing data, not a valueless store — an
 * empty store (no rows at all) is genuinely worth nothing and stays readable.
 */
function ledgerHasMoney(items: InventoryItem[], movements: InventoryMovement[]) {
  if (items.length === 0 && movements.length === 0) return true;
  return (
    items.some((i) => Number(i.currentWac) > 0 || Number(i.unitCost) > 0) ||
    movements.some((m) => Number(m.value) > 0 || Number(m.unitCost) > 0)
  );
}

export function buildStoreOverview(
  items: InventoryItem[],
  movements: InventoryMovement[],
  requisitions: InventoryRequisition[],
  now: Date,
): StoreOverview {
  const lines = items.filter((i) => i.stock > 0).length;
  const units = items.reduce((sum, i) => sum + Math.max(0, i.stock), 0);
  const moneyAvailable = ledgerHasMoney(items, movements);
  const valuation = items.reduce((sum, i) => sum + Math.max(0, i.stock) * wacOf(i), 0);

  const thisStart = startOfMonth(now);
  const nextStart = startOfMonth(now, 1);
  const lastStart = startOfMonth(now, -1);
  let monthValue = 0;
  let lastMonthValue = 0;
  let monthUnits = 0;
  for (const m of movements) {
    if (m.kind !== "Issue") continue;
    const t = new Date(m.actedAt).getTime();
    if (Number.isNaN(t)) continue;
    if (t >= thisStart.getTime() && t < nextStart.getTime()) {
      monthValue += valueOf(m);
      monthUnits += Math.abs(Number(m.quantity) || 0);
    } else if (t >= lastStart.getTime() && t < thisStart.getTime()) {
      lastMonthValue += valueOf(m);
    }
  }

  const low = items.filter((i) => i.stock > 0 && i.stock <= i.reorderLevel).length;
  const out = items.filter((i) => i.stock <= 0).length;

  // Awaiting Procurement has left this desk for the buying team — it is not a
  // request waiting on the TM or the store counter (22 Nov 2026).
  const pending = requisitions.filter(
    (r) =>
      r.status === "Pending" ||
      r.status === "Awaiting Admin Approval" ||
      r.status === "Awaiting Pickup",
  ).length;

  const byCategory = new Map<string, number>();
  for (const item of items) {
    if (item.stock <= 0) continue;
    const key = categoryOf(item);
    byCategory.set(key, (byCategory.get(key) ?? 0) + item.stock * wacOf(item));
  }
  const categories = [...byCategory.entries()]
    .map(([name, value]) => ({
      name,
      value,
      share: valuation > 0 ? Math.round((value / valuation) * 100) : 0,
    }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 3);

  return {
    lines,
    units,
    moneyAvailable,
    valuation,
    monthValue,
    lastMonthValue,
    deltaPct:
      lastMonthValue > 0 ? ((monthValue - lastMonthValue) / lastMonthValue) * 100 : null,
    monthUnits,
    low,
    out,
    pending,
    categories,
  };
}
