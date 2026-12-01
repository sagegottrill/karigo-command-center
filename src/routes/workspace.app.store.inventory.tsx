import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  ArrowDownRight,
  ArrowUpRight,
  CircleAlert,
  ClipboardList,
  Coins,
  Package,
  TrendingDown,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { assetLabel } from "@/lib/fleetopsx/engineering-helpers";
import {
  authService,
  fleetService,
  formatNairaFull,
  inventoryService,
  procurementService,
} from "@/lib/fleetopsx/services";
import type {
  InventoryItem,
  InventoryMovement,
  InventoryRequisition,
  ProcurementRequest,
  TruckHead,
  TruckTail,
} from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export const Route = createFileRoute("/workspace/app/store/inventory")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    // The store's own department plus the seats that hold its money: the TM,
    // Procurement and the Director read the valuations; the store attendant
    // opens the same page with every naira stripped (see canSeeMoney below).
    const allowed = [
      "Transport Manager",
      "Platform Admin",
      "Fleet Director",
      "Procurement",
      "Procurement Officer",
      "Procurement Manager",
      "Procurement Clerk",
      "Head of Procurement",
      "Purchasing Officer",
      "Buyer",
      "Parts & Store",
      "Parts and Store",
      "Inventory",
      "Head of Inventory",
      "Store Floor Attendant",
    ];
    if (!authService.getRoles().some((r: string) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  component: StoreInventoryDashboard,
});

/**
 * THE MONEY SEATS (TM ruling, Nov 2026): unit cost and every naira figure on
 * the store belongs to the Transport Manager, Platform Admin and Procurement.
 * The store attendant sees the same board with quantities only — the API strips
 * `unitCost` from a store session anyway, so a printed ₦0 would be a lie.
 */
const MONEY_ROLES = [
  "Transport Manager",
  "Platform Admin",
  "Fleet Director",
  "Procurement",
  "Procurement Officer",
  "Procurement Manager",
  "Procurement Clerk",
  "Head of Procurement",
  "Purchasing Officer",
  "Buyer",
];
const canSeeMoney = () => authService.getRoles().some((r: string) => MONEY_ROLES.includes(r));

/** The blended cost every board reads: the WAC, or the line's cost when WAC is absent. */
const wacOf = (item: InventoryItem) =>
  Number(item.currentWac ?? 0) || Number(item.unitCost ?? 0);

/** What a movement actually cost — the stored total, else qty × price at the time. */
const valueOf = (m: InventoryMovement) => {
  const stored = Number(m.value ?? 0);
  if (stored) return Math.abs(stored);
  return Math.abs(Number(m.quantity) || 0) * Math.abs(Number(m.unitCost ?? 0) || 0);
};

const startOfMonth = (d: Date, offset = 0) => new Date(d.getFullYear(), d.getMonth() + offset, 1);
const monthKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}`;
const monthShort = (d: Date) => d.toLocaleString("en-US", { month: "short" });
/**
 * NAIRA IS WHOLE (22 Nov 2026).
 *
 * Shelf values are `stock × WAC`, and the WAC carries kobo from the purchases —
 * so the first cut of this board printed ₦268,389,960.457 and ₦14,625,942.163.
 * Nothing in the business reads a fraction of a naira: every figure is rounded
 * once, at the point of display, so the cards, charts and tables cannot show
 * two different versions of the same total.
 */
const naira = (value: number) => formatNairaFull(Math.round(Number(value) || 0));
const dayLabel = (value: string) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
};

const nairaCompact = (value: number) =>
  value >= 1_000_000
    ? `₦${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`
    : value >= 1_000
      ? `₦${Math.round(value / 1_000)}k`
      : `₦${Math.round(value)}`;

const CHART_COLORS = [
  "#ED351D",
  "#F99E1F",
  "#2F6BD8",
  "#34C759",
  "#CB30E0",
  "#30B0C7",
  "#7C4DCB",
  "#8E95A1",
];

/** The five piles the cupboard is actually split into, when a line has no category. */
const FAMILY_LABEL: Record<string, string> = {
  parts: "Spare Parts",
  tyres: "Tyres",
  rim: "Rims",
  battery: "Batteries",
  lubricants: "Lubricants",
};

const TYRE_RX = /tyre|tire|\brims?\b|\bwheels?\b/i;
const LUBE_RX = /lubricant|grease|coolant|hydraulic|engine oil|gear oil|transmission oil|brake oil|\boil\b/i;
const BATTERY_RX = /batter/i;

function familyOfItem(item: InventoryItem): string {
  const haystack = `${item.category} ${item.name} ${item.sku}`;
  if (BATTERY_RX.test(haystack)) return "battery";
  if (TYRE_RX.test(haystack)) return "tyres";
  if (LUBE_RX.test(haystack)) return "lubricants";
  return "parts";
}

/** The shelf's own category, or the pile it falls in when the line carries none. */
const categoryOfItem = (item: InventoryItem) =>
  item.category.trim() || FAMILY_LABEL[familyOfItem(item)] || "Uncategorised";

type PoRow = ProcurementRequest & { itemId?: string | null; sku?: string | null };

/** The open buy for a line, if Procurement already has one on its sheet. */
function pendingPoFor(
  item: InventoryItem,
  pos: PoRow[],
): PoRow | undefined {
  const sku = item.sku.trim().toLowerCase();
  const name = item.name.trim().toLowerCase();
  return pos.find((po) => {
    if (po.status === "Procured") return false;
    if (String(po.itemId ?? "") && String(po.itemId) === item.id) return true;
    if (String(po.sku ?? "").trim().toLowerCase() === sku) return true;
    const part = String(po.partName ?? "").trim().toLowerCase();
    return Boolean(part) && (part === name || part === sku);
  });
}

function StoreInventoryDashboard() {
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [movements, setMovements] = useState<InventoryMovement[]>([]);
  const [requisitions, setRequisitions] = useState<InventoryRequisition[]>([]);
  const [pos, setPos] = useState<PoRow[]>([]);
  const [heads, setHeads] = useState<TruckHead[]>([]);
  const [tails, setTails] = useState<TruckTail[]>([]);
  const [loading, setLoading] = useState(true);
  /** The KPI that filtered the reorder watchlist: all, low or out. */
  const [watch, setWatch] = useState<"all" | "low" | "out">("all");
  /**
   * The watchlist is the whole store's shortfall — 1,500+ lines on the live
   * book. It is one page of rows until the TM asks for the rest; rendering the
   * lot built a 78,000px table.
   */
  const [showAllWatch, setShowAllWatch] = useState(false);
  const watchRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [itemRows, movementRows, reqRows, poRes, headRows, tailRows] = await Promise.all([
          inventoryService.list(),
          inventoryService.movements().catch(() => [] as InventoryMovement[]),
          inventoryService.requisitions().catch(() => [] as InventoryRequisition[]),
          procurementService.list().catch(() => [] as unknown[]),
          fleetService.listHeads().catch(() => [] as TruckHead[]),
          fleetService.listTails().catch(() => [] as TruckTail[]),
        ]);
        if (!alive) return;
        const poRows = (
          Array.isArray(poRes) ? poRes : ((poRes as { data?: unknown[] })?.data ?? [])
        ) as PoRow[];
        setItems(itemRows);
        setMovements(movementRows);
        setRequisitions(reqRows);
        // Fuel POs are the tank's restock buys — the store's sheet carries parts.
        setPos(poRows.filter((r) => r.kind !== "Fuel"));
        setHeads(headRows);
        setTails(tailRows);
      } catch {
        if (alive) toast.error("Could not reach the store ledger. Retry in a moment.");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const money = canSeeMoney();
  const now = useMemo(() => new Date(), []);

  /* --------------------------------------------------------------- the shelf */

  const shelf = useMemo(() => {
    const lines = items.length;
    const valuation = items.reduce((sum, i) => sum + i.stock * wacOf(i), 0);
    const units = items.reduce((sum, i) => sum + Math.max(0, i.stock), 0);
    const low = items.filter((i) => i.stock > 0 && i.stock <= i.reorderLevel).length;
    const out = items.filter((i) => i.stock <= 0).length;
    return { lines, valuation, units, low, out };
  }, [items]);

  /* ------------------------------------------------------------ consumption */

  const consumption = useMemo(() => {
    const issues = movements.filter((m) => m.kind === "Issue");
    const thisStart = startOfMonth(now);
    const lastStart = startOfMonth(now, -1);
    const inWindow = (m: InventoryMovement, from: Date, to: Date) => {
      const t = new Date(m.actedAt).getTime();
      return !Number.isNaN(t) && t >= from.getTime() && t < to.getTime();
    };
    const thisRows = issues.filter((m) => inWindow(m, thisStart, startOfMonth(now, 1)));
    const lastRows = issues.filter((m) => inWindow(m, lastStart, thisStart));
    const spend = (rows: InventoryMovement[]) => rows.reduce((s, m) => s + valueOf(m), 0);
    const units = (rows: InventoryMovement[]) =>
      rows.reduce((s, m) => s + Math.abs(Number(m.quantity) || 0), 0);
    const thisValue = spend(thisRows);
    const lastValue = spend(lastRows);
    const delta = lastValue > 0 ? ((thisValue - lastValue) / lastValue) * 100 : null;
    return {
      thisValue,
      lastValue,
      delta,
      thisUnits: units(thisRows),
      lastUnits: units(lastRows),
      thisLines: thisRows.length,
      lastLines: lastRows.length,
    };
  }, [movements, now]);

  /* --------------------------------------------------------------- by category */

  const byCategory = useMemo(() => {
    const map = new Map<string, { value: number; units: number }>();
    for (const item of items) {
      if (item.stock <= 0) continue;
      const key = categoryOfItem(item);
      const row = map.get(key) ?? { value: 0, units: 0 };
      row.value += item.stock * wacOf(item);
      row.units += item.stock;
      map.set(key, row);
    }
    const rows = [...map.entries()]
      .map(([name, row]) => ({ name, ...row }))
      .sort((a, b) => (money ? b.value - a.value : b.units - a.units));
    // The donut stays readable: the biggest eight piles, the rest in one slice.
    if (rows.length <= 9) return rows;
    const head = rows.slice(0, 8);
    const rest = rows.slice(8);
    return [
      ...head,
      {
        name: "Other categories",
        value: rest.reduce((s, r) => s + r.value, 0),
        units: rest.reduce((s, r) => s + r.units, 0),
      },
    ];
  }, [items, money]);

  /* ------------------------------------------------------------- spend trend */

  const trend = useMemo(() => {
    const issues = movements.filter((m) => m.kind === "Issue");
    const buckets = new Map<string, { value: number; units: number }>();
    for (let i = 11; i >= 0; i -= 1) {
      const d = startOfMonth(now, -i);
      buckets.set(monthKey(d), { value: 0, units: 0 });
    }
    for (const m of issues) {
      const d = new Date(m.actedAt);
      if (Number.isNaN(d.getTime())) continue;
      const row = buckets.get(monthKey(d));
      if (!row) continue;
      row.value += valueOf(m);
      row.units += Math.abs(Number(m.quantity) || 0);
    }
    return [...buckets.entries()].map(([key, row]) => {
      const [year, month] = key.split("-").map(Number);
      return {
        name: monthShort(new Date(year ?? now.getFullYear(), month ?? 0, 1)),
        value: Math.round(row.value),
        units: row.units,
      };
    });
  }, [movements, now]);

  /* --------------------------------------------------------------- watchlist */

  const watchlist = useMemo(() => {
    return items
      .map((item) => {
        const out = item.stock <= 0;
        const low = !out && item.stock <= item.reorderLevel;
        if (!out && !low) return null;
        const po = pendingPoFor(item, pos);
        return {
          item,
          out,
          low,
          po: po ? "PO Pending" : "Not Requested",
          poNote: po?.status ?? "",
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => Number(b.out) - Number(a.out) || a.item.stock - b.item.stock);
  }, [items, pos]);

  const watchRows = useMemo(
    () =>
      watch === "all"
        ? watchlist
        : watch === "out"
          ? watchlist.filter((r) => r.out)
          : watchlist.filter((r) => r.low),
    [watchlist, watch],
  );
  const visibleWatch = showAllWatch ? watchRows : watchRows.slice(0, 25);

  /* --------------------------------------------------------- fast movers etc */

  const fastMovers = useMemo(() => {
    const thisStart = startOfMonth(now);
    const nextStart = startOfMonth(now, 1);
    const map = new Map<string, { name: string; sku: string; times: number; units: number; value: number }>();
    for (const m of movements) {
      if (m.kind !== "Issue") continue;
      const t = new Date(m.actedAt).getTime();
      if (Number.isNaN(t) || t < thisStart.getTime() || t >= nextStart.getTime()) continue;
      const key = m.sku || m.itemName;
      const row = map.get(key) ?? { name: m.itemName, sku: m.sku, times: 0, units: 0, value: 0 };
      row.times += 1;
      row.units += Math.abs(Number(m.quantity) || 0);
      row.value += valueOf(m);
      map.set(key, row);
    }
    return [...map.values()].sort((a, b) => b.times - a.times || b.units - a.units).slice(0, 5);
  }, [movements, now]);

  const topTrucks = useMemo(() => {
    const thisStart = startOfMonth(now);
    const nextStart = startOfMonth(now, 1);
    const map = new Map<string, { reg: string; units: number; value: number; times: number }>();
    for (const m of movements) {
      if (m.kind !== "Issue") continue;
      const t = new Date(m.actedAt).getTime();
      if (Number.isNaN(t) || t < thisStart.getTime() || t >= nextStart.getTime()) continue;
      const reg = String(m.truckReg ?? "").trim();
      if (!reg || /^workshop$/i.test(reg)) continue;
      const key = reg.toUpperCase();
      const row = map.get(key) ?? { reg, units: 0, value: 0, times: 0 };
      row.units += Math.abs(Number(m.quantity) || 0);
      row.value += valueOf(m);
      row.times += 1;
      map.set(key, row);
    }
    return [...map.values()]
      .sort((a, b) => (money ? b.value - a.value : b.units - a.units))
      .slice(0, 5);
  }, [movements, now, money]);

  /**
   * DEAD STOCK IS COUNTED WHOLE, LISTED SHORT (22 Nov 2026).
   *
   * The first cut sliced the list to eight rows and then summed those eight as
   * "trapped" — the live book read ₦46.2M while 1,000+ idle lines held ₦196.4M.
   * The figure is the whole dead shelf; the table names the eight dearest lines.
   */
  const allDead = useMemo(() => {
    const cut = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const lastMove = new Map<string, number>();
    for (const m of movements) {
      const t = new Date(m.actedAt).getTime();
      if (Number.isNaN(t)) continue;
      const key = m.itemId || m.sku;
      if (!key) continue;
      lastMove.set(key, Math.max(lastMove.get(key) ?? 0, t));
    }
    const list = items
      .filter((item) => item.stock > 0)
      .map((item) => {
        const last = lastMove.get(item.id) ?? lastMove.get(item.sku) ?? 0;
        return { item, last };
      })
      .filter((row) => !row.last || row.last < cut.getTime())
      .map((row) => ({
        ...row,
        trapped: row.item.stock * wacOf(row.item),
        idleDays: row.last ? Math.floor((now.getTime() - row.last) / 86_400_000) : null,
      }))
      .sort((a, b) => (money ? b.trapped - a.trapped : b.item.stock - a.item.stock));
    return {
      rows: list.slice(0, 8),
      count: list.length,
      total: list.reduce((sum, row) => sum + row.trapped, 0),
    };
  }, [items, movements, now, money]);
  const deadStock = allDead;

  /** The KPI cards that filter jump to the watchlist they filtered. */
  const filterWatchlist = (next: "low" | "out") => {
    setWatch((current) => (current === next ? "all" : next));
    window.requestAnimationFrame(() =>
      watchRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
  };

  if (loading) {
    return (
      <div className="flex w-full flex-col bg-[#F1F2F4] p-[30px] max-md:px-4 max-md:py-5">
        <FigmaLoadingState label="Loading the store…" />
      </div>
    );
  }

  const deltaTone =
    consumption.delta == null
      ? "text-[#8E95A1]"
      : consumption.delta > 0
        ? "text-[#C6432A]"
        : "text-[#127A45]";

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-24 md:p-[30px]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[24px] font-medium leading-8 text-[#1B2432]">Store &amp; Inventory</h1>
          <p className="mt-1 text-[12px] uppercase tracking-[0.4px] text-[rgba(92,100,112,0.7)]">
            {money
              ? "What the yard holds, what it is worth, and what left the shelf"
              : "What the yard holds and what left the shelf"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!money ? (
            <span className="rounded-[8px] border border-[#E2E5E9] bg-white px-3 py-2 text-[11.5px] font-medium text-[#5C6470]">
              Quantities only — valuations stay with the Transport Manager
            </span>
          ) : null}
          {/* The Director reaches this page from the wall and has no sidebar to
              get back with — the way home is stated on the page itself. */}
          {authService.getRoles().includes("Fleet Director") ? (
            <button
              type="button"
              onClick={() => window.location.assign("/workspace/wall")}
              className="h-[34px] rounded-[8px] bg-[#1B2432] px-3 text-[12px] font-medium text-white hover:bg-[#2A3849]"
            >
              ← Live Operations Wall
            </button>
          ) : null}
        </div>
      </div>

      {/* ------------------------------------------------------------ TOP ROW */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-4">
        <KpiCard
          label={money ? "Total Inventory Valuation" : "Total Units on Shelf"}
          value={money ? naira(shelf.valuation) : `${shelf.units.toLocaleString("en-NG")} Units`}
          sub={
            money
              ? `${shelf.lines.toLocaleString("en-NG")} lines · valued at WAC`
              : `${shelf.lines.toLocaleString("en-NG")} lines on the shelf`
          }
          icon={<Coins className="size-4" />}
          tone="green"
        />
        <KpiCard
          label={money ? "Monthly Consumption Value" : "Units Issued This Month"}
          value={
            money
              ? naira(consumption.thisValue)
              : `${consumption.thisUnits.toLocaleString("en-NG")} Units`
          }
          sub={
            consumption.delta == null
              ? `No issues last month · ${consumption.thisLines} line${consumption.thisLines === 1 ? "" : "s"} this month`
              : `${consumption.delta >= 0 ? "+" : ""}${consumption.delta.toFixed(1)}% vs last month`
          }
          subTone={deltaTone}
          icon={
            consumption.delta != null && consumption.delta > 0 ? (
              <ArrowUpRight className="size-4" />
            ) : (
              <ArrowDownRight className="size-4" />
            )
          }
          tone="blue"
        />
        <div
          className={cn(
            "rounded-xl border bg-white px-4 py-3.5 shadow-[0px_1px_2px_rgba(12,12,13,0.03)]",
            watch === "all" ? "border-[#E2E5E9]" : "border-[#F99E1F]",
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-[11px] font-semibold uppercase tracking-[0.6px] text-[#5C6470]">
              Low-Stock &amp; Stockout Alerts
            </p>
            <span className="grid size-9 shrink-0 place-items-center rounded-[8px] bg-[#FFF2E2] text-[#F99E1F]">
              <CircleAlert className="size-4" />
            </span>
          </div>
          <div className="mt-1 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => filterWatchlist("low")}
              className={cn(
                "rounded-[6px] px-1.5 py-0.5 text-[19px] font-semibold leading-7 transition-colors",
                watch === "low" ? "bg-[#FFF2E2] text-[#9C4E00]" : "text-[#1B2432] hover:bg-[#FFF7EC]",
              )}
              title="Show only the low-stock lines"
            >
              {shelf.low.toLocaleString("en-NG")}
            </button>
            <span className="text-[13px] text-[#8E95A1]">Low</span>
            <span className="text-[13px] text-[#C4CAD2]">|</span>
            <button
              type="button"
              onClick={() => filterWatchlist("out")}
              className={cn(
                "rounded-[6px] px-1.5 py-0.5 text-[19px] font-semibold leading-7 transition-colors",
                watch === "out" ? "bg-[#FDECEA] text-[#B42318]" : "text-[#1B2432] hover:bg-[#FDF2F1]",
              )}
              title="Show only the stockouts"
            >
              {shelf.out.toLocaleString("en-NG")}
            </button>
            <span className="text-[13px] text-[#8E95A1]">Out of Stock</span>
          </div>
          <p className="mt-0.5 truncate text-[12px] text-[#8E95A1]">
            {watch === "all" ? "Tap a count to filter the watchlist" : `Filtered: ${watch === "out" ? "out of stock" : "low stock"}`}
          </p>
        </div>
        <KpiCard
          label="Pending Requisitions"
          value={String(requisitions.filter((r) => pendingRequisition(r)).length)}
          sub={`${requisitions.filter((r) => r.status === "Awaiting Admin Approval" || r.status === "Pending").length} awaiting TM · ${requisitions.filter((r) => r.status === "Awaiting Pickup").length} awaiting release`}
          icon={<ClipboardList className="size-4" />}
          tone="slate"
        />
      </div>

      {/* --------------------------------------------------------- MIDDLE ROW */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title={money ? "Inventory Value by Category" : "Stock by Category"}
          subtitle={money ? `${naira(shelf.valuation)} on the shelf` : "Units by category"}
        >
          <div className="flex flex-col gap-2 md:flex-row md:items-center">
            <div className="h-[230px] w-full md:w-[46%]">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={byCategory}
                    dataKey={money ? "value" : "units"}
                    nameKey="name"
                    innerRadius={54}
                    outerRadius={92}
                    paddingAngle={2}
                    /* Drawn at once: a hidden or backgrounded tab pauses the
                       entry animation and leaves the ring blank on screen. */
                    isAnimationActive={false}
                  >
                    {byCategory.map((row, index) => (
                      <Cell key={row.name} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip
                    formatter={(value: number) =>
                      money
                        ? naira(Number(value))
                        : `${Number(value).toLocaleString("en-NG")} units`
                    }
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <ul className="flex min-w-0 flex-1 flex-col gap-1.5">
              {byCategory.slice(0, 8).map((row, index) => (
                <li key={row.name} className="flex items-center justify-between gap-2 text-[12px]">
                  <span className="flex min-w-0 items-center gap-2 text-[#344256]">
                    <span
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: CHART_COLORS[index % CHART_COLORS.length] }}
                    />
                    <span className="truncate">{row.name}</span>
                  </span>
                  <span className="shrink-0 font-semibold text-[#1B2432]">
                    {money
                      ? naira(row.value)
                      : `${row.units.toLocaleString("en-NG")} unit${row.units === 1 ? "" : "s"}`}
                  </span>
                </li>
              ))}
              {byCategory.length === 0 ? (
                <li className="text-[12px] text-[#8E95A1]">Nothing on the shelf.</li>
              ) : null}
            </ul>
          </div>
        </Panel>

        <Panel
          title={money ? "Monthly Parts Spend Trend" : "Monthly Parts Issued"}
          subtitle={
            money
              ? "Value of parts disbursed · last 12 months"
              : "Units disbursed · last 12 months"
          }
        >
          <div className="h-[230px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trend} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="storeSpend" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#2F6BD8" stopOpacity={0.28} />
                    <stop offset="100%" stopColor="#2F6BD8" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#E7EAF0" vertical={false} />
                <XAxis dataKey="name" tick={{ fontSize: 11, fill: "#5C6470" }} />
                <YAxis
                  tick={{ fontSize: 11, fill: "#5C6470" }}
                  tickFormatter={(v: number) => (money ? nairaCompact(v) : String(v))}
                  width={58}
                />
                <Tooltip
                  formatter={(value: number) =>
                    money
                      ? naira(Number(value))
                      : `${Number(value).toLocaleString("en-NG")} units`
                  }
                />
                <Area
                  type="monotone"
                  dataKey={money ? "value" : "units"}
                  stroke="#2F6BD8"
                  strokeWidth={2}
                  fill="url(#storeSpend)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Panel>
      </div>

      {/* ------------------------------------------------------------ BOTTOM */}
      <div ref={watchRef} className="scroll-mt-4">
        <Panel
          title="Critical Reorder Watchlist"
          subtitle={`${watchRows.length} line${watchRows.length === 1 ? "" : "s"} at or under threshold`}
          action={
            <div className="flex items-center gap-1.5">
              {(["all", "low", "out"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setWatch(key)}
                  className={cn(
                    "rounded-[6px] border px-2.5 py-1 text-[11.5px] font-medium",
                    watch === key
                      ? "border-[#1B2432] bg-[#1B2432] text-white"
                      : "border-[#E2E5E9] text-[#344256] hover:bg-[#F7F8FA]",
                  )}
                >
                  {key === "all" ? "All" : key === "low" ? "Low Stock" : "Out of Stock"}
                </button>
              ))}
            </div>
          }
        >
          <Table
            head={["Item Name", "Current Qty", "Threshold", "Procurement Status"]}
            empty="Nothing is at or under its threshold."
            rows={visibleWatch.map((row) => [
              <span key="name" className="block">
                <span className="block truncate text-[12.5px] font-semibold text-[#1B2432]">
                  {row.item.name}
                </span>
                <span className="block truncate text-[11px] text-[#8E95A1]">{row.item.sku}</span>
              </span>,
              <span
                key="qty"
                className={cn(
                  "font-semibold",
                  row.out ? "text-[#B42318]" : "text-[#9C4E00]",
                )}
              >
                {row.item.stock.toLocaleString("en-NG")}
              </span>,
              row.item.reorderLevel.toLocaleString("en-NG"),
              <span
                key="po"
                className={cn(
                  "inline-flex items-center rounded-[6px] px-2 py-0.5 text-[11px] font-semibold",
                  row.po === "PO Pending"
                    ? "bg-[#E8F2FF] text-[#0055B3]"
                    : "bg-[#F1F2F4] text-[#5C6470]",
                )}
                title={row.po === "PO Pending" ? `Procurement has it (${row.poNote})` : "No buy raised yet"}
              >
                {row.po}
              </span>,
            ])}
          />
          {watchRows.length > 25 ? (
            <div className="mt-3 flex items-center justify-between gap-3 border-t border-[#EFF1F4] pt-3 text-[11.5px] text-[#8E95A1]">
              <span>
                Showing {visibleWatch.length.toLocaleString("en-NG")} of{" "}
                {watchRows.length.toLocaleString("en-NG")} lines
              </span>
              <button
                type="button"
                onClick={() => setShowAllWatch((open) => !open)}
                className="rounded-[6px] border border-[#E2E5E9] px-2.5 py-1 text-[11.5px] font-medium text-[#344256] hover:bg-[#F7F8FA]"
              >
                {showAllWatch
                  ? "Show first 25"
                  : `Show all ${watchRows.length.toLocaleString("en-NG")}`}
              </button>
            </div>
          ) : null}
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Panel title="Top 5 Fast-Moving Parts" subtitle="Most frequently disbursed this month">
          <Table
            head={["Part", "Times", "Units", "Value"]}
            empty="Nothing has left the shelf this month."
            hideLast={!money}
            rows={fastMovers.map((row) => [
              <span key="name" className="block">
                <span className="block truncate text-[12.5px] font-semibold text-[#1B2432]">
                  {row.name}
                </span>
                <span className="block truncate text-[11px] text-[#8E95A1]">{row.sku}</span>
              </span>,
              <span key="times" className="font-semibold">{row.times}</span>,
              row.units.toLocaleString("en-NG"),
              naira(row.value),
            ])}
          />
        </Panel>

        <Panel
          title="Top 5 Highest-Consuming Trucks"
          subtitle={money ? "Spare-part spend this month" : "Parts drawn this month"}
        >
          <Table
            head={["Truck", "Issues", "Units", "Spend"]}
            empty="No truck has drawn parts this month."
            hideLast={!money}
            rows={topTrucks.map((row) => [
              <span key="reg" className="block">
                <span className="block truncate text-[12.5px] font-semibold text-[#1B2432]">
                  {assetLabel(row.reg, "", heads, tails)}
                </span>
                <span className="block truncate text-[11px] text-[#8E95A1]">{row.reg}</span>
              </span>,
              <span key="times" className="font-semibold">{row.times}</span>,
              row.units.toLocaleString("en-NG"),
              naira(row.value),
            ])}
          />
        </Panel>
      </div>

      <Panel
        title="Dead Stock (90+ Days)"
        subtitle={
          deadStock.count > deadStock.rows.length
            ? `${deadStock.count.toLocaleString("en-NG")} lines idle for 90+ days — the ${deadStock.rows.length} dearest shown`
            : "Lines with no movement in 90 days — money sitting on the shelf"
        }
        action={
          money ? (
            <span className="flex items-center gap-1.5 rounded-[6px] bg-[#FDECEA] px-2.5 py-1 text-[11.5px] font-semibold text-[#B42318]">
              <TrendingDown className="size-3.5" />
              {naira(deadStock.total)} trapped
            </span>
          ) : undefined
        }
      >
        <Table
          head={["Item", "On Shelf", "Last Movement", "Trapped Value"]}
          empty="Every line on the shelf has moved in the last 90 days."
          hideLast={!money}
          rows={deadStock.rows.map((row) => [
            <span key="name" className="block">
              <span className="block truncate text-[12.5px] font-semibold text-[#1B2432]">
                {row.item.name}
              </span>
              <span className="block truncate text-[11px] text-[#8E95A1]">
                {row.item.sku} · {categoryOfItem(row.item)}
              </span>
            </span>,
            row.item.stock.toLocaleString("en-NG"),
            row.idleDays == null ? (
              <span key="last" className="text-[#B42318]">Never moved</span>
            ) : (
              `${row.idleDays} days ago`
            ),
            naira(row.trapped),
          ])}
        />
      </Panel>
    </div>
  );
}

/**
 * A request still on someone's desk HERE: TM approval or the store's release.
 *
 * "Awaiting Procurement" is not pending — it has left this desk and sits with
 * the buying team, so counting it inflated the alert to 36 when 3 requests were
 * actually waiting on the TM or the counter (22 Nov 2026).
 */
function pendingRequisition(r: InventoryRequisition) {
  return (
    r.status === "Pending" ||
    r.status === "Awaiting Admin Approval" ||
    r.status === "Awaiting Pickup"
  );
}

function KpiCard({
  label,
  value,
  sub,
  subTone,
  icon,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  subTone?: string;
  icon: ReactNode;
  tone: "green" | "blue" | "slate";
}) {
  const chip =
    tone === "green"
      ? "bg-[#E8F6EC] text-[#2ECC71]"
      : tone === "blue"
        ? "bg-[#E7EDFB] text-[#2F6BD8]"
        : "bg-[#EDEFF2] text-[#627084]";
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-[#E2E5E9] bg-white px-4 py-3.5 shadow-[0px_1px_2px_rgba(12,12,13,0.03)]">
      <div className="min-w-0">
        <p className="truncate text-[11px] font-semibold uppercase tracking-[0.6px] text-[#5C6470]">
          {label}
        </p>
        <p className="mt-1 truncate text-[20px] font-semibold leading-7 text-[#1B2432]">{value}</p>
        <p className={cn("mt-0.5 truncate text-[12px] text-[#8E95A1]", subTone)}>{sub}</p>
      </div>
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-[8px]", chip)}>{icon}</span>
    </div>
  );
}

function Panel({
  title,
  subtitle,
  action,
  children,
}: {
  title: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-[#E2E5E9] bg-white p-4 shadow-[0px_4px_16px_rgba(12,12,13,0.05)] md:p-5">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2 border-b border-[#EFF1F4] pb-3">
        <div>
          <h2 className="text-[15.5px] font-semibold text-[#1B2432]">{title}</h2>
          {subtitle ? <p className="mt-0.5 text-[11.5px] text-[#8E95A1]">{subtitle}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** One plain working table — the board has no cards to scan, only rows. */
function Table({
  head,
  rows,
  empty,
  hideLast,
}: {
  head: string[];
  rows: ReactNode[][];
  empty: string;
  /** The money column is dropped entirely for a store attendant's session. */
  hideLast?: boolean;
}) {
  const columns = hideLast ? head.slice(0, -1) : head;
  const body = hideLast ? rows.map((r) => r.slice(0, -1)) : rows;
  if (body.length === 0) {
    return <p className="py-6 text-center text-[12.5px] text-[#8E95A1]">{empty}</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] border-collapse text-left">
        <thead>
          <tr className="text-[10.5px] font-semibold uppercase tracking-[0.4px] text-[#8E95A1]">
            {columns.map((heading, index) => (
              <th key={heading} className={cn("pb-2 pl-1", index > 0 && "text-right")}>
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-t border-[#EFF1F4] text-[12px] text-[#5C6470]">
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className={cn("py-2 pl-1", cellIndex > 0 && "text-right")}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
