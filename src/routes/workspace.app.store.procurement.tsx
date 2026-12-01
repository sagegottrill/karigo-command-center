import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { downloadCsvBlob } from "@/lib/fleetopsx/table-export";
import { poReference } from "@/lib/fleetopsx/display-ids";
import { RequestProcurementModal } from "@/components/fleetopsx/store-request-procurement";
import {
  CardShell,
  CountBadge,
  Dropdown,
  PagerFooter,
  SearchField,
  FAMILY_OPTIONS,
  StatusPill,
  StorePageShell,
  familyFromOption,
  familyOfPo,
  csvOf,
  dateOf,
} from "@/components/fleetopsx/store-portal";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import {
  authService,
  formatNairaFull,
  inventoryService,
  procurementService,
} from "@/lib/fleetopsx/services";
import type { InventoryItem, ProcurementRequest } from "@/lib/fleetopsx/types";

export const Route = createFileRoute("/workspace/app/store/procurement")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = [
      "Parts & Store",
      "Parts and Store",
      "Procurement",
      "Procurement Officer",
      "Procurement Manager",
      "Procurement Clerk",
      "Head of Procurement",
      "Purchasing Officer",
      "Buyer",
      "Inventory",
      "Transport Manager",
      "Platform Admin",
    ];
    if (!authService.getRoles().some((r: string) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  component: ProcurementRequestsPage,
});

const PAGE_SIZE = 9;

/** A PO row plus the fields the kind filter needs. */
type PoRow = ProcurementRequest & { kind?: string };

/** The shape one details row of a card carries. */
interface PoLine {
  name: string;
  sku: string;
  quantity: number;
  price: number | null;
}

/** Money roles — the same nine titles the API treats as cost-visible. */
const COST_ROLES = [
  "Transport Manager",
  "Platform Admin",
  "Procurement",
  "Procurement Officer",
  "Procurement Manager",
  "Procurement Clerk",
  "Head of Procurement",
  "Purchasing Officer",
  "Buyer",
];
const seesCost = () => authService.getRoles().some((r: string) => COST_ROLES.includes(r));

function pillFor(status: string): { label: string; tone: "amber" | "green" | "red" | "blue" } {
  switch (status) {
    // "Requested" is the buying desk's desk, not the Transport Manager's: the
    // request is with Procurement until they approve it and send it up.
    case "Requested":
    case "Draft":
      return { label: "With Procurement", tone: "amber" };
    case "Sourcing":
      return { label: "With Procurement · sourcing", tone: "amber" };
    case "Awaiting TM Approval":
      return { label: "With Transport Manager", tone: "amber" };
    case "Approved":
      return { label: "Approved — Procurement buying", tone: "green" };
    case "Awaiting Receipt Approval":
      return { label: "Delivery — receipt to confirm", tone: "amber" };
    case "Queried":
      return { label: "Queried — see the note", tone: "red" };
    case "Rejected":
      return { label: "Declined by Procurement", tone: "red" };
    case "Procured":
      return { label: "Delivered · Stocked", tone: "blue" };
    default:
      return { label: status, tone: "amber" };
  }
}

function ProcurementRequestsPage() {
  const [pos, setPos] = useState<PoRow[]>([]);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [familyOption, setFamilyOption] = useState(FAMILY_OPTIONS[0] ?? "All Categories");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [raiseOpen, setRaiseOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      try {
        const [poRes, itemRows] = await Promise.all([
          procurementService.list(),
          inventoryService.list().catch(() => [] as InventoryItem[]),
        ]);
        if (!alive) return;
        const rows = (
          Array.isArray(poRes) ? poRes : ((poRes as { data?: unknown[] })?.data ?? [])
        ) as PoRow[];
        // Fuel-tank restocks bill under the Lubricant module's own desk — the
        // store's request ledger carries the parts buys.
        setPos(rows.filter((r) => r.kind !== "Fuel"));
        setItems(itemRows);
      } catch {
        if (alive) toast.error("Could not reach the procurement ledger. Retry in a moment.");
        if (alive) setPos([]);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Real-time store sync (PRD §4): the moment Procurement books a receipt, the
  // shelf numbers here update — no manual reload, no stale count on the floor.
  useEffect(() => {
    const refresh = async () => {
      try {
        const [poRes, itemRows] = await Promise.all([
          procurementService.list(),
          inventoryService.list(),
        ]);
        const rows = (
          Array.isArray(poRes) ? poRes : ((poRes as { data?: unknown[] })?.data ?? [])
        ) as PoRow[];
        setPos(rows.filter((r) => r.kind !== "Fuel"));
        setItems(itemRows);
      } catch {
        // Keep the last good view; the next tick tries again.
      }
    };
    const timer = window.setInterval(() => void refresh(), 20_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  const optionFamily = familyFromOption(familyOption);
  const familyPos = useMemo(
    () => (optionFamily ? pos.filter((po) => familyOfPo(po, items) === optionFamily) : pos),
    [pos, items, optionFamily],
  );

  /**
   * ONE REQUEST, ONE CARD (owner word, 25 Nov 2026).
   *
   * A truck's battery, brake pads, oil and grease are raised together and share
   * a buying reference (PO-xxxxx), so they are read together: one card listing
   * every item, not four cards the store has to piece back into one job. A
   * legacy single-row request keeps its own card — its linked reference is the
   * shelf SKU, which two different buys of the same part would share.
   */
  const requestsOf = useMemo(() => {
    const groups: Array<{ key: string; po: PoRow; rows: PoRow[] }> = [];
    const at = new Map<string, number>();
    for (const po of familyPos) {
      const ref = String(po.linkedId ?? "").trim();
      if (!ref.startsWith("PO-")) {
        groups.push({ key: po.id, po, rows: [po] });
        continue;
      }
      const seen = at.get(ref);
      if (seen === undefined) {
        at.set(ref, groups.length);
        groups.push({ key: ref, po, rows: [po] });
      } else {
        groups[seen]?.rows.push(po);
      }
    }
    return groups;
  }, [familyPos]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return requestsOf;
    return requestsOf.filter((g) =>
      [
        poReference(g.po),
        g.po.truckReg ?? "",
        g.po.vendor ?? "",
        g.po.requestedBy ?? "",
        g.po.note ?? "",
        dateOf(g.po.date),
        ...g.rows.flatMap((r) => [r.partName, r.sku ?? "", r.decisionNote ?? ""]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [requestsOf, query]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  const linesOf = (po: PoRow): PoLine[] => {
    // The PO names its SKU or store line — resolve the shelf row for the
    // exact identity the card shows (sku bold, name beneath).
    const name = (po.partName ?? "").trim().toLowerCase();
    let item = items.find((i) => i.sku && i.sku.toLowerCase() === name);
    if (!item) item = items.find((i) => i.name.trim().toLowerCase() === name);
    const label = item ? item.sku : po.partName;
    const labelName = item ? item.name : "";
    // Cost is masked from the storehouse (PRD §6): when the desk's price is not
    // on this session's copy of the PO, the card says so rather than showing a
    // misleading ₦0 for a part that was plainly paid for.
    // A stripped payload leaves the shelf cost absent, but a mapped service can
    // still hand back 0 — and ₦0 reads as "this part was free" when the truth is
    // "you are not shown the money". Only a positive figure is a real price; a
    // zero or missing one stays masked.
    const shelfUnit = Number(item?.unitCost);
    const unit = po.unitPrice ?? (Number.isFinite(shelfUnit) && shelfUnit > 0 ? shelfUnit : null);
    const qty = Number(po.quantity ?? 0) || 0;
    return [{ name: labelName || label, sku: label, quantity: qty, price: unit == null ? null : unit * qty }];
  };

  const exportCsv = () => {
    const rows: string[][] = [
      [
        "Request Date",
        "Reference",
        "Family",
        "Part Number",
        "Part Name",
        "Requested By",
        "Quantity",
        "Total Price",
        "Status",
        "Vendor",
        "Procurement Note",
        "Truck",
      ],
      // One line of the sheet per ITEM, all of them under the same reference —
      // a four-item request reads as four rows of one buy.
      ...filtered.flatMap((g) =>
        g.rows.flatMap(linesOf).map((l) => [
          dateOf(g.po.date),
          poReference(g.po),
          familyOption,
          l.sku,
          l.name,
          g.po.requestedBy ?? "",
          String(l.quantity),
          l.price == null ? "" : String(l.price),
          g.po.status,
          g.po.vendor ?? "",
          g.po.note ?? "",
          g.po.truckReg ?? "",
        ]),
      ),
    ];
    downloadCsvBlob(csvOf(rows), `procurement-requests-${familyOption}`);
  };

  const markProcured = async (po: PoRow) => {
    try {
      await procurementService.markProcured(po.id);
      toast.success("Delivery received — mark the shelf restock from the Store Inventory card.");
      const refreshed = (await procurementService.list()) as PoRow[];
      const rows = (
        Array.isArray(refreshed) ? refreshed : ((refreshed as { data?: unknown[] })?.data ?? [])
      ) as PoRow[];
      setPos(rows.filter((r) => r.kind !== "Fuel"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not mark it procured.");
    }
  };

  return (
    <>
      <StorePageShell
        title="Procurement Order"
        subtitle="What the store asked Procurement to buy — approved there first, then authorised by the Transport Manager."
        actions={
          <button
            type="button"
            onClick={() => setRaiseOpen(true)}
            className="h-[40px] rounded-[8px] bg-[#1B2432] px-4 text-[13.5px] font-medium text-white hover:bg-[#2A3849]"
          >
            Request Procurement
          </button>
        }
      >
        <CardShell className="px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h2 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Procurement Requests
              </h2>
              <CountBadge value={filtered.length} />
            </div>
            <div className="flex flex-1 flex-wrap items-center justify-end gap-3">
              <Dropdown
                value={familyOption}
                options={FAMILY_OPTIONS}
                onChange={setFamilyOption}
                className="w-[168px]"
                align="right"
              />
              <SearchField value={query} onChange={setQuery} />
            </div>
          </div>

          {loading ? (
            <FigmaLoadingState label="Loading the buys…" />
          ) : filtered.length === 0 ? (
            <div className="py-10">
              <FigmaEmptyState
                title="No procurement request on this family"
                body="Raise the first buy with Request Procurement — name the truck, add every item it needs, and send one request. Procurement approves it, then the Transport Manager authorises the spend."
              />
            </div>
          ) : (
            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {pageRows.map((group) => (
                <PoCard
                  key={group.key}
                  po={group.po}
                  rows={group.rows}
                  lines={group.rows.flatMap(linesOf)}
                  onProcured={() => markProcured(group.po)}
                />
              ))}
            </div>
          )}

          {!loading && filtered.length > 0 && (
            <div className="mt-4 -mx-5">
              <PagerFooter
                shownFrom={safePage * PAGE_SIZE + 1}
                shownTo={Math.min(filtered.length, (safePage + 1) * PAGE_SIZE)}
                total={filtered.length}
                page={safePage}
                pageCount={pageCount}
                onPage={setPage}
                onExport={exportCsv}
                exportLabel="Export"
              />
            </div>
          )}
        </CardShell>
      </StorePageShell>

      {raiseOpen && (
        <RequestProcurementModal
          items={items}
          onClose={() => setRaiseOpen(false)}
          onDone={async () => {
            setRaiseOpen(false);
            toast.success("The buy is on its sheet below.");
            const refreshed = (await procurementService.list()) as PoRow[];
            const rows = (
              Array.isArray(refreshed)
                ? refreshed
                : ((refreshed as { data?: unknown[] })?.data ?? [])
            ) as PoRow[];
            setPos(rows.filter((r) => r.kind !== "Fuel"));
          }}
        />
      )}
    </>
  );
}

function PoCard({
  po,
  rows,
  lines,
  onProcured,
}: {
  po: PoRow;
  /** Every line of the request — a multi-item buy is one card. */
  rows: PoRow[];
  lines: PoLine[];
  onProcured: () => Promise<void>;
}) {
  const pill = pillFor(po.status);
  const [busy, setBusy] = useState(false);
  const [unitDraft, setUnitDraft] = useState<string | null>(null);
  const [savingUnit, setSavingUnit] = useState(false);
  const actionOpen = rows.some((r) => r.status === "Requested" || r.status === "Sourcing");
  // The agreed unit price lives on the PO, not on the shelf: a buy of one part
  // can be negotiated at a different figure than the last delivery left behind.
  const saveUnitPrice = async () => {
    const next = Number(unitDraft);
    if (!Number.isFinite(next) || next < 0) {
      toast.error("Enter the unit price, e.g. 1750.");
      return;
    }
    setSavingUnit(true);
    try {
      await procurementService.update(po.id, { unitPrice: next });
      await onProcured();
      toast.success("Unit price saved.");
      setUnitDraft(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The price did not save.");
    } finally {
      setSavingUnit(false);
    }
  };
  return (
    <div className="flex flex-col rounded-[12px] border border-[#E2E5E9] bg-white p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12.5px] font-semibold tracking-[0.4px] text-[#1B2432]">
          {dateOf(po.date)} • {poReference(po)}
        </p>
        <div className="flex items-center gap-1.5">
          <StatusPill label={pill.label} tone={pill.tone} />
          {actionOpen && (
            // The store raises the buy; the buying desk receives it. A part PO
            // cannot be closed from here — the server refuses it, because
            // closing without receiving would skip stock, cost and paperwork.
            <span
              title="The buying desk receives the delivery and books the stock"
              className="rounded-[6px] border border-[#E2E5E9] px-2 py-1 text-[11.5px] font-medium text-[#8A94A3]"
            >
              Awaiting buying desk
            </span>
          )}
        </div>
      </div>
      <p className="mt-1 text-[12px] text-[#5C6470]">
        Requested by:&nbsp;
        <span className="font-medium text-[#1B2432]">{po.requestedBy || "Store desk"}</span>
        {po.truckReg ? (
          <span className="ml-2 font-medium text-[#1B2432]">· {po.truckReg}</span>
        ) : null}
        {rows.length > 1 ? (
          <span className="ml-2 text-[#8A94A3]">· {rows.length} items</span>
        ) : null}
      </p>

      {/* WHY IT WAS DECLINED — the store used to be left guessing. */}
      {po.decisionNote && ["Rejected", "Queried"].includes(po.status) ? (
        <div className="mt-2 rounded-[8px] border border-[#F3D6D6] bg-[#FDECEC] px-3 py-2">
          <p className="text-[12px] font-semibold text-[#B42318]">
            {po.status === "Rejected" ? "Declined by Procurement:" : "Queried — check with Procurement:"}
          </p>
          <p className="mt-0.5 text-[12px] leading-[16px] text-[#7A1D14]">{po.decisionNote}</p>
        </div>
      ) : null}

      {po.note && (
        <div className="mt-2 rounded-[8px] bg-[#F7F8FA] px-3 py-2">
          <p className="text-[12px] font-semibold text-[#1B2432]">Procurement note:</p>
          <p className="mt-0.5 line-clamp-3 text-[12px] leading-[16px] text-[#5C6470]">{po.note}</p>
        </div>
      )}

      <div className="mt-2 flex-1 overflow-hidden rounded-[8px] border border-[#EFF1F4]">
        <div className="flex items-center justify-between bg-[#F7F8FA] px-3 py-1.5 text-[11.5px] font-medium text-[#5C6470]">
          <span>Parts details</span>
          <span className="flex-1 pl-4 text-right">Quantity&nbsp;&nbsp;&nbsp;&nbsp;Price</span>
        </div>
        {lines.map((l, idx) => (
          <div key={idx} className="border-t border-[#EFF1F4] px-3 py-1.5">
            <p className="text-[12px] font-semibold text-[#1B2432]">{l.sku}</p>
            <div className="mt-1 flex items-center justify-between">
              <p className="line-clamp-2 pr-3 text-[11px] text-[#5C6470]">{l.name}</p>
              <div className="flex shrink-0 items-center gap-4">
                <span className="grid h-[24px] min-w-[26px] place-items-center rounded-[6px] border border-[#E2E5E9] px-1.5 text-[11.5px] font-semibold text-[#1B2432]">
                  {l.quantity.toLocaleString("en-NG")}
                </span>
                <span className="text-[11.5px] font-semibold text-[#1B2432]">
                  {l.price == null ? "—" : formatNairaFull(l.price)}
                </span>
              </div>
            </div>
          </div>
        ))}
      </div>
      {seesCost() && (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-[8px] bg-[#F7F8FA] px-3 py-2">
          <span className="text-[12px] font-medium text-[#5C6470]">Unit cost</span>
          {unitDraft === null ? (
            <button
              type="button"
              onClick={() => setUnitDraft(po.unitPrice != null ? String(po.unitPrice) : "")}
              className="rounded-[6px] border border-[#E2E5E9] bg-white px-2 py-1 text-[12px] font-semibold text-[#1B2432] hover:bg-[#F2F4F7]"
              title={po.unitPrice != null ? "Edit the agreed unit price" : "No price agreed on this PO yet"}
            >
              {po.unitPrice != null ? formatNairaFull(po.unitPrice) : "Set price"}
            </button>
          ) : (
            <span className="flex items-center gap-1.5">
              <input
                autoFocus
                inputMode="decimal"
                value={unitDraft}
                onChange={(e) => setUnitDraft(e.target.value)}
                placeholder="Price per unit"
                className="w-[120px] rounded-[6px] border border-[#C9CFD8] bg-white px-2 py-1 text-[12px] text-[#1B2432] outline-none focus:border-[#E2573B]"
              />
              <button
                type="button"
                disabled={savingUnit}
                onClick={saveUnitPrice}
                className="rounded-[6px] bg-[#E2573B] px-2 py-1 text-[12px] font-semibold text-white disabled:opacity-60"
              >
                {savingUnit ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => setUnitDraft(null)}
                className="rounded-[6px] border border-[#E2E5E9] bg-white px-2 py-1 text-[12px] text-[#5C6470]"
              >
                Cancel
              </button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
