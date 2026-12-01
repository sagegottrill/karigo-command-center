import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { ArrowDown, ArrowUp, FileSpreadsheet, PackagePlus, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner"
import { ConfirmDialog } from "@/components/fleetopsx/confirm-dialog";;
import {
  CardShell,
  ModalActions,
  ModalField,
  ModalShell,
  StockChip,
  inputClass,
} from "@/components/fleetopsx/store-portal";
import {
  authService,
  formatNairaFull,
  inventoryService,
  type RestockRequestRow,
} from "@/lib/fleetopsx/services";
import type { InventoryItem } from "@/lib/fleetopsx/types";
import { classifyStoreLine } from "@/lib/fleetopsx/indirect-categories";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";

/**
 * PROCUREMENT · INVENTORY — the buying desk's own shelf book.
 *
 * The store and procurement share one stock ledger, but not one screen. This is
 * the desk's: every line carries the money — the unit price paid for it and the
 * cost of what is sitting on the shelf — and both can be typed here, on a new
 * line as it is entered and on every line already there. The store's own
 * inventory has no price column at all: the two pages read the same rows, the
 * store just never receives the money.
 */
export const Route = createFileRoute("/workspace/app/procurement/inventory")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = [
      "Procurement",
      "Procurement Officer",
      "Procurement Manager",
      "Procurement Clerk",
      "Head of Procurement",
      "Purchasing Officer",
      "Buyer",
      "Transport Manager",
      "Platform Admin",
    ];
    if (!authService.getRoles().some((r: string) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  component: ProcurementInventoryPage,
});

// The shelf is long (thousands of lines). Twelve to a page turned browsing it
// into paging; thirty shows a working block at a glance without a wall of rows.
/**
 * WHAT THE SHELF CANNOT PRICE, AND WHAT THE VENDORS DID TO IT (18 Nov 2026).
 *
 * Two gaps the weighted average exposed. A line with no cost still issues — it
 * just charges the truck ₦0, so the maintenance file, the indirect figure and
 * the store's valuation all understate the same money. And the buying desk had
 * no view of a vendor walking its price up over successive deliveries, which is
 * the negotiation evidence it is actually paid to use.
 */
function CostHealthPanel() {
  const [items, setItems] = useState<InventoryItem[] | null>(null);
  const [moves, setMoves] = useState<any[] | null>(null);
  const [variance, setVariance] = useState<{ count: number; total: number; rows: any[] } | null>(null);

  useEffect(() => {
    let alive = true;
    inventoryService
      .list()
      .then((rows) => alive && setItems(rows))
      .catch(() => alive && setItems([]));
    inventoryService
      .movements()
      .then((rows) => alive && setMoves(rows as any[]))
      .catch(() => alive && setMoves([]));
    inventoryService
      .poVariance()
      .then((res) =>
        alive &&
        setVariance({
          count: Number(res?.count ?? 0),
          total: Number(res?.totalVariance ?? 0),
          rows: res?.rows ?? [],
        }),
      )
      .catch(() => alive && setVariance({ count: 0, total: 0, rows: [] }));
    return () => {
      alive = false;
    };
  }, []);

  const unpriced = (items ?? []).filter(
    (item) => Number(item.stock ?? 0) > 0 && !(Number(item.unitCost ?? 0) > 0),
  );

  const movement = useMemo(() => {
    const bySku = new Map<
      string,
      { sku: string; name: string; prices: { at: string; cost: number; vendor: string }[] }
    >();
    for (const m of moves ?? []) {
      if (String(m.kind) !== "Purchase") continue;
      const cost = Number(m.unitCost ?? 0);
      if (!(cost > 0)) continue;
      const key = String(m.sku || m.itemName || "").trim();
      if (!key) continue;
      const row = bySku.get(key) ?? {
        sku: String(m.sku || "—"),
        name: String(m.itemName || ""),
        prices: [],
      };
      row.prices.push({ at: String(m.actedAt || ""), cost, vendor: String(m.vendor || "") });
      bySku.set(key, row);
    }
    const out: {
      sku: string;
      name: string;
      before: number;
      after: number;
      pct: number;
      vendor: string;
    }[] = [];
    for (const row of bySku.values()) {
      const sorted = row.prices.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
      if (sorted.length < 2) continue;
      const last = sorted[sorted.length - 1];
      const prev = sorted[sorted.length - 2];
      if (!last || !prev) continue;
      if (!(prev.cost > 0)) continue;
      const pct = ((last.cost - prev.cost) / prev.cost) * 100;
      if (Math.abs(pct) < 1) continue;
      out.push({ ...row, before: prev.cost, after: last.cost, pct, vendor: last.vendor });
    }
    return out.sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 6);
  }, [moves]);

  /**
   * WHAT THE SHELF IS HOLDING AND NOT MOVING (18 Nov 2026).
   *
   * ₦272M sits in the store and every line looks alike: one bought in 2023 and
   * never drawn is valued exactly like one that moves weekly. A quarter without
   * a movement is capital, not cover.
   */
  const dead = useMemo(() => {
    const lastAt = new Map<string, number>();
    for (const m of moves ?? []) {
      const key = String(m.sku || m.itemName || "").trim();
      const at = new Date(String(m.actedAt || "")).getTime();
      if (!key || !Number.isFinite(at)) continue;
      lastAt.set(key, Math.max(lastAt.get(key) ?? 0, at));
    }
    const cutoff = Date.now() - 90 * 86_400_000;
    let value = 0;
    let lines = 0;
    const worst: { sku: string; name: string; value: number; days: number }[] = [];
    for (const item of items ?? []) {
      const stock = Number(item.stock ?? 0);
      if (stock <= 0) continue;
      const at = lastAt.get(String(item.sku || "").trim());
      if (at && at > cutoff) continue;
      const money = stock * Number(item.unitCost ?? 0);
      value += money;
      lines += 1;
      if (money > 0) {
        worst.push({
          sku: item.sku,
          name: item.name,
          value: money,
          days: at ? Math.floor((Date.now() - at) / 86_400_000) : 999,
        });
      }
    }
    worst.sort((a, b) => b.value - a.value);
    return { value, lines, worst: worst.slice(0, 4) };
  }, [items, moves]);

  /**
   * WHAT WILL RUN OUT, AT THE RATE IT IS ACTUALLY BEING DRAWN (18 Nov 2026).
   *
   * A reorder level is a number somebody typed once. Thirty days of issues say
   * how fast a part really leaves the shelf, so the desk can be told the three
   * that will not last the month instead of finding out at the counter.
   */
  const cover = useMemo(() => {
    const used = new Map<string, number>();
    const since = Date.now() - 30 * 86_400_000;
    for (const m of moves ?? []) {
      if (String(m.kind) !== "Issue") continue;
      if (new Date(String(m.actedAt || "")).getTime() < since) continue;
      const key = String(m.sku || m.itemName || "").trim();
      if (!key) continue;
      used.set(key, (used.get(key) ?? 0) + Math.abs(Number(m.quantity ?? 0)));
    }
    const rows: { sku: string; name: string; days: number; suggest: number }[] = [];
    for (const item of items ?? []) {
      const stock = Number(item.stock ?? 0);
      const perMonth = used.get(String(item.sku || "").trim()) ?? 0;
      if (!(perMonth > 0)) continue;
      const days = (stock / perMonth) * 30;
      if (days >= 21) continue;
      rows.push({
        sku: item.sku,
        name: item.name,
        days: Math.round(days),
        suggest: Math.max(0, Math.ceil((perMonth / 30) * 45) - stock),
      });
    }
    return rows.sort((a, b) => a.days - b.days).slice(0, 5);
  }, [items, moves]);

  /**
   * THE VALUE ON THE SHELF, SPLIT THE WAY THE INDIRECT LEDGER SPLITS IT
   * (18 Nov 2026). The wall says how much of the month's cost was tyres; this
   * says how much money is parked in them — the same five buckets, the other
   * side of the trade.
   */
  const byBucket = useMemo(() => {
    const out = new Map<string, number>();
    for (const item of items ?? []) {
      const stock = Number(item.stock ?? 0);
      if (stock <= 0) continue;
      const bucket =
        String((item as any).costCategory || "").trim() ||
        classifyStoreLine(`${item.name ?? ""} ${item.sku ?? ""}`);
      out.set(bucket, (out.get(bucket) ?? 0) + stock * Number(item.unitCost ?? 0));
    }
    return [...out.entries()].sort((a, b) => b[1] - a[1]);
  }, [items]);

  if (!items && !moves) return null;

  return (
    <div className="mb-4 grid grid-cols-1 gap-3 xl:grid-cols-2">
      <div
        className={`rounded-[8px] border p-4 ${
          unpriced.length ? "border-[#F6D9A8] bg-[#FFFBF2]" : "border-[#E2E5E9] bg-white"
        }`}
      >
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold text-[#1B2432]">Lines on the shelf with no cost</p>
          <span
            className={`rounded-[4px] px-2 py-0.5 text-[12px] font-bold ${
              unpriced.length ? "bg-[#F2C200] text-[#1B2432]" : "bg-[#E8F8EF] text-[#177A47]"
            }`}
          >
            {unpriced.length}
          </span>
        </div>
        <p className="mt-1 text-[12px] leading-4 text-[#5C6470]">
          Every issue from these lines charges the truck ₦0, so the maintenance file and the store
          valuation both understate the same money. Entering a purchase on the line fixes both.
        </p>
        {unpriced.length ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {unpriced.slice(0, 8).map((item) => (
              <span
                key={item.id}
                className="rounded-[4px] bg-white px-2 py-1 text-[11.5px] font-medium text-[#344256] ring-1 ring-[#E2E5E9]"
              >
                {item.sku} · {item.name} · {Number(item.stock ?? 0).toLocaleString("en-NG")}
              </span>
            ))}
            {unpriced.length > 8 ? (
              <span className="px-1 py-1 text-[11.5px] text-[#7C8794]">
                + {unpriced.length - 8} more
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="rounded-[8px] border border-[#E2E5E9] bg-white p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold text-[#1B2432]">Vendor price movement</p>
          <span className="text-[11.5px] text-[#7C8794]">last delivery vs the one before</span>
        </div>
        {movement.length ? (
          <div className="mt-2 divide-y divide-[#F1F2F4]">
            {movement.map((row) => (
              <div key={row.sku} className="flex items-center gap-3 py-1.5 text-[12px]">
                <span className="min-w-0 flex-1 truncate text-[#344256]">
                  <span className="font-semibold text-[#1B2432]">{row.sku}</span> · {row.name}
                  {row.vendor ? <span className="text-[#7C8794]"> · {row.vendor}</span> : null}
                </span>
                <span className="tabular-nums text-[#5C6470]">
                  {formatNairaFull(row.before)} → {formatNairaFull(row.after)}
                </span>
                <span
                  className={`w-[58px] text-right tabular-nums font-semibold ${
                    row.pct > 0 ? "text-[#C6432A]" : "text-[#177A47]"
                  }`}
                >
                  {row.pct > 0 ? "+" : ""}
                  {row.pct.toFixed(0)}%
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-[12px] text-[#5C6470]">
            No line has changed price between two deliveries yet — nothing to challenge.
          </p>
        )}
      </div>
      <div className="rounded-[8px] border border-[#E2E5E9] bg-white p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold text-[#1B2432]">Holding still for 90 days</p>
          <span className="text-[12px] font-semibold tabular-nums text-[#1B2432]">
            {formatNairaFull(dead.value)}
          </span>
        </div>
        <p className="mt-1 text-[12px] leading-4 text-[#5C6470]">
          {dead.lines
            ? `${dead.lines} line(s) with stock on the shelf and no movement in a quarter — capital parked, not cover.`
            : "Nothing on the shelf has gone a quarter without a movement."}
        </p>
        {dead.worst.length ? (
          <div className="mt-2 divide-y divide-[#F1F2F4]">
            {dead.worst.map((row) => (
              <div key={row.sku} className="flex items-center gap-3 py-1.5 text-[12px]">
                <span className="min-w-0 flex-1 truncate text-[#344256]">
                  <span className="font-semibold text-[#1B2432]">{row.sku}</span> · {row.name}
                </span>
                <span className="tabular-nums text-[#7C8794]">
                  {row.days >= 999 ? "never moved" : `${row.days} days`}
                </span>
                <span className="w-[92px] text-right tabular-nums text-[#344256]">
                  {formatNairaFull(row.value)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="rounded-[8px] border border-[#E2E5E9] bg-white p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold text-[#1B2432]">Will not last the month</p>
          <span className="text-[11.5px] text-[#7C8794]">30 days of issues, 45 days to buy</span>
        </div>
        {cover.length ? (
          <div className="mt-2 divide-y divide-[#F1F2F4]">
            {cover.map((row) => (
              <div key={row.sku} className="flex items-center gap-3 py-1.5 text-[12px]">
                <span className="min-w-0 flex-1 truncate text-[#344256]">
                  <span className="font-semibold text-[#1B2432]">{row.sku}</span> · {row.name}
                </span>
                <span
                  className={`w-[52px] text-right tabular-nums font-semibold ${
                    row.days <= 7 ? "text-[#C6432A]" : "text-[#7A5B12]"
                  }`}
                >
                  {row.days}d
                </span>
                <span className="w-[64px] text-right tabular-nums text-[#5C6470]">
                  +{row.suggest}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-[12px] text-[#5C6470]">
            Every line that is being drawn has more than three weeks of cover.
          </p>
        )}
      </div>

      <div className="rounded-[8px] border border-[#E2E5E9] bg-white p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold text-[#1B2432]">Value on the shelf, by bucket</p>
          <span className="text-[11.5px] text-[#7C8794]">stock × blended cost</span>
        </div>
        <div className="mt-2 space-y-1.5">
          {byBucket.map(([bucket, value]) => (
            <div key={bucket} className="flex items-center gap-3 text-[12px]">
              <span className="min-w-0 flex-1 truncate text-[#344256]">{bucket}</span>
              <span className="tabular-nums font-medium text-[#1B2432]">{formatNairaFull(value)}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-[8px] border border-[#E2E5E9] bg-white p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold text-[#1B2432]">Paid above the approved quote</p>
          <span
            className={`rounded-[4px] px-2 py-0.5 text-[12px] font-bold ${
              variance?.count ? "bg-[#FBE4DE] text-[#C6432A]" : "bg-[#E8F8EF] text-[#177A47]"
            }`}
          >
            {variance?.count ?? 0}
          </span>
        </div>
        <p className="mt-1 text-[12px] leading-4 text-[#5C6470]">
          {variance?.count
            ? `${formatNairaFull(Math.abs(variance.total))} across ${variance.count} received PO(s) invoiced at a different price than the Transport Manager approved.`
            : "Every received PO was invoiced at the price on its quote."}
        </p>
        {variance?.rows?.length ? (
          <div className="mt-2 divide-y divide-[#F1F2F4]">
            {variance.rows.slice(0, 4).map((row: any) => (
              <div key={row.id} className="flex items-center gap-3 py-1.5 text-[12px]">
                <span className="min-w-0 flex-1 truncate text-[#344256]">
                  <span className="font-semibold text-[#1B2432]">{row.part}</span>
                  {row.vendor ? <span className="text-[#7C8794]"> · {row.vendor}</span> : null}
                </span>
                <span className="tabular-nums text-[#5C6470]">
                  {formatNairaFull(row.quoted)} → {formatNairaFull(row.invoiced)}
                </span>
                <span
                  className={`w-[88px] text-right tabular-nums font-semibold ${
                    row.money > 0 ? "text-[#C6432A]" : "text-[#177A47]"
                  }`}
                >
                  {row.money > 0 ? "+" : ""}
                  {formatNairaFull(row.money)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const PAGE_SIZE = 30;

const valueOf = (item: InventoryItem) =>
  Number(item.stock ?? 0) * Number(item.unitCost ?? 0);

type SortKey = "sku" | "name" | "category" | "stock" | "unitCost" | "value" | "status";
type SortState = { key: SortKey; dir: "asc" | "desc" };

const STATUS_RANK: Record<string, number> = { "Out of Stock": 0, "Low Stock": 1, "In Stock": 2 };

const statusOf = (item: InventoryItem) =>
  Number(item.stock) <= 0 ? "Out of Stock" : item.status === "Low Stock" ? "Low Stock" : "In Stock";

/**
 * The desks type these columns in every spelling there is — "Part No",
 * "PartNumber", "Part Number" — so headers are matched on their letters alone.
 */
const normHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

const SHEET_FIELDS = {
  sku: ["Part Number", "Part No", "PartNumber", "SKU", "Code", "Item Code", "Stock Code"],
  name: ["Part Name", "PartName", "Name", "Description", "Item Description", "Item"],
  category: ["Category", "Group", "Type"],
  stock: ["Unit Quantity", "Quantity", "Qty", "Stock", "Balance", "Units"],
  unitCost: ["Cost", "Unit Cost", "Unit Price", "Price", "Rate"],
  unit: ["Unit", "UOM"],
  reorderLevel: ["Reorder Level", "Reorder", "Minimum", "Min Qty"],
};

const normName = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

/** "₦1,234.50" and "2142.857142857143" both have to land as numbers. */
const numCell = (value: unknown) => {
  const cleaned = String(value ?? "").replace(/[^0-9.\-]/g, "");
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
};

type SheetLine = {
  sku: string;
  name: string;
  category: string;
  stock: number;
  unitCost: number;
  unit: string;
  reorderLevel: number | null;
};

/**
 * Read the first sheet into shelf lines, skipping any title rows above the real
 * header. Returns the header's own truth too (does it carry a quantity column?)
 * so the upload can refuse a sheet that would zero out the shelf.
 */
const readSheetLines = (sheet: XLSX.WorkSheet) => {
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: false });
  const headerIndex = aoa.findIndex((row) =>
    row.some((cell) => /part\s*(number|no)|sku|item\s*code/i.test(String(cell ?? ""))),
  );
  const headerRow = (headerIndex >= 0 ? aoa[headerIndex] : aoa[0]) ?? [];
  const body = aoa.slice((headerIndex >= 0 ? headerIndex : 0) + 1);
  const hasHeader = (names: readonly string[]) =>
    headerRow.some((cell) => names.some((name) => normHeader(String(cell ?? "")) === normHeader(name)));
  const read = (row: unknown[], names: readonly string[]) => {
    for (const name of names) {
      const at = headerRow.findIndex((cell) => normHeader(String(cell ?? "")) === normHeader(name));
      if (at >= 0) return row[at];
    }
    return "";
  };
  const lines: SheetLine[] = body
    .map((row) => ({
      sku: String(read(row, SHEET_FIELDS.sku) ?? "").trim(),
      name: String(read(row, SHEET_FIELDS.name) ?? "").trim(),
      category: String(read(row, SHEET_FIELDS.category) ?? "").trim() || "General",
      stock: Math.max(0, Math.trunc(numCell(read(row, SHEET_FIELDS.stock)))),
      unitCost: Math.max(0, Math.round(numCell(read(row, SHEET_FIELDS.unitCost)) * 100) / 100),
      unit: String(read(row, SHEET_FIELDS.unit) ?? "").trim(),
      reorderLevel: hasHeader(SHEET_FIELDS.reorderLevel)
        ? Math.trunc(numCell(read(row, SHEET_FIELDS.reorderLevel))) || 0
        : null,
    }))
    .filter((line) => line.sku && line.name);
  return { lines, hasQuantityColumn: hasHeader(SHEET_FIELDS.stock) };
};

function ProcurementInventoryPage() {
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [newOpen, setNewOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editing, setEditing] = useState<InventoryItem | null>(null);
  const [sort, setSort] = useState<SortState>({ key: "sku", dir: "asc" });
  // RESTOCK PERMISSION — a shelf number only rises on one of these, approved by
  // the Transport Manager. The board shows what is waiting so nobody buys twice.
  const [restocks, setRestocks] = useState<RestockRequestRow[]>([]);
  const [restockFor, setRestockFor] = useState<InventoryItem | null>(null);
  // A line entered by mistake has to go somewhere; the trash asks first.
  const [deleting, setDeleting] = useState<InventoryItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const load = async () => {
    try {
      const [rows, asks] = await Promise.all([
        inventoryService.list(),
        inventoryService.restockRequests().catch(() => [] as RestockRequestRow[]),
      ]);
      setItems(rows);
      setRestocks(asks);
    } catch {
      toast.error("Could not read the shelf. Retry in a moment.");
    } finally {
      setLoading(false);
    }
  };

  const removeLine = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await inventoryService.deleteItem(deleting.id);
      toast.success(`${deleting.sku} was removed from the shelf.`);
      setDeleting(null);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The line was not deleted.");
    } finally {
      setDeleteBusy(false);
    }
  };

  const openRestock = useMemo(() => {
    const map = new Map<string, RestockRequestRow>();
    for (const r of restocks) if (r.status === "Pending") map.set(r.itemId, r);
    return map;
  }, [restocks]);
  const awaiting = restocks.filter((r) => r.status === "Pending");

  useEffect(() => {
    void load();
  }, []);

  // The Transport Manager decides elsewhere: an approval lands on this board
  // (and the shelf number with it) without anyone reloading the page.
  useAutoRefresh(() => void load(), [load], { interval: 20_000 });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (i) =>
        i.sku.toLowerCase().includes(q) ||
        i.name.toLowerCase().includes(q) ||
        (i.category || "").toLowerCase().includes(q),
    );
  }, [items, query]);

  /** Click a header to sort by it; click it again to turn the order around. */
  const toggleSort = (key: SortKey) =>
    setSort((current) => ({ key, dir: current.key === key && current.dir === "asc" ? "desc" : "asc" }));

  const sorted = useMemo(() => {
    const list = [...filtered];
    const direction = sort.dir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      switch (sort.key) {
        case "stock":
          return (Number(a.stock) - Number(b.stock)) * direction;
        case "unitCost":
          return (Number(a.unitCost ?? 0) - Number(b.unitCost ?? 0)) * direction;
        case "value":
          return (valueOf(a) - valueOf(b)) * direction;
        case "status":
          return ((STATUS_RANK[statusOf(a)] ?? 3) - (STATUS_RANK[statusOf(b)] ?? 3)) * direction;
        default:
          return String(a[sort.key] ?? "").localeCompare(String(b[sort.key] ?? ""), "en", {
            numeric: true,
            sensitivity: "base",
          }) * direction;
      }
    });
    return list;
  }, [filtered, sort]);

  const pageCount = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const rows = sorted.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
  const totalCost = filtered.reduce((sum, i) => sum + valueOf(i), 0);
  const priced = filtered.filter((i) => Number(i.unitCost ?? 0) > 0).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[26px] font-semibold leading-tight text-[#1B2432]">
            Procurement Inventory
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            className="inline-flex items-center gap-2 rounded-[8px] border border-[#E2E5E9] bg-white px-4 py-2.5 text-[13px] font-semibold text-[#1B2432] hover:bg-[#F7F8FA]"
          >
            <FileSpreadsheet className="h-4 w-4" /> Import from Excel
          </button>
          <button
            type="button"
            onClick={() => setNewOpen(true)}
            className="inline-flex items-center gap-2 rounded-[8px] bg-[#1B2432] px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-[#2A3547]"
          >
            <Plus className="h-4 w-4" /> Input New Inventory
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Shelf lines" value={filtered.length.toLocaleString("en-NG")} />
        <Metric label="Priced lines" value={`${priced.toLocaleString("en-NG")} of ${filtered.length.toLocaleString("en-NG")}`} />
        <Metric label="Stock value" value={formatNairaFull(totalCost)} />
        <Metric
          label="Awaiting restock approval"
          value={`${awaiting.length.toLocaleString("en-NG")}`}
        />
      </div>

      {/* THE PERMISSION TRAIL — every restock asked for, and where it stands. */}
      {restocks.length > 0 ? (
        <CardShell>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EFF1F4] px-4 py-3">
            <p className="text-[14px] font-semibold text-[#1B2432]">Restock requests</p>
            <p className="text-[11.5px] text-[#7C8794]">
              A shelf quantity only rises once the Transport Manager approves it.
            </p>
          </div>
          <div className="divide-y divide-[#F2F5F8]">
            {restocks.slice(0, 6).map((r) => (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-[12.5px] font-medium text-[#1B2432]">
                    {r.itemName} <span className="text-[#7C8794]">({r.sku})</span>
                  </p>
                  <p className="text-[11px] text-[#7C8794]">
                    +{r.quantity.toLocaleString("en-NG")} units requested by {r.requestedBy} ·{" "}
                    {new Date(r.createdAt).toLocaleString("en-GB", {
                      day: "2-digit",
                      month: "short",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                    {r.decidedBy ? ` · ${r.status.toLowerCase()} by ${r.decidedBy}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                      r.status === "Approved"
                        ? "bg-[#E9F7EF] text-[#127A45]"
                        : r.status === "Rejected"
                          ? "bg-[#FDECEC] text-[#B42318]"
                          : r.status === "Withdrawn"
                            ? "bg-[#EEF2F7] text-[#41556B]"
                            : "bg-[#FFF7E6] text-[#8A5A00]"
                    }`}
                  >
                    {r.status === "Pending" ? "Awaiting TM" : r.status}
                  </span>
                  {r.status === "Pending" && r.requestedById === authService.getCurrentUser()?.id ? (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await inventoryService.decideRestock(r.id, { decision: "Withdrawn" });
                          toast.success("Restock request withdrawn.");
                          await load();
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : "Could not withdraw it.");
                        }
                      }}
                      className="rounded-[6px] border border-[#E2E5E9] px-2 py-1 text-[11.5px] font-medium text-[#5C6470] hover:bg-[#F7F8FA]"
                    >
                      Withdraw
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </CardShell>
      ) : null}

      <CardShell>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EFF1F4] px-4 py-3">
          <p className="text-[14px] font-semibold text-[#1B2432]">
            Inventory Listing{" "}
            <span className="ml-1 rounded-[5px] bg-[#FDEDE8] px-1.5 py-0.5 text-[11px] font-semibold text-[#C6432A]">
              {filtered.length.toLocaleString("en-NG")}
            </span>
          </p>
          <input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
            }}
            placeholder="Search code, name or category"
            className="w-[260px] rounded-[8px] border border-[#E2E5E9] bg-white px-3 py-2 text-[13px] text-[#1B2432] outline-none focus:border-[#C9CFD8]"
          />
        </div>

        <CostHealthPanel />

        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] border-collapse">
            <thead>
              <tr className="text-left text-[11.5px] font-semibold uppercase tracking-[0.5px] text-[#5C6470]">
                <SortHeader label="Part Number" sortKey="sku" sort={sort} onSort={toggleSort} className="py-3 pl-4 pr-3" />
                <SortHeader label="Part Name" sortKey="name" sort={sort} onSort={toggleSort} className="py-3 pr-3" />
                <SortHeader label="Category" sortKey="category" sort={sort} onSort={toggleSort} className="py-3 pr-3" />
                <SortHeader label="Unit Quantity" sortKey="stock" sort={sort} onSort={toggleSort} className="py-3 pr-3" align="right" />
                <SortHeader
                  label="Blended"
                  sortKey="unitCost"
                  sort={sort}
                  onSort={toggleSort}
                  className="py-3 pr-3"
                  align="right"
                />
                <th
                  className="py-3 pr-3 text-right"
                  title="What the last delivery actually cost — what a new buy costs today"
                >
                  Last Purchase
                </th>
                <SortHeader label="Stock Value" sortKey="value" sort={sort} onSort={toggleSort} className="py-3 pr-3" align="right" />
                <SortHeader label="Status" sortKey="status" sort={sort} onSort={toggleSort} className="py-3 pr-3" />
                <th className="w-[160px] py-3 pr-4" />
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr key={item.id} className="border-t border-[#EFF1F4]">
                  <td className="py-3 pl-4 pr-3 text-[12.5px] font-semibold text-[#1B2432]">
                    {item.sku}
                  </td>
                  <td className="py-3 pr-3 text-[12.5px] text-[#5C6470]">
                    <span className="line-clamp-2 max-w-[260px]">{item.name}</span>
                  </td>
                  <td className="py-3 pr-3 text-[12px] text-[#5C6470]">{item.category}</td>
                  <td className="py-3 pr-3 text-right text-[12.5px] text-[#1B2432]">
                    {Number(item.stock).toLocaleString("en-NG")}
                  </td>
                  <td className="py-3 pr-3 text-right">
                    <button
                      type="button"
                      onClick={() => setEditing(item)}
                      title="Set or change this line's cost — the sheet's Cost column"
                      className={`rounded-[5px] px-1 py-0.5 text-[12.5px] font-semibold underline decoration-dotted decoration-[#C9CFD8] underline-offset-2 hover:bg-[#F7F8FA] ${
                        Number(item.unitCost ?? 0) > 0 ? "text-[#1B2432]" : "text-[#8A94A3]"
                      }`}
                    >
                      {Number(item.unitCost ?? 0) > 0
                        ? formatNairaFull(Number(item.unitCost))
                        : "Set cost"}
                    </button>
                  </td>
                  <td className="py-3 pr-3 text-right text-[12.5px] tabular-nums">
                    {(() => {
                      const last = Number(item.lastPurchasePrice ?? 0);
                      const blended = Number(item.currentWac ?? 0) || Number(item.unitCost ?? 0);
                      if (!(last > 0)) return <span className="text-[#8A94A3]">—</span>;
                      return (
                        <span
                          className={
                            blended > 0 && last > blended
                              ? "font-medium text-[#C6432A]"
                              : blended > 0 && last < blended
                                ? "font-medium text-[#127A45]"
                                : "text-[#5C6470]"
                          }
                        >
                          {formatNairaFull(last)}
                        </span>
                      );
                    })()}
                  </td>
                  <td className="py-3 pr-3 text-right text-[12.5px] font-medium text-[#1B2432]">
                    {valueOf(item) > 0 ? formatNairaFull(valueOf(item)) : "—"}
                  </td>
                  <td className="py-3 pr-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <StockChip status={statusOf(item)} />
                      {openRestock.has(item.id) ? (
                        <span
                          className="rounded-full bg-[#FFF7E6] px-2 py-0.5 text-[10px] font-semibold text-[#8A5A00]"
                          title={`+${openRestock.get(item.id)?.quantity} units waiting for the Transport Manager`}
                        >
                          Restock · awaiting TM
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="py-3 pr-4 text-right">
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setRestockFor(item)}
                        disabled={openRestock.has(item.id)}
                        title={
                          openRestock.has(item.id)
                            ? "A restock request for this line is already waiting for the Transport Manager"
                            : "Ask the Transport Manager to approve more stock"
                        }
                        className="inline-flex items-center gap-1 rounded-[6px] border border-[#E2E5E9] bg-white px-2 py-1 text-[12px] font-medium text-[#127A45] hover:bg-[#F7F8FA] disabled:opacity-40"
                      >
                        <PackagePlus className="size-3.5" /> Restock
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditing(item)}
                        className="rounded-[6px] border border-[#E2E5E9] bg-white px-2 py-1 text-[12px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
                      >
                        Modify
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleting(item)}
                        title="Delete this line — for stock entered by mistake"
                        aria-label={`Delete ${item.sku}`}
                        className="inline-flex items-center rounded-[6px] border border-[#E2E5E9] bg-white px-2 py-1 text-[12px] font-medium text-[#B42318] hover:bg-[#FDECEC]"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {!rows.length && (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-[13px] text-[#8A94A3]">
                    {loading ? "Reading the shelf…" : "No line matches that search."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between border-t border-[#EFF1F4] px-4 py-3 text-[12px] text-[#5C6470]">
          <span>
            {filtered.length
              ? `${safePage * PAGE_SIZE + 1} - ${Math.min(filtered.length, (safePage + 1) * PAGE_SIZE)} of ${filtered.length.toLocaleString("en-NG")}`
              : "0 lines"}
          </span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage <= 0}
              onClick={() => setPage(safePage - 1)}
              className="rounded-[6px] border border-[#E2E5E9] px-2.5 py-1.5 disabled:opacity-40"
            >
              ‹
            </button>
            <button
              type="button"
              disabled={safePage >= pageCount - 1}
              onClick={() => setPage(safePage + 1)}
              className="rounded-[6px] border border-[#E2E5E9] px-2.5 py-1.5 disabled:opacity-40"
            >
              ›
            </button>
          </span>
        </div>
      </CardShell>

      {importOpen && (
        <ImportInventoryModal
          current={items}
          onClose={() => setImportOpen(false)}
          onDone={async (summary) => {
            setImportOpen(false);
            await load();
            toast.success(summary);
          }}
        />
      )}
      {newOpen && (
        <InventoryForm
          mode="new"
          onClose={() => setNewOpen(false)}
          onDone={async () => {
            setNewOpen(false);
            await load();
          }}
        />
      )}
      {editing && (
        <InventoryForm
          mode="edit"
          item={editing}
          onClose={() => setEditing(null)}
          onDone={async () => {
            setEditing(null);
            await load();
          }}
        />
      )}
      <ConfirmDialog
        open={Boolean(deleting)}
        layout="stacked"
        tone="danger"
        title="Delete this shelf line?"
        body={
          deleting
            ? `${deleting.sku} — ${deleting.name}\n\n${
                Number(deleting.stock ?? 0) > 0
                  ? `${Number(deleting.stock).toLocaleString("en-NG")} unit(s) on the shelf will be written off${
                      Number(deleting.unitCost ?? 0) > 0
                        ? ` at ${formatNairaFull(Number(deleting.unitCost) * Number(deleting.stock))}`
                        : ""
                    }.`
                  : "Nothing is on the shelf, so no stock value is lost."
              }\n\nThis cannot be undone.`
            : ""
        }
        confirmLabel="Delete line"
        cancelLabel="Keep it"
        busy={deleteBusy}
        onConfirm={() => void removeLine()}
        onCancel={() => setDeleting(null)}
      />
      {restockFor && (
        <RestockRequestModal
          item={restockFor}
          onClose={() => setRestockFor(null)}
          onDone={async () => {
            setRestockFor(null);
            await load();
          }}
        />
      )}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-[12px] border border-[#E2E5E9] bg-white px-4 py-3">
      <p className="text-[11.5px] font-medium uppercase tracking-[0.4px] text-[#7C8794]">{label}</p>
      <p className="mt-1 text-[18px] font-semibold text-[#1B2432]">{value}</p>
    </div>
  );
}

/**
 * One form for both doors: a brand new shelf line (which carries its price from
 * the first keystroke) and an existing one. Cost is never typed by hand — it is
 * the quantity times the unit price, so the two columns can never disagree.
 */
function InventoryForm({
  mode,
  item,
  onClose,
  onDone,
}: {
  mode: "new" | "edit";
  item?: InventoryItem;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [name, setName] = useState(item?.name ?? "");
  const [sku, setSku] = useState(item?.sku ?? "");
  const [category, setCategory] = useState(item?.category ?? "General");
  const [stock, setStock] = useState(String(item?.stock ?? 0));
  const [reorder, setReorder] = useState(String(item?.reorderLevel ?? 5));
  const [unitPrice, setUnitPrice] = useState(
    item && Number(item.unitCost ?? 0) > 0 ? String(item.unitCost) : "",
  );
  const [busy, setBusy] = useState(false);

  const qty = Math.max(0, Math.trunc(Number(stock) || 0));
  const price = Math.max(0, Number(unitPrice) || 0);
  const cost = qty * price;

  const save = async () => {
    if (!name.trim()) {
      toast.error("What is the line called?");
      return;
    }
    if (mode === "new" && !sku.trim()) {
      toast.error("A stock code is required.");
      return;
    }
    if (!Number.isFinite(Number(unitPrice)) || Number(unitPrice) < 0) {
      toast.error("Unit price must be a number, e.g. 1750.");
      return;
    }
    // A shelf number only rises on an approved restock — Modify corrects the
    // line and writes stock off, it does not quietly buy anything.
    if (mode === "edit" && item && qty > Number(item.stock)) {
      toast.error(
        "To add stock, raise a Restock request — the Transport Manager approves it before anything is bought.",
      );
      return;
    }
    setBusy(true);
    try {
      if (mode === "new") {
        await inventoryService.createItem({
          name: name.trim(),
          sku: sku.trim(),
          category: category.trim() || "General",
          stock: qty,
          reorderLevel: Math.max(0, Math.trunc(Number(reorder) || 0)),
          unitCost: price,
        });
        toast.success("The line is on the shelf, priced.");
      } else if (item) {
        await inventoryService.updateItem(item.id, {
          name: name.trim(),
          category: category.trim() || "General",
          stock: qty,
          reorderLevel: Math.max(0, Math.trunc(Number(reorder) || 0)),
          unitCost: price,
        });
        toast.success("The line is updated.");
      }
      await onDone();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The line did not save.");
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title={mode === "new" ? "Input New Inventory" : "Modify Inventory"}
      onClose={onClose}
      width="max-w-[560px]"
    >
      <div className="grid grid-cols-2 gap-3">
        <ModalField label="Part Number:" required>
          <input
            className={inputClass}
            value={sku}
            disabled={mode === "edit"}
            onChange={(e) => setSku(e.target.value)}
            placeholder="e.g. SP0447"
          />
        </ModalField>
        <ModalField label="Part Name:" required>
          <input
            className={inputClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. 10mm Washer"
          />
        </ModalField>
        <ModalField label="Category:">
          <input
            className={inputClass}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            placeholder="e.g. Spare Parts"
          />
        </ModalField>
        <ModalField label="Unit Quantity:">
          <input
            type="number"
            min={0}
            className={inputClass}
            value={stock}
            onChange={(e) => setStock(e.target.value)}
          />
          {mode === "edit" && item ? (
            <span className="mt-1 block text-[11px] leading-4 text-[#7C8794]">
              {qty > Number(item.stock)
                ? "More than the shelf holds — use Restock so the Transport Manager approves it first."
                : "Corrections and write-offs only: adding stock needs an approved restock request."}
            </span>
          ) : null}
        </ModalField>
        <ModalField label="Cost per unit:" required>
          <input
            inputMode="decimal"
            className={inputClass}
            value={unitPrice}
            onChange={(e) => setUnitPrice(e.target.value)}
            placeholder="e.g. 12,345"
          />
        </ModalField>
        <ModalField label="Reorder Level:">
          <input
            type="number"
            min={0}
            className={inputClass}
            value={reorder}
            onChange={(e) => setReorder(e.target.value)}
          />
        </ModalField>
      </div>

      <div className="mt-3 flex items-center justify-between rounded-[8px] bg-[#EAF7F3] px-4 py-3">          <span className="text-[13px] font-semibold text-[#1B2432]">Stock value of this line:</span>
        <span className="text-[13.5px] font-semibold text-[#1B2432]">
          {cost > 0 ? formatNairaFull(cost) : "—"}
          <span className="ml-2 text-[11.5px] font-medium text-[#7C8794]">
            {qty.toLocaleString("en-NG")} × {price > 0 ? formatNairaFull(price) : "—"}
          </span>
        </span>
      </div>

      <div className="mt-4">
        <ModalActions
          onCancel={onClose}
          submitLabel={mode === "new" ? "Save and Upload to List" : "Save Changes"}
          busy={busy}
          onAction={save}
        />
      </div>
    </ModalShell>
  );
}

/**
 * ASK TO RESTOCK — the request the Transport Manager has to approve.
 *
 * The desk never adds stock here. It states how many units it wants, at what
 * price, and why; the line stays exactly as it is until that comes back
 * Approved, at which point the server (not this form) moves the quantity.
 */
function RestockRequestModal({
  item,
  onClose,
  onDone,
}: {
  item: InventoryItem;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [quantity, setQuantity] = useState("");
  // The ask opens on what the line was LAST bought for — today's market price —
  // and stays EMPTY for a line never bought. The approved price is written to
  // the line as a real delivery price, so pre-filling the blended cost would
  // overwrite the market figure with an average the moment the TM approves.
  const [unitPrice, setUnitPrice] = useState(
    Number(item.lastPurchasePrice ?? 0) > 0 ? String(item.lastPurchasePrice) : "",
  );
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const qty = Math.trunc(Number(quantity) || 0);
  const price = Number(String(unitPrice).replace(/[^0-9.]/g, "")) || 0;
  const after = Number(item.stock ?? 0) + Math.max(0, qty);

  const submit = async () => {
    if (qty <= 0) {
      toast.error("How many units should be added?");
      return;
    }
    setBusy(true);
    try {
      await inventoryService.raiseRestock({
        itemId: item.id,
        quantity: qty,
        unitPrice: price > 0 ? price : null,
        note: note.trim() || undefined,
      });
      toast.success(
        `Restock request sent — ${item.sku} stays at ${item.stock} until the Transport Manager approves it.`,
      );
      await onDone();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The restock request was not saved.");
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="Request Restock"
      subtitle="The Transport Manager approves it before any stock or money moves."
      onClose={onClose}
      width="max-w-[540px]"
    >
      <div className="rounded-[8px] border border-[#E2E5E9] bg-[#FCFCFD] px-3.5 py-3 text-[12.5px] text-[#41556B]">
        <p className="font-semibold text-[#1B2432]">
          {item.sku} — {item.name}
        </p>
        <p className="mt-0.5">
          On the shelf today: <span className="font-semibold text-[#1B2432]">{Number(item.stock).toLocaleString("en-NG")}</span>{" "}
          · reorder at {Number(item.reorderLevel ?? 0).toLocaleString("en-NG")}
        </p>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <ModalField label="Units to add:" required>
          <input
            type="number"
            min={1}
            className={inputClass}
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            placeholder="e.g. 50"
          />
        </ModalField>
        <ModalField label="Unit price (₦):">
          <input
            inputMode="decimal"
            className={inputClass}
            value={unitPrice}
            onChange={(e) => setUnitPrice(e.target.value)}
            placeholder="Leave blank to keep the shelf price"
          />
        </ModalField>
      </div>

      <div className="mt-3">
        <ModalField label="Why this restock:">
          <textarea
            rows={2}
            className="w-full rounded-[8px] border border-[#E2E5E9] bg-white px-3 py-2 text-[13px] text-[#1B2432] outline-none placeholder:text-[#9AA2AC] focus:border-[#ED351D]"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. critical stock depletion — two trucks waiting"
          />
        </ModalField>
      </div>

      {qty > 0 ? (
        <div className="mt-3 flex items-center justify-between rounded-[8px] bg-[#F4F7FA] px-4 py-3 text-[13px]">
          <span className="text-[#41556B]">
            {Number(item.stock).toLocaleString("en-NG")} →{" "}
            <span className="font-semibold text-[#1B2432]">{after.toLocaleString("en-NG")}</span> units
          </span>
          <span className="font-semibold text-[#1B2432]">
            {price > 0 ? `${formatNairaFull(qty * price)} to buy` : "Price to be quoted"}
          </span>
        </div>
      ) : null}

      <div className="mt-4">
        <ModalActions onCancel={onClose} submitLabel="Send for approval" busy={busy} onAction={submit} />
      </div>
    </ModalShell>
  );
}

/** A column heading that sorts the shelf: one click for direction, again to reverse. */
function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  className,
  align,
}: {
  label: string;
  sortKey: SortKey;
  sort: SortState;
  onSort: (key: SortKey) => void;
  className?: string;
  align?: "right";
}) {
  const active = sort.key === sortKey;
  const Icon = sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th className={`${className ?? ""} ${align === "right" ? "text-right" : ""}`}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        title={`Sort by ${label.toLowerCase()}`}
        className={`inline-flex items-center gap-1 uppercase tracking-[0.5px] transition-colors hover:text-[#1B2432] ${
          active ? "text-[#1B2432]" : ""
        } ${align === "right" ? "flex-row-reverse" : ""}`}
      >
        <span>{label}</span>
        <Icon className={`h-3 w-3 ${active ? "opacity-100" : "opacity-30"}`} />
      </button>
    </th>
  );
}

/**
 * Turn sheet lines into the writes the shelf needs.
 *
 * One part, one line: a sheet that lists the same Part Name under two Part
 * Numbers (the ledger does — SP1015 and SP01015 are both "V Arm Kit") writes to
 * the line the shelf already holds, quantities added. Only a part the shelf has
 * never held is created, under the first number the sheet gives it.
 */
const planImport = (lines: SheetLine[], current: InventoryItem[]) => {
  const bySku = new Map<string, InventoryItem>();
  const byName = new Map<string, InventoryItem>();
  for (const item of current) {
    bySku.set(item.sku.trim().toUpperCase(), item);
    byName.set(normName(item.name), item);
  }
  const chosenCode = new Map<string, string>();
  const grouped = new Map<
    string,
    { sku: string; name: string; category: string; stock: number; unitCost: number; reorderLevel: number }
  >();
  for (const line of lines) {
    const nameKey = normName(line.name);
    const target =
      bySku.get(line.sku.trim().toUpperCase()) ?? byName.get(nameKey);
    if (!chosenCode.has(nameKey)) chosenCode.set(nameKey, target?.sku ?? line.sku);
    const key = (target?.sku ?? chosenCode.get(nameKey) ?? line.sku).toUpperCase();
    const planned = grouped.get(key);
    if (planned) {
      planned.stock += line.stock;
      planned.unitCost = Math.max(planned.unitCost, line.unitCost);
      continue;
    }
    grouped.set(key, {
      sku: target?.sku ?? line.sku,
      name: target?.name ?? line.name,
      category: line.category || target?.category || "General",
      stock: line.stock,
      unitCost: line.unitCost,
      reorderLevel: line.reorderLevel ?? target?.reorderLevel ?? 5,
    });
  }
  const payload = [...grouped.values()];
  return { payload, folded: lines.length - payload.length };
};

/**
 * IMPORT FROM EXCEL — the buying desk's whole ledger, uploaded.
 *
 * The store's sheet (Part Number, Part Name, Unit, Currency, Unit Quantity,
 * Cost, Category) is the one this maps. Quantity and unit price are read from
 * the sheet, so pricing a 2,000-line shelf no longer means 2,000 clicks. A
 * sheet without a quantity column is refused outright: importing it would set
 * every line to zero.
 */
function ImportInventoryModal({
  current,
  onClose,
  onDone,
}: {
  current: InventoryItem[];
  onClose: () => void;
  onDone: (summary: string) => Promise<void>;
}) {
  const [parsed, setParsed] = useState<
    { name: string; size: number; lines: SheetLine[]; hasQuantityColumn: boolean } | null
  >(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const plan = useMemo(
    () => (parsed ? planImport(parsed.lines, current) : null),
    [parsed, current],
  );

  const take = async (list: FileList | null) => {
    const file = list?.[0];
    if (!file) return;
    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) {
      toast.error(`"${file.name}" is not a sheet. Upload an .xlsx, .xls or .csv file.`);
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      toast.error(`"${file.name}" is over the 20mb limit.`);
      return;
    }
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const sheetName = workbook.SheetNames[0];
      const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
      if (!sheet) throw new Error("empty workbook");
      const { lines, hasQuantityColumn } = readSheetLines(sheet);
      if (!lines.length) {
        toast.error(
          "That sheet has no lines under its headings yet — or it needs 'Part Number' and 'Part Name' columns.",
        );
        return;
      }
      setParsed({ name: file.name, size: file.size, lines, hasQuantityColumn });
      if (!hasQuantityColumn) {
        toast.error(
          "This sheet has no quantity column — add 'Unit Quantity' so the upload cannot zero the shelf.",
        );
      }
    } catch {
      toast.error(`Could not read "${file.name}". Is it a valid Excel sheet?`);
    }
  };

  /**
   * The template is the sheet this importer reads, header for header. It is
   * deliberately EMPTY below the headings: sample rows would be imported as
   * real parts (or overwrite real ones), so the how-to lives on a second sheet.
   */
  const downloadTemplate = () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["Part Number", "Part Name", "Unit", "Currency", "Unit Quantity", "Cost", "Category"],
    ]);
    sheet["!cols"] = [{ wch: 14 }, { wch: 34 }, { wch: 8 }, { wch: 10 }, { wch: 14 }, { wch: 12 }, { wch: 18 }];
    const instructions = XLSX.utils.aoa_to_sheet([
      ["How to fill this sheet"],
      ["1. One row per part on the 'Inventory' sheet. Do not rename the headings."],
      ["2. Part Number is the key: an existing number updates that shelf line."],
      ["3. Unit Quantity is the count on the shelf; Cost is the price of ONE unit."],
      ["4. Same part listed twice under two numbers is folded into one line on import."],
      ["5. Rows without a Part Number and Part Name are skipped."],
    ]);
    instructions["!cols"] = [{ wch: 100 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, "Inventory");
    XLSX.utils.book_append_sheet(workbook, instructions, "How to fill");
    const bytes = XLSX.write(workbook, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
    const url = URL.createObjectURL(
      new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "fleetopsx-inventory-template.xlsx";
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoking at once can cancel the download in some browsers; give it a beat.
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast.success("Template downloaded — fill it and upload it back here.");
  };

  const commit = async () => {
    if (!parsed) {
      toast.error("Attach the Excel sheet first.");
      return;
    }
    if (!parsed.hasQuantityColumn) {
      toast.error("Add a 'Unit Quantity' column to the sheet before importing.");
      return;
    }
    setBusy(true);
    const { payload, folded } = planImport(parsed.lines, current);
    let created = 0;
    let updated = 0;
    try {
      for (let at = 0; at < payload.length; at += 200) {
        setProgress(
          `Writing ${Math.min(at + 200, payload.length).toLocaleString("en-NG")} of ${payload.length.toLocaleString("en-NG")}…`,
        );
        const result = await inventoryService.importItems(payload.slice(at, at + 200));
        created += Number(result.created ?? 0);
        updated += Number(result.updated ?? 0);
      }
      setProgress("");
      await onDone(
        `${created.toLocaleString("en-NG")} line(s) added, ${updated.toLocaleString("en-NG")} updated${
          folded > 0 ? `, ${folded.toLocaleString("en-NG")} duplicate name(s) folded into one line` : ""
        } from ${parsed.name}.`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The upload did not land.");
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="Import Inventory from Excel"
      onClose={onClose}
      width="max-w-[720px]"
    >
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void take(e.dataTransfer.files);
        }}
        className={`flex flex-col items-center gap-3 rounded-[10px] border-2 border-dashed px-5 py-7 text-center ${
          dragging ? "border-[#C6432A] bg-[#FDF2F1]" : "border-[#E2E5E9] bg-white"
        }`}
      >
        <div className="grid size-10 place-items-center rounded-full border border-[#E2E5E9] text-[#1B2432]">
          <FileSpreadsheet className="size-4" />
        </div>
        <p className="text-[13.5px] text-[#1B2432]">Drag &amp; drop the stock sheet here</p>
        <div className="flex items-center gap-3 text-[11.5px] text-[#9AA2AC]">
          <span className="h-px w-16 bg-[#E9ECF0]" /> OR <span className="h-px w-16 bg-[#E9ECF0]" />
        </div>
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="h-[36px] rounded-[8px] bg-[#1B2432] px-4 text-[13px] font-medium text-white hover:bg-[#2A3849]"
        >
          Browse File
        </button>
        <input
          ref={inputRef}
          type="file"
          accept=".xlsx,.xls,.csv"
          hidden
          onChange={(e) => {
            void take(e.target.files);
            e.target.value = "";
          }}
        />
        <p className="text-[12px] text-[#8A94A3]">
          Columns matched: Part Number · Part Name · Unit · Currency · Unit Quantity · Cost · Category
        </p>
        <button
          type="button"
          onClick={downloadTemplate}
          className="text-[12px] font-semibold text-[#C6432A] underline decoration-dotted underline-offset-2"
        >
          Download the template
        </button>
      </div>

      {parsed && (
        <div className="mt-3 overflow-hidden rounded-[8px] border border-[#E2E5E9]">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-[#F7F8FA] px-4 py-2.5">
            <p className="min-w-0 truncate text-[13px] font-medium text-[#1B2432]">{parsed.name}</p>
            <p className="text-[11.5px] text-[#5C6470]">
              {(parsed.size / 1024).toFixed(0)} KB · {parsed.lines.length.toLocaleString("en-NG")} line(s)
              {plan && plan.folded > 0
                ? ` · ${plan.folded.toLocaleString("en-NG")} duplicate name(s) will fold into one line`
                : ""}
            </p>
          </div>
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="text-left text-[10.5px] uppercase tracking-[0.4px] text-[#7C8794]">
                <th className="px-4 py-2">Part Number</th>
                <th className="px-2 py-2">Part Name</th>
                <th className="px-2 py-2">Category</th>
                <th className="px-2 py-2 text-right">Unit Quantity</th>
                <th className="px-4 py-2 text-right">Cost</th>
              </tr>
            </thead>
            <tbody>
              {parsed.lines.slice(0, 5).map((line) => (
                <tr key={line.sku} className="border-t border-[#EFF1F4]">
                  <td className="px-4 py-2 font-semibold text-[#1B2432]">{line.sku}</td>
                  <td className="max-w-[220px] truncate px-2 py-2 text-[#5C6470]">{line.name}</td>
                  <td className="px-2 py-2 text-[#5C6470]">{line.category}</td>
                  <td className="px-2 py-2 text-right text-[#1B2432]">
                    {line.stock.toLocaleString("en-NG")}
                  </td>
                  <td className="px-4 py-2 text-right text-[#1B2432]">
                    {line.unitCost > 0 ? formatNairaFull(line.unitCost) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="border-t border-[#EFF1F4] bg-[#FFF8E6] px-4 py-2 text-[11.5px] text-[#7A5B12]">
            {parsed.lines.length > 5
              ? `+ ${(parsed.lines.length - 5).toLocaleString("en-NG")} more line(s). `
              : ""}
            Existing Part Numbers are updated.
          </p>
        </div>
      )}

      {progress && (
        <p className="mt-3 text-center text-[12px] font-medium text-[#5C6470]">{progress}</p>
      )}

      <div className="mt-4">
        <ModalActions
          onCancel={onClose}
          submitLabel={
            plan ? `Import ${plan.payload.length.toLocaleString("en-NG")} line(s)` : "Import"
          }
          busy={busy}
          onAction={commit}
        />
      </div>
    </ModalShell>
  );
}
