import { REQUEST_AUTHORIZE_ROLES } from "@/lib/fleetopsx/engineering-helpers";
import { poReference } from "@/lib/fleetopsx/display-ids";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  BatteryCharging,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  Disc3,
  Droplet,
  Package,
  Printer,
  Search,
  Truck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { ExportMenu } from "@/components/fleetopsx/export-menu";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import {
  authService,
  formatNairaFull,
  inventoryService,
  procurementService,
} from "@/lib/fleetopsx/services";
import { asList, mapProcurement } from "@/lib/fleetopsx/live-api";import type { InventoryItem, InventoryMovement, ProcurementRequest } from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

/**
 * The Transport Manager's Store Inventory — the approved Figma design:
 *
 *  - "Store Inventory" (default) — the figures, every line on the shelf and
 *    the items-released report. The purchase-order approval listing that used
 *    to sit here was removed: the Transport Manager no longer authorises POs
 *    from the store screen.
 *  - "Parts Inventory Listing" — the store shelf as card tiles under the same
 *    three families, with the All Categories and All Stock Levels filters.
 *
 * Both views carry the four valuation tiles (Total Store Valuation,
 * Lubricants & Oils, Spare Parts, Tyres & Rims) — PRD §4's "exact financial
 * value tied up in the yard" on one strip.
 *
 * The three families are derived from the store, not typed by hand: a PO is
 * Lubricants when it is a tank-restock fuel PO, and otherwise inherits the
 * family of the store line it names (tyre/rim → Tyre & Rims, lubricant
 * product — OIL-GRS-206, greases, coolants — → Lubricants, the rest → Parts).
 * The same rule sorts the shelf, so the tabs stay honest as intake arrives.
 */
/** What the shelf is worth per unit — the blend the trucks are charged. */
const blendedOf = (item: InventoryItem) => Number(item.currentWac ?? 0) || Number(item.unitCost ?? 0);
/** What a new buy costs today: the last delivery's own price. */
const lastBuyOf = (item: InventoryItem) => Number(item.lastPurchasePrice ?? 0);
/** Dearer than the shelf reads red, cheaper reads green, unknown stays quiet. */
const lastBuyTone = (item: InventoryItem) => {
  const last = lastBuyOf(item);
  const blended = blendedOf(item);
  if (!(last > 0) || !(blended > 0)) return "text-[#8E95A1]";
  return last > blended ? "text-[#C6432A]" : last < blended ? "text-[#127A45]" : "text-[#344256]";
};

export const Route = createFileRoute("/workspace/app/part-inventory")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    // The Transport Manager's Store Inventory desk; Platform Admin has the same
    // authority (the role pair everywhere the TM decides is enforced).
    if (!authService.getRoles().some((r: string) => REQUEST_AUTHORIZE_ROLES.includes(r))) {
      window.location.assign("/workspace/app/unauthorized");
    }
  },
  component: PartInventoryPage,
});

/** A PO row the design reads, plus the fields the backend writes beside it. */
type ProcurementRow = ProcurementRequest & {
  truckReg?: string | null;
  vendor?: string | null;
};

/** The three families the Figma tabs name. */
type Tab = "parts" | "lubricants" | "tyres";

const TAB_LABEL: Record<Tab, string> = {
  parts: "Parts",
  lubricants: "Lubricants",
  tyres: "Tyre & Rims",
};

const LISTING_TAB_LABEL: Record<Tab, string> = {
  parts: "Spare Parts",
  lubricants: "Lubricants",
  tyres: "Tyres & Rims",
};

/** The details-table caption inside one request card, per tab. */
const DETAILS_LABEL: Record<Tab, string> = {
  parts: "Parts details",
  lubricants: "Lubricant details",
  tyres: "Tyre & Rims details",
};

/* ------------------------------------------------------------ classification */

/**
 * THE FIVE PILES THE STORE'S MONEY SITS IN — the Transport Manager's figures.
 *
 * The strip used to show four numbers that did not add up to the total (tyres
 * and rims were one tile, batteries had nowhere to go, so a battery counted as
 * a spare part). A shelf is spare parts, tyres, lubricant, batteries and rims,
 * and the five now sum to the total valuation printed beside them.
 */
type ShelfFamily = "parts" | "tyres" | "lubricants" | "battery" | "rim";

const SHELF_FAMILIES: ShelfFamily[] = ["parts", "tyres", "lubricants", "battery", "rim"];

const SHELF_LABEL: Record<ShelfFamily, string> = {
  parts: "Spare Parts",
  tyres: "Tyres",
  lubricants: "Lubricant",
  battery: "Battery",
  rim: "Rim",
};

const BATTERY_RX = /batter/i;
/** A rim word on its own — "rim", "rims", "wheel" — never the "& rims" of a tyre line. */
const RIM_RX = /\brims?\b|\bwheels?\b/i;

/** Which of the five piles a shelf line belongs to. */
function familyOfItem(item: { sku: string; name: string; category: string }): ShelfFamily {
  const haystack = `${item.category} ${item.name} ${item.sku}`;
  // Lubricant first: an oil's SKU carries its own key and never a tyre word.
  if (LUBE_SKU_RX.test(item.sku) || LUBE_TEXT_RX.test(`${item.category} ${item.name}`)) return "lubricants";
  if (BATTERY_RX.test(haystack)) return "battery";
  // A tyre line that also names rims is a TYRE; the rim pile is the lone rim.
  if (TYRE_RX.test(haystack)) return "tyres";
  if (RIM_RX.test(haystack)) return "rim";
  return "parts";
}

/** How the shelf list is ordered — the Transport Manager's own sort. */
type ShelfSort = "name" | "category" | "stock" | "value";

const SHELF_SORT_LABEL: Record<ShelfSort, string> = {
  name: "Part name (A–Z)",
  category: "Category (A–Z)",
  stock: "Quantity (high → low)",
  value: "Value (high → low)",
};

const TYRE_RX = /tyre|tire|\brim/i;
const LUBE_SKU_RX = /^(oil|grs|grease|lub|lube|hyd|coolant|atf|ep2|ep 2|2t|4t|sae)/i;
const LUBE_TEXT_RX = /lubricant|grease|coolant|hydraulic|engine oil|gear oil|transmission oil|brake oil/i;

/** The family a shelf line belongs to — it decides both tab and tile. */
function classOfItem(item: { sku: string; name: string; category: string }): Tab {
  const haystack = `${item.category} ${item.name} ${item.sku}`;
  if (TYRE_RX.test(haystack)) return "tyres";
  if (LUBE_SKU_RX.test(item.sku) || LUBE_TEXT_RX.test(`${item.category} ${item.name}`)) return "lubricants";
  return "parts";
}

/** The store line a PO names — exact SKU, exact name, then containment. */
function itemOfPo(po: ProcurementRow, items: InventoryItem[]): InventoryItem | undefined {
  const name = (po.partName ?? "").trim().toLowerCase();
  if (!name) return undefined;
  return (
    items.find((i) => i.sku && name === i.sku.toLowerCase()) ??
    items.find((i) => name === i.name.trim().toLowerCase()) ??
    items.find((i) => i.sku && name.includes(i.sku.toLowerCase())) ??
    items.find((i) => {
      const n = i.name.trim().toLowerCase();
      return n.length > 3 && (name.includes(n) || n.includes(name));
    })
  );
}

function classOfPo(po: ProcurementRow, items: InventoryItem[]): Tab {
  // Fuel POs are the tank's restock buys — diesel and gas are the lubricant
  // module's own stock, so they bill under Lubricants like the design's tab.
  if (po.kind === "Fuel") return "lubricants";
  const item = itemOfPo(po, items);
  return item ? classOfItem(item) : "parts";
}

const REQ_PAGE_SIZE = 9;
const LIST_PAGE_SIZE = 12;
/** The full shelf on one screen: a working block, not a paged crawl. */
const SHELF_PAGE_SIZE = 30;

function toCsv(rows: string[][]) {
  return rows
    .map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(","))
    .join("\n");
}

/** One metric tile of the strip both views share. */
function MetricTile({
  label,
  value,
  caption,
  tone,
  icon,
}: {
  label: string;
  value: string;
  caption: string;
  tone: "green" | "orange" | "blue" | "slate";
  icon: ReactNode;
}) {
  const chip =
    tone === "green"
      ? "bg-[#E8F6EC] text-[#2ECC71]"
      : tone === "orange"
        ? "bg-[#FFF2E2] text-[#F99E1F]"
        : tone === "blue"
          ? "bg-[#E7EDFB] text-[#2F6BD8]"
          : "bg-[#EDEFF2] text-[#627084]";
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-[#E2E5E9] bg-white px-4 py-3.5 shadow-[0px_1px_2px_rgba(12,12,13,0.03)]">
      <div className="min-w-0">
        <p className="truncate text-[11px] font-semibold uppercase tracking-[0.6px] text-[#5C6470]">{label}</p>
        <p className="mt-1 truncate text-[20px] font-semibold leading-7 text-[#1B2432]">{value}</p>
        <p className="mt-0.5 truncate text-[12px] text-[#8E95A1]">{caption}</p>
      </div>
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-[8px]", chip)}>{icon}</span>
    </div>
  );
}

function quantityWord(n: number) {
  return n.toLocaleString("en-NG");
}

function PartInventoryPage() {
  const navigate = useNavigate();
  const [view, setView] = useState<"procurement" | "listing">("procurement");
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [orders, setOrders] = useState<ProcurementRow[]>([]);
  const [savingId, setSavingId] = useState<string | null>(null);

  // Requests view state
  const [reqTab, setReqTab] = useState<Tab>("parts");
  const [poQuery, setPoQuery] = useState("");
  const [poPage, setPoPage] = useState(0);

  // Listing view state
  const [listTab, setListTab] = useState<Tab>("parts");
  const [category, setCategory] = useState("");
  const [stockLevel, setStockLevel] = useState<"all" | "low" | "normal" | "zero">("all");
  const [page, setPage] = useState(0);

  // The store list under the figures — every line, big enough to work in.
  const [shelfFamily, setShelfFamily] = useState<"" | ShelfFamily>("");
  const [shelfQuery, setShelfQuery] = useState("");
  const [shelfSort, setShelfSort] = useState<ShelfSort>("category");
  const [shelfPage, setShelfPage] = useState(0);

  // The release report — what left the shelf, over a period the TM chooses.
  const [moves, setMoves] = useState<InventoryMovement[]>([]);
  const [releaseRange, setReleaseRange] = useState<"week" | "month" | "custom">("week");
  const [releaseFrom, setReleaseFrom] = useState("");
  const [releaseTo, setReleaseTo] = useState("");

  const load = async () => {
    const [store, rawPoes, rawMoves] = await Promise.all([
      inventoryService.list().catch(() => [] as InventoryItem[]),
      procurementService
        .list()
        .then((res) => asList(res) as Record<string, unknown>[])
        .catch(() => []),
      // The release report reads the ledger itself: what the store handed out,
      // when, to which truck. One fetch, filtered on the page by period.
      inventoryService.movements().catch(() => [] as InventoryMovement[]),
    ]);
    setMoves(rawMoves);
    setItems(store);
    // Normalised rows keep the review fields the API writes beside a PO:
    // vendor (also the rejection reason), kind and the agreed unit price.
    const rows: ProcurementRow[] = rawPoes.map((r) => ({
      ...mapProcurement(r),
      vendor: r.vendor ? String(r.vendor) : null,
      kind: r.kind === "Fuel" ? "Fuel" : "Part",
      unitPrice: r.unitPrice == null ? null : Number(r.unitPrice),
    }));
    setOrders(rows.filter((p) => ["Part", "Fuel"].includes(String(p.kind))));
  };

  useEffect(() => {
    void load()
      .catch(() => toast.error("Failed to load the inventory"))
      .finally(() => setLoading(false));
  }, []);

  /* ------------------------------------------------------- shared metrics */

  const metrics = useMemo(() => {
    const pick = (t: Tab) => items.filter((i) => classOfItem(i) === t);
    const value = (list: InventoryItem[]) => list.reduce((s, i) => s + Number(i.stock ?? 0) * Number(i.unitCost ?? 0), 0);
    const units = (list: InventoryItem[]) => list.reduce((s, i) => s + Number(i.stock ?? 0), 0);
    const lube = pick("lubricants");
    const tyres = pick("tyres");
    const parts = pick("parts");
    return {
      total: value(items),
      lines: items.length,
      lube: {
        units: units(lube),
        value: value(lube),
        categories: new Set(lube.map((i) => i.category).filter(Boolean)).size,
      },
      parts: {
        units: units(parts),
        categories: new Set(parts.map((i) => i.category).filter(Boolean)).size,
      },
      tyres: { units: units(tyres), value: value(tyres) },
      // The five piles that make up the total, in the order the strip reads.
      shelf: SHELF_FAMILIES.map((family) => {
        const list = items.filter((i) => familyOfItem(i) === family);
        return { family, units: units(list), value: value(list), lines: list.length };
      }),
    };
  }, [items]);

  /* ----------------------------------------------------- REQUESTS LISTING */

  /**
   * WHAT THE TRANSPORT MANAGER IS ASKED TO SIGN — nothing else.
   *
   * A store ticket that cannot be filled on the shelf does not become a request
   * on the manager's desk; it becomes a task on PROCUREMENT's desk, which finds
   * a vendor, prices the part and only then puts the PO in front of him. So his
   * board reads only what Procurement has submitted (`Awaiting TM Approval`).
   * Drafts — Requested / Sourcing / Queried — stay with the buying desk.
   */
  const isOpen = (p: ProcurementRow) => String(p.status) === "Awaiting TM Approval";

  const ordersByTab = useMemo(() => {
    const grouped: Record<Tab, ProcurementRow[]> = { parts: [], lubricants: [], tyres: [] };
    for (const p of orders) grouped[classOfPo(p, items)].push(p);
    return grouped;
  }, [orders, items]);

  const pendingOrders = useMemo(() => {
    const q = poQuery.trim().toLowerCase();
    return ordersByTab[reqTab]
      .filter(isOpen)
      .filter((p) => !q || `${p.partName} ${p.truckReg ?? ""} ${p.vendor ?? ""}`.toLowerCase().includes(q))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ordersByTab, reqTab, poQuery]);

  const openCounts = useMemo(
    () => ({
      parts: ordersByTab.parts.filter(isOpen).length,
      lubricants: ordersByTab.lubricants.filter(isOpen).length,
      tyres: ordersByTab.tyres.filter(isOpen).length,
    }),
    [ordersByTab],
  );

  const poPageCount = Math.max(1, Math.ceil(pendingOrders.length / REQ_PAGE_SIZE));
  const poCurrent = Math.min(poPage, poPageCount - 1);
  const poRows = pendingOrders.slice(poCurrent * REQ_PAGE_SIZE, poCurrent * REQ_PAGE_SIZE + REQ_PAGE_SIZE);

  const poesCsv = () =>
    toCsv([
      ["Date", "PO", "Family", "Requested by", "Part", "Qty", "Unit Price", "Status"],
      ...pendingOrders.map((p) => [
        String(p.date).slice(0, 10),
        poReference(p),
        TAB_LABEL[classOfPo(p, items)],
        p.vendor || "Inventory",
        p.partName,
        String(p.quantity),
        String(p.unitPrice ?? ""),
        p.status,
      ]),
    ]);

  /** One PO's printable sheet — the printer button on the card. */
  const printPo = (order: ProcurementRow) => {
    const win = window.open("", "_blank", "width=760,height=680");
    if (!win) {
      toast.error("The print sheet could not be opened — allow pop-ups.");
      return;
    }
    const po = poReference(order);
    win.document.write(`<!doctype html><html><head><title>${po}</title>
      <style>body{font-family:system-ui,sans-serif;padding:32px;color:#1B2432}
      h1{font-size:20px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:16px}
      td,th{border:1px solid #E2E5E9;padding:8px;text-align:left;font-size:14px}th{background:#F7F8FA}</style>
      </head><body><h1>${po} — ${TAB_LABEL[classOfPo(order, items)]}</h1>
      <p>Raised ${String(order.date).slice(0, 10)} &middot; requested by ${order.vendor || "Inventory"}</p>
      <table><tr><th>Item</th><th>Quantity</th><th>Unit price</th><th>Status</th></tr>
      <tr><td>${order.partName}${order.truckReg ? ` — ${order.truckReg}` : ""}</td>
      <td>${order.quantity.toLocaleString("en-NG")}</td><td>${order.unitPrice ? formatNairaFull(Number(order.unitPrice)) : "&mdash;"}</td><td>${order.status}</td></tr></table>
      <p><small>Transport Manager's review sheet &mdash; FleetOpsX</small></p>
      </body></html>`);
    win.document.close();
    win.focus();
    win.print();
  };

  const decidePo = async (order: ProcurementRow, approve: boolean) => {
    const po = poReference(order);
    if (!approve) {
      const reason = (window.prompt(`Why is ${po} for ${order.partName} rejected? Attached to the record.`) ?? "").trim();
      if (!reason) return;
      setSavingId(order.id);
      try {
        // Queried back to Procurement with the reason: the buy returns to the
        // buying desk to be re-priced, and the reason rides on the record.
        await procurementService.decide(order.id, false, reason);
        toast.success(`${po} sent back to Procurement.`);
        await load();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "The rejection was not saved.");
      } finally {
        setSavingId(null);
      }
      return;
    }
    setSavingId(order.id);
    try {
      await procurementService.decide(order.id, true);
      toast.success(`${po} approved — Procurement may buy it.`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The approval was not saved.");
    } finally {
      setSavingId(null);
    }
  };

  /* ------------------------------------------------- PARTS INVENTORY LIST */

  const listingItems = useMemo(() => items.filter((i) => classOfItem(i) === listTab), [items, listTab]);

  const categories = useMemo(
    () => Array.from(new Set(listingItems.map((i) => i.category).filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [listingItems],
  );

  const listingCounts = useMemo(
    () => ({
      parts: items.filter((i) => classOfItem(i) === "parts").length,
      lubricants: items.filter((i) => classOfItem(i) === "lubricants").length,
      tyres: items.filter((i) => classOfItem(i) === "tyres").length,
    }),
    [items],
  );

  const filteredItems = useMemo(
    () =>
      listingItems
        .filter(
          (i) =>
            stockLevel === "all" ||
            (stockLevel === "low" && i.status === "Low Stock") ||
            (stockLevel === "normal" && i.status === "In Stock") ||
            (stockLevel === "zero" && i.status === "Out of Stock"),
        )
        .filter((i) => !category || i.category === category),
    [listingItems, stockLevel, category],
  );

  /* ------------------------------------------------ ALL STORE ITEMS (shelf) */

  const shelfRows = useMemo(() => {
    const q = shelfQuery.trim().toLowerCase();
    const list = items
      .filter((i) => !shelfFamily || familyOfItem(i) === shelfFamily)
      .filter((i) => !q || `${i.name} ${i.sku} ${i.category}`.toLowerCase().includes(q));
    const byName = (a: InventoryItem, b: InventoryItem) => a.name.localeCompare(b.name);
    if (shelfSort === "category")
      list.sort((a, b) => String(a.category || "").localeCompare(String(b.category || "")) || byName(a, b));
    else if (shelfSort === "stock") list.sort((a, b) => b.stock - a.stock);
    else if (shelfSort === "value") list.sort((a, b) => b.stock * b.unitCost - a.stock * a.unitCost);
    else list.sort(byName);
    return list;
  }, [items, shelfFamily, shelfQuery, shelfSort]);

  const shelfPageCount = Math.max(1, Math.ceil(shelfRows.length / SHELF_PAGE_SIZE));
  const shelfCurrent = Math.min(shelfPage, shelfPageCount - 1);
  const shelfPageRows = shelfRows.slice(
    shelfCurrent * SHELF_PAGE_SIZE,
    shelfCurrent * SHELF_PAGE_SIZE + SHELF_PAGE_SIZE,
  );
  const shelfValue = shelfRows.reduce((s, i) => s + Number(i.stock ?? 0) * Number(i.unitCost ?? 0), 0);

  const shelfCsv = () =>
    toCsv([
      ["Part", "SKU", "Pile", "Category", "Quantity", "Blended Cost", "Last Purchase", "Value", "Status"],
      ...shelfRows.map((i) => [
        i.name,
        i.sku,
        SHELF_LABEL[familyOfItem(i)],
        i.category,
        String(i.stock),
        String(blendedOf(i)),
        String(lastBuyOf(i)),
        String(Number(i.stock) * Number(i.unitCost)),
        i.status,
      ]),
    ]);

  /* ------------------------------------------------------ ITEMS RELEASED */

  /** The period the report covers, as real dates — week, month or the TM's own. */
  const releaseWindow = useMemo(() => {
    const now = new Date();
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    let start: Date;
    if (releaseRange === "week") {
      start = new Date(end);
      start.setDate(start.getDate() - 6);
      start.setHours(0, 0, 0, 0);
    } else if (releaseRange === "month") {
      start = new Date(now.getFullYear(), now.getMonth(), 1);
    } else {
      start = releaseFrom ? new Date(`${releaseFrom}T00:00:00`) : new Date(0);
      const custom = releaseTo ? new Date(`${releaseTo}T23:59:59`) : end;
      return { start, end: Number.isNaN(custom.getTime()) ? end : custom };
    }
    return { start, end };
  }, [releaseRange, releaseFrom, releaseTo]);

  /** What left the shelf in the window: kind Issue, newest first. */
  const releases = useMemo(() => {
    const from = releaseWindow.start.getTime();
    const to = releaseWindow.end.getTime();
    return moves
      .filter((m) => m.kind === "Issue")
      .filter((m) => {
        const at = new Date(m.actedAt).getTime();
        return !Number.isNaN(at) && at >= from && at <= to;
      })
      .sort((a, b) => String(b.actedAt).localeCompare(String(a.actedAt)));
  }, [moves, releaseWindow]);

  const releaseUnits = releases.reduce((s, m) => s + Math.abs(Number(m.quantity) || 0), 0);
  const releaseValue = releases.reduce(
    (s, m) => s + Math.abs(Number(m.value ?? Math.abs(Number(m.quantity) || 0) * Number(m.unitCost || 0))),
    0,
  );

  const releasesCsv = () =>
    toCsv([
      ["Date", "Part", "SKU", "Quantity", "Truck", "Released by", "Reference"],
      ...releases.map((m) => [
        String(m.actedAt).slice(0, 10),
        m.itemName,
        m.sku,
        String(Math.abs(Number(m.quantity) || 0)),
        m.truckReg,
        m.actedBy,
        m.reference,
      ]),
    ]);

  const periodLabel = () =>
    releaseRange === "week"
      ? "Last 7 days"
      : releaseRange === "month"
        ? releaseWindow.start.toLocaleDateString("en-GB", { month: "long", year: "numeric" })
        : `${releaseFrom || "start"} → ${releaseTo || "today"}`;

  const printReleases = () => {
    const win = window.open("", "_blank", "width=820,height=760");
    if (!win) {
      toast.error("The report could not be opened — allow pop-ups.");
      return;
    }
    const rows = releases
      .map(
        (m) =>
          `<tr><td>${String(m.actedAt).slice(0, 10)}</td><td>${m.itemName}<br><small>${m.sku}</small></td>` +
          `<td>${Math.abs(Number(m.quantity) || 0)}</td><td>${m.truckReg || "Store floor"}</td><td>${m.actedBy}</td></tr>`,
      )
      .join("");
    win.document.write(`<!doctype html><html><head><title>Items released — ${periodLabel()}</title>
      <style>body{font-family:system-ui,sans-serif;padding:32px;color:#1B2432}
      h1{font-size:20px;margin:0 0 2px}h2{font-size:12px;font-weight:400;color:#5C6470;margin:0 0 14px}
      table{width:100%;border-collapse:collapse;margin-top:12px}
      td,th{border:1px solid #E2E5E9;padding:8px;text-align:left;font-size:13px}th{background:#F7F8FA}
      small{color:#8E95A1}</style></head><body>
      <h1>Items released from store</h1><h2>${periodLabel()} · ${releases.length} line(s) · ${releaseUnits} unit(s) · ${formatNairaFull(releaseValue)}</h2>
      <table><tr><th>Date</th><th>Part</th><th>Qty</th><th>Truck</th><th>Released by</th></tr>${rows}</table>
      <p><small>Petroline Transport Ltd — FleetOpsX</small></p></body></html>`);
    win.document.close();
    win.focus();
    win.print();
  };

  const pageCount = Math.max(1, Math.ceil(filteredItems.length / LIST_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const pageRows = filteredItems.slice(currentPage * LIST_PAGE_SIZE, currentPage * LIST_PAGE_SIZE + LIST_PAGE_SIZE);

  /** The complete stock filter as the PRD export engine reads it. */
  const listingCsv = () =>
    toCsv([
      ["Part", "SKU", "Family", "Category", "Quantity", "Blended Cost", "Last Purchase", "Total Value", "Status"],
      ...filteredItems.map((i) => [
        i.name,
        i.sku,
        LISTING_TAB_LABEL[classOfItem(i)],
        i.category,
        String(i.stock),
        String(blendedOf(i)),
        String(lastBuyOf(i)),
        String(Number(i.stock) * Number(i.unitCost)),
        i.status,
      ]),
    ]);

  const listingXlsx = () => ({
    headers: [
      "Part",
      "SKU",
      "Family",
      "Category",
      "Quantity",
      "Blended Cost (\u20A6)",
      "Last Purchase (\u20A6)",
      "Total Value (\u20A6)",
      "Status",
    ],
    rows: filteredItems.map((i) => [
      i.name,
      i.sku,
      LISTING_TAB_LABEL[classOfItem(i)],
      i.category,
      i.stock,
      blendedOf(i),
      lastBuyOf(i),
      Number(i.stock) * Number(i.unitCost),
      i.status,
    ]),
    sheet: "Store Inventory Listing",
  });

  // A tab switch resets its filters and pages — each family stands alone.
  useEffect(() => {
    setCategory("");
    setStockLevel("all");
    setPage(0);
  }, [listTab, reqTab]);

  if (loading) {
    return (
      <div className="min-h-[60vh] bg-[#F1F2F4] p-[30px]">
        <FigmaLoadingState label="Loading store inventory…" />
      </div>
    );
  }

  /* The valuation strip both screens share — PRD §4's exact numbers above
     every read of the store. */
  /** Each pile's own icon and colour, so the strip reads at a glance. */
  const FAMILY_STYLE: Record<ShelfFamily, { tone: "green" | "orange" | "blue" | "slate"; icon: ReactNode }> = {
    parts: { tone: "blue", icon: <Package className="size-4" strokeWidth={2} /> },
    tyres: { tone: "slate", icon: <Truck className="size-4" strokeWidth={2} /> },
    lubricants: { tone: "orange", icon: <Droplet className="size-4" strokeWidth={2} /> },
    battery: { tone: "green", icon: <BatteryCharging className="size-4" strokeWidth={2} /> },
    rim: { tone: "slate", icon: <Disc3 className="size-4" strokeWidth={2} /> },
  };

  const tiles = [
    {
      label: "Total Store Valuation",
      value: formatNairaFull(metrics.total),
      caption: `Across ${metrics.lines} stock line${metrics.lines === 1 ? "" : "s"}`,
      tone: "green" as const,
      icon: <CircleDollarSign className="size-4" strokeWidth={2} />,
    },
    ...metrics.shelf.map((f) => ({
      label: SHELF_LABEL[f.family],
      value: formatNairaFull(f.value),
      caption: `${quantityWord(f.units)} units · ${f.lines} line${f.lines === 1 ? "" : "s"}`,
      tone: FAMILY_STYLE[f.family].tone,
      icon: FAMILY_STYLE[f.family].icon,
    })),
  ];

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:p-[30px] md:pb-[30px]">
      {view === "listing" ? (
        <div className="flex w-full items-center">
          <button
            type="button"
            onClick={() => setView("procurement")}
            className="grid size-9 place-items-center rounded text-[#1B2432] hover:bg-[#E4E6EA]"
            aria-label="Back to requests listing"
          >
            <ArrowLeft className="size-5" />
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
        {tiles.map((t) => (
          <MetricTile key={t.label} {...t} />
        ))}
      </div>

      {view === "procurement" ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex flex-col gap-[5px]">
              <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">Store Inventory</h2>
              <p className="text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
                What the yard holds — the valuation, every line on the shelf, and what left it.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setView("listing")}
              className="h-10 rounded border border-[#E2E5E9] bg-white px-4 text-[14px] font-medium tracking-[0.4px] text-[#8E95A1] hover:text-[#1B2432]"
            >
              View Inventory Listing
            </button>
          </div>

          {/* ---------- EVERY LINE IN THE STORE, SORTED THE WAY HE WORKS ---------- */}
          <div className="w-full rounded-xl border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E5E9] pb-4">
              <div className="flex items-center gap-3">
                <h3 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432]">All Store Items</h3>
                <span className="grid h-7 min-w-[28px] place-items-center rounded-[4px] bg-[#1B2432] px-2 text-[13px] font-bold text-white">
                  {shelfRows.length.toLocaleString("en-NG")}
                </span>
                <span className="text-[12.5px] text-[#5C6470]">{formatNairaFull(shelfValue)} on this view</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-full max-w-[260px]">
                  <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[#5C6470]" strokeWidth={1.5} />
                  <input
                    value={shelfQuery}
                    onChange={(e) => {
                      setShelfQuery(e.target.value);
                      setShelfPage(0);
                    }}
                    placeholder="Search part, SKU or category"
                    className="h-10 w-full rounded border border-[rgba(92,100,112,0.6)] bg-transparent pr-3 pl-10 text-[13.5px] text-[#141A1F] outline-none placeholder:text-[#5C6470]"
                  />
                </div>
                <select
                  value={shelfFamily}
                  onChange={(e) => {
                    setShelfFamily(e.target.value as typeof shelfFamily);
                    setShelfPage(0);
                  }}
                  aria-label="Filter by pile"
                  className="h-10 min-w-[150px] rounded-lg border border-[#E2E5E9] bg-white px-3 text-[13.5px] font-medium text-[#1B2432] outline-none"
                >
                  <option value="">All categories</option>
                  {SHELF_FAMILIES.map((f) => (
                    <option key={f} value={f}>
                      {SHELF_LABEL[f]}
                    </option>
                  ))}
                </select>
                <select
                  value={shelfSort}
                  onChange={(e) => {
                    setShelfSort(e.target.value as ShelfSort);
                    setShelfPage(0);
                  }}
                  aria-label="Sort the shelf"
                  className="h-10 min-w-[190px] rounded-lg border border-[#E2E5E9] bg-white px-3 text-[13.5px] font-medium text-[#1B2432] outline-none"
                >
                  {(Object.keys(SHELF_SORT_LABEL) as ShelfSort[]).map((k) => (
                    <option key={k} value={k}>
                      {SHELF_SORT_LABEL[k]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {shelfPageRows.length === 0 ? (
              <FigmaEmptyState
                title="No line matches"
                body="Nothing on the shelf matches this pile, search and sort. Clear the search to see the whole store."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[880px] border-collapse text-left">
                  <thead>
                    <tr className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#8E95A1]">
                      <th className="pb-2 pl-1">Part</th>
                      <th className="pb-2">Pile</th>
                      <th className="pb-2">Category</th>
                      <th className="pb-2 text-right">Qty</th>
                      <th
                        className="pb-2 text-right"
                        title="What the shelf is worth per unit — the blend a truck is charged"
                      >
                        Blended
                      </th>
                      <th
                        className="pb-2 text-right"
                        title="What the last delivery actually cost — what a new buy costs today"
                      >
                        Last buy
                      </th>
                      <th className="pb-2 text-right">Value</th>
                      <th className="pb-2 pr-1 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shelfPageRows.map((i) => (
                      <tr key={i.id} className="border-t border-[#EDEFF2] text-[13px] text-[#344256]">
                        <td className="py-2.5 pl-1">
                          <span className="font-semibold text-[#1B2432]">{i.sku}</span>
                          <span className="ml-2 text-[12.5px] text-[#5C6470]">{i.name}</span>
                        </td>
                        <td className="py-2.5">
                          <span className="rounded border border-[#D7DBE1] bg-[#F7F8FA] px-1.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-[0.4px] text-[#627084]">
                            {SHELF_LABEL[familyOfItem(i)]}
                          </span>
                        </td>
                        <td className="py-2.5 text-[#5C6470]">{i.category || "General"}</td>
                        <td className="py-2.5 text-right tabular-nums">{i.stock.toLocaleString("en-NG")}</td>
                        <td className="py-2.5 text-right tabular-nums">{formatNairaFull(blendedOf(i))}</td>
                        <td className={cn("py-2.5 text-right tabular-nums", lastBuyTone(i))}>
                          {lastBuyOf(i) > 0 ? formatNairaFull(lastBuyOf(i)) : "—"}
                        </td>
                        <td className="py-2.5 text-right font-medium tabular-nums text-[#1B2432]">
                          {formatNairaFull(Number(i.stock) * Number(i.unitCost))}
                        </td>
                        <td className="py-2.5 pr-1 text-right">
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 text-[10.5px] font-semibold",
                              i.status === "Out of Stock"
                                ? "bg-[#FFE9E6] text-[#ED351D]"
                                : i.status === "Low Stock"
                                  ? "bg-[#FFF4E0] text-[#B26A00]"
                                  : "bg-[#E8F6EC] text-[#127A45]",
                            )}
                          >
                            {i.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E5E9] pt-4">
              <span className="text-[13px] text-[#5C6470]">
                {shelfRows.length === 0 ? 0 : shelfCurrent * SHELF_PAGE_SIZE + 1} -{" "}
                {Math.min(shelfRows.length, shelfCurrent * SHELF_PAGE_SIZE + shelfPageRows.length)} of{" "}
                {shelfRows.length.toLocaleString("en-NG")}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={shelfCurrent === 0}
                  onClick={() => setShelfPage((p) => Math.max(0, p - 1))}
                  className="grid size-8 place-items-center rounded border border-[#627084] disabled:opacity-40"
                  aria-label="Previous page"
                >
                  <ChevronLeft className="size-[18px] text-[#627084]" />
                </button>
                <span className="text-[12.5px] text-[#5C6470]">
                  {shelfCurrent + 1} / {shelfPageCount}
                </span>
                <button
                  type="button"
                  disabled={shelfCurrent >= shelfPageCount - 1}
                  onClick={() => setShelfPage((p) => Math.min(shelfPageCount - 1, p + 1))}
                  className="grid size-8 place-items-center rounded border border-[#627084] disabled:opacity-40"
                  aria-label="Next page"
                >
                  <ChevronRight className="size-[18px] text-[#627084]" />
                </button>
                <ExportMenu
                  label="Export CSV"
                  rows={shelfRows.length}
                  title="All Store Items"
                  fileNameBase="store_items"
                  csv={shelfCsv}
                />
              </div>
            </div>
          </div>

          {/* ---------- WHAT LEFT THE SHELF, OVER THE PERIOD HE CHOOSES ---------- */}
          <div className="w-full rounded-xl border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E5E9] pb-4">
              <div className="flex flex-col gap-1">
                <h3 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432]">Items Released</h3>
                <p className="text-[12.5px] text-[#5C6470]">
                  {periodLabel()} · {releases.length} line{releases.length === 1 ? "" : "s"} ·{" "}
                  {releaseUnits.toLocaleString("en-NG")} unit{releaseUnits === 1 ? "" : "s"} ·{" "}
                  {formatNairaFull(releaseValue)}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex h-10 items-center rounded border border-[#E2E5E9] bg-[#F7F8FA] px-1">
                  {([
                    ["week", "Weekly"],
                    ["month", "Monthly"],
                    ["custom", "Custom"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setReleaseRange(key)}
                      className={cn(
                        "h-8 rounded px-3 text-[13px] font-medium",
                        releaseRange === key ? "bg-white text-[#1B2432] shadow-sm" : "text-[#8E95A1] hover:text-[#344256]",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {releaseRange === "custom" ? (
                  <>
                    <input
                      type="date"
                      value={releaseFrom}
                      onChange={(e) => setReleaseFrom(e.target.value)}
                      aria-label="Released from"
                      className="h-10 rounded border border-[#E2E5E9] px-2 text-[13px] text-[#1B2432] outline-none"
                    />
                    <input
                      type="date"
                      value={releaseTo}
                      onChange={(e) => setReleaseTo(e.target.value)}
                      aria-label="Released to"
                      className="h-10 rounded border border-[#E2E5E9] px-2 text-[13px] text-[#1B2432] outline-none"
                    />
                  </>
                ) : null}
                <button
                  type="button"
                  onClick={printReleases}
                  className="grid size-10 place-items-center rounded border border-[#E2E5E9] text-[#627084] hover:text-[#1B2432]"
                  aria-label="Print the release report"
                >
                  <Printer className="size-4" strokeWidth={1.75} />
                </button>
                <ExportMenu
                  label="Generate report"
                  rows={releases.length}
                  title="Items Released"
                  fileNameBase="items_released"
                  csv={releasesCsv}
                />
              </div>
            </div>

            {releases.length === 0 ? (
              <FigmaEmptyState
                title="Nothing left the shelf in this period"
                body="A release is written the moment the store hands a part over. Pick another week, month or date range."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left">
                  <thead>
                    <tr className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#8E95A1]">
                      <th className="pb-2 pl-1">Date</th>
                      <th className="pb-2">Part</th>
                      <th className="pb-2 text-right">Qty</th>
                      <th className="pb-2">Truck</th>
                      <th className="pb-2">Released by</th>
                      <th className="pb-2 pr-1">Reference</th>
                    </tr>
                  </thead>
                  <tbody>
                    {releases.slice(0, 200).map((m) => (
                      <tr key={m.id} className="border-t border-[#EDEFF2] text-[13px] text-[#344256]">
                        <td className="py-2 pl-1 whitespace-nowrap">{String(m.actedAt).slice(0, 10)}</td>
                        <td className="py-2">
                          <span className="font-semibold text-[#1B2432]">{m.sku}</span>
                          <span className="ml-2 text-[12.5px] text-[#5C6470]">{m.itemName}</span>
                        </td>
                        <td className="py-2 text-right tabular-nums">{Math.abs(Number(m.quantity) || 0)}</td>
                        <td className="py-2">{m.truckReg || "Store floor"}</td>
                        <td className="py-2">{m.actedBy}</td>
                        <td className="py-2 pr-1 text-[#8E95A1]">{m.reference}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {releases.length > 200 ? (
                  <p className="mt-3 text-[12px] text-[#8E95A1]">
                    Showing the newest 200 of {releases.length.toLocaleString("en-NG")} lines — the report file carries
                    all of them.
                  </p>
                ) : null}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="w-full rounded-xl border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E5E9] pb-4">
            <div className="flex items-center gap-3">
              <h3 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432]">Parts Inventory Listing</h3>
              <span className="grid h-7 min-w-[28px] place-items-center rounded-[4px] bg-[#ED351D] px-2 text-[13px] font-bold text-white">
                {listingItems.length}
              </span>
            </div>
            <div className="flex h-10 items-center rounded border border-[#E2E5E9] bg-[#F7F8FA] px-1">
              {(["parts", "lubricants", "tyres"] as Tab[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setListTab(t)}
                  className={cn(
                    "h-8 rounded px-3 text-[13px] font-medium",
                    listTab === t ? "bg-white text-[#1B2432] shadow-sm" : "text-[#8E95A1] hover:text-[#344256]",
                  )}
                >
                  {LISTING_TAB_LABEL[t]} ({listingCounts[t]})
                </button>
              ))}
            </div>
          </div>

          <div className="mb-5 flex max-w-fit gap-2">
            <select
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setPage(0);
              }}
              aria-label="All Categories"
              className="h-10 min-w-[180px] rounded-lg border border-[#E2E5E9] bg-white px-3 text-[14px] font-medium text-[#1B2432] outline-none"
            >
              <option value="">All Categories</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select
              value={stockLevel}
              onChange={(e) => {
                setStockLevel(e.target.value as typeof stockLevel);
                setPage(0);
              }}
              aria-label="All Stock Levels"
              className="h-10 min-w-[180px] rounded-lg border border-[#E2E5E9] bg-white px-3 text-[14px] font-medium text-[#1B2432] outline-none"
            >
              <option value="all">All Stock Levels</option>
              <option value="low">Low Stock Alert</option>
              <option value="normal">Normal Buffer</option>
              <option value="zero">Zero Stock</option>
            </select>
          </div>

          {pageRows.length === 0 ? (
            <FigmaEmptyState
              title={listingItems.length === 0 ? `No ${LISTING_TAB_LABEL[listTab].toLowerCase()} on the shelf` : "Nothing matches"}
              body={
                listingItems.length === 0
                  ? "Store intake lands here as tiles — imported ledgers and manual entries alike."
                  : "No line matches this family, category and stock level."
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {pageRows.map((item) => {
                const band = item.status === "Out of Stock" ? "Out of Stock" : item.status === "Low Stock" ? "Low Stock" : null;
                return (
                  <div
                    key={item.id}
                    className={cn(
                      "grid gap-3 rounded-xl border bg-white p-3 shadow-[0px_1px_3px_rgba(12,12,13,0.04)]",
                      band === "Out of Stock" ? "border-[#F3A69A]" : band === "Low Stock" ? "border-[#F8CE8C]" : "border-[#E2E5E9]",
                    )}
                  >
                    <div className="rounded-[8px] border border-[#E2E5E9] bg-[#F7F8FA] px-3 py-2.5">
                      <p className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-semibold tracking-[0.4px] text-[#1B2432]">{item.sku}</span>
                        <span className="rounded border border-[#D7DBE1] bg-white px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.4px] text-[#627084]">
                          {item.category || "General"}
                        </span>
                      </p>
                      <p className="mt-1 line-clamp-2 text-[12.5px] leading-4 text-[#5C6470]">{item.name}</p>
                    </div>
                    <div className="grid grid-cols-[1fr_auto] items-start gap-3 rounded-[8px] border border-[#E2E5E9] px-3 py-2.5">
                      <span className="flex flex-col gap-1">
                        <span className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">Unit Quantity</span>
                        <span
                          className={cn(
                            "w-fit rounded border bg-white px-2 py-0.5 text-[13px] font-semibold tabular-nums",
                            item.status === "Out of Stock"
                              ? "border-[#F3A69A] text-[#ED351D]"
                              : item.status === "Low Stock"
                                ? "border-[#F99E1F] text-[#B26A00]"
                                : "border-[#E2E5E9] text-[#1B2432]",
                          )}
                        >
                          {item.stock.toLocaleString("en-NG")}
                        </span>
                      </span>
                      <span className="flex flex-col items-end gap-1">
                        <span className="flex items-start gap-3">
                          <span className="flex flex-col items-end">
                            <span className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">
                              Blended
                            </span>
                            <span className="text-[13.5px] font-semibold text-[#1B2432]">
                              {formatNairaFull(blendedOf(item))}
                            </span>
                          </span>
                          <span className="flex flex-col items-end">
                            <span className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">
                              Last buy
                            </span>
                            <span className={cn("text-[13.5px] font-semibold", lastBuyTone(item))}>
                              {lastBuyOf(item) > 0 ? formatNairaFull(lastBuyOf(item)) : "—"}
                            </span>
                          </span>
                        </span>
                        {band ? (
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 text-[10px] font-semibold",
                              band === "Out of Stock" ? "bg-[#FFE9E6] text-[#ED351D]" : "bg-[#FFF4E0] text-[#B26A00]",
                            )}
                          >
                            {band}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E5E9] pt-4">
            <span className="text-[13px] text-[#5C6470]">
              {filteredItems.length === 0 ? 0 : currentPage * LIST_PAGE_SIZE + 1} -{" "}
              {Math.min(filteredItems.length, currentPage * LIST_PAGE_SIZE + pageRows.length)} of {filteredItems.length}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={currentPage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="grid size-8 place-items-center rounded border border-[#627084] disabled:opacity-40"
                aria-label="Previous page"
              >
                <ChevronLeft className="size-[18px] text-[#627084]" />
              </button>
              <button
                type="button"
                disabled={currentPage >= pageCount - 1}
                onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                className="grid size-8 place-items-center rounded border border-[#627084] disabled:opacity-40"
                aria-label="Next page"
              >
                <ChevronRight className="size-[18px] text-[#627084]" />
              </button>
              <ExportMenu
                label="Export CSV"
                rows={filteredItems.length}
                title="Parts Inventory Listing"
                fileNameBase="store_inventory_listing"
                csv={listingCsv}
                xlsx={listingXlsx}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
