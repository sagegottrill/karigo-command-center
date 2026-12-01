import { createFileRoute, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Download, FileText, Plus, Trash2, X } from "lucide-react";
import { fetchApi } from "@/lib/fleetopsx/apiClient";
import { authService } from "@/lib/fleetopsx/services";
import { formatBytes, prepareDocument } from "@/lib/fleetopsx/scan-document";
import { poReference } from "@/lib/fleetopsx/display-ids";
import { lastAskedBy, rememberAskedBy } from "@/lib/fleetopsx/asked-by";

/**
 * PROCUREMENT — the buying desk (PRD, Nov 2026).
 *
 * One inbox for every desk's request (Store, Engineering, TM), the low-stock
 * alerts that raise their own PO, the receipt that lands stock at a weighted
 * average cost and pings the requester, the vendor directory with each part's
 * price trail, and the proof-of-purchase documents tied to the PO they paid for.
 */

type Tab = "Inbox" | "History" | "Low stock" | "Restock" | "Vendors" | "Price history" | "Documents";

/** A restock ask, as the approving queue reads it. */
type RestockAsk = {
  id: string;
  sku: string;
  itemName: string;
  quantity: number;
  unitPrice?: number | null;
  note?: string | null;
  status: string;
  requestedBy: string;
  decidedBy?: string | null;
  decidedAt?: string | null;
  decisionNote?: string | null;
  appliedQty?: number | null;
  createdAt: string;
  currentStock?: number | null;
  reorderLevel?: number | null;
  onShelf?: boolean;
};

type Po = {
  id: string;
  partName: string;
  quantity: number;
  linkedId: string;
  kind?: string | null;
  unitPrice?: number | null;
  vendor?: string | null;
  requestedBy?: string | null;
  note?: string | null;
  status: string;
  date: string;
  source?: string | null;
  sku?: string | null;
  category?: string | null;
  itemId?: string | null;
  receivedQty?: number | null;
  receivedUnitCost?: number | null;
  receivedAt?: string | null;
  receivedBy?: string | null;
  // The decision trail — every one of these is written by the API and was
  // never shown anywhere, so an approved PO left the desk with no record.
  submittedAt?: string | null;
  submittedBy?: string | null;
  approvedAt?: string | null;
  approvedBy?: string | null;
  decisionNote?: string | null;
  updatedAt?: string | null;
};
type Item = { id: string; sku: string; name: string; category: string; stock: number; reorderLevel: number; unitCost?: number; status: string };
type Vendor = { id: string; name: string; contactName?: string | null; phone?: string | null; email?: string | null; location?: string | null; notes?: string | null; status?: string };
type Doc = { id: string; procurementId?: string | null; kind: string; fileName: string; mimeType: string; size: number; vendor?: string | null; uploadedBy?: string | null; createdAt: string };
type Purchase = { id: string; sku: string; itemName: string; vendor?: string | null; unitCost?: number | null; quantity: number; value?: number | null; actedAt: string; reference?: string | null };
type Upload = {
  kind: string;
  fileName: string;
  mimeType: string;
  dataUrl: string;
  /** What this attachment costs storage after shrinking. */
  bytes?: number;
  /** What it arrived as, when the browser shrank it. */
  originalBytes?: number;
};

const ROLES = [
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
const SOURCES = ["Store", "Engineering", "TM", "Procurement"];
const STATUSES = [
  "All",
  "Requested",
  "Sourcing",
  "Awaiting TM Approval",
  "Approved",
  "Queried",
  "Procured",
  "Rejected",
];

export const Route = createFileRoute("/workspace/app/procurement/")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    if (!authService.getRoles().some((r) => ROLES.includes(r))) throw redirect({ to: "/workspace/app" });
  },
  component: ProcurementPage,
});

/** A PO's name on screen: its reference, or a short code when the row only
 *  carries the API's uuid (engineering-raised buys store one). */
const poCode = poReference;

const money = (n?: number | null) =>
  n === null || n === undefined || Number.isNaN(Number(n)) ? "—" : "₦" + Number(n).toLocaleString("en-NG", { maximumFractionDigits: 0 });
/* Date and time together — a buyer chasing a PO needs to know when it was asked
 * for, not just which day. Invalid values read "—" instead of "Invalid Date". */
const when = (d?: string | null) => {
  if (!d) return "—";
  const at = new Date(d);
  if (Number.isNaN(at.getTime())) return "—";
  const date = at.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  const hh = String(at.getHours()).padStart(2, "0");
  const mm = String(at.getMinutes()).padStart(2, "0");
  return `${date} · ${hh}:${mm}`;
};
const sourceTone: Record<string, string> = {
  Store: "bg-[#EAF2FF] text-[#1D5FD0]",
  Engineering: "bg-[#FFF1E6] text-[#B25A00]",
  TM: "bg-[#F1EBFF] text-[#5B2EC4]",
  Procurement: "bg-[#E9F7EF] text-[#127A45]",
};
const statusTone = (s: string) =>
  s === "Procured" || s === "Approved" ? "bg-[#E9F7EF] text-[#127A45]"
  : s === "Rejected" || s === "Queried" ? "bg-[#FDECEC] text-[#B42318]"
  : s === "Sourcing" || s === "Awaiting TM Approval" || s === "Awaiting Receipt Approval" ? "bg-[#FFF7E6] text-[#8A5A00]"
  : "bg-[#EEF2F7] text-[#41556B]";

function ProcurementPage() {
  const [tab, setTab] = useState<Tab>("Inbox");
  const [requests, setRequests] = useState<Po[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [restocks, setRestocks] = useState<RestockAsk[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [loading, setLoading] = useState(true);
  const [receiving, setReceiving] = useState<Po | null>(null);
  const [vendorDraft, setVendorDraft] = useState<Vendor | "new" | null>(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("All");
  // PRD §2: the inbox is multi-channel — Store, Engineering, TM and the desk's
  // own reorders, picked apart by the desk that asked.
  const [channel, setChannel] = useState("All");
  const [raising, setRaising] = useState(false);
  /** The PO being sent to the Transport Manager for the spend. */
  const [submittingPo, setSubmittingPo] = useState<Po | null>(null);
  const [filingDoc, setFilingDoc] = useState(false);
  /** The received PO whose paid price is being restated. */
  const [correcting, setCorrecting] = useState<Po | null>(null);

  // Each feed stands on its own: a single endpoint being down must not blank
  // the whole desk, so every tab keeps whatever did arrive.
  const load = useCallback(async () => {
    const [po, inv, ven, doc, price, asks] = await Promise.allSettled([
      fetchApi<Po[]>("/procurement"),
      fetchApi<Item[]>("/inventory"),
      fetchApi<Vendor[]>("/vendors"),
      fetchApi<Doc[]>("/procurement/documents"),
      fetchApi<Purchase[]>("/vendors/price-history"),
      fetchApi<RestockAsk[]>("/restock-requests"),
    ]);
    const rows = <T,>(r: PromiseSettledResult<T[]>): T[] =>
      r.status === "fulfilled" && Array.isArray(r.value) ? r.value : [];
    setRequests(rows(po));
    setItems(rows(inv));
    setVendors(rows(ven));
    setDocs(rows(doc));
    setPurchases(rows(price));
    setRestocks(rows(asks));
    const failed = [po, inv, ven, doc, price].find((r) => r.status === "rejected");
    if (failed) {
      const why = failed.status === "rejected" ? failed.reason : null;
      toast.error(why instanceof Error ? why.message : "Part of the desk did not load — retry in a moment.");
    }
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  // A live inbox (PRD §2): another desk's request, a receipt and the resulting
  // shelf numbers appear without anyone pressing reload.
  useEffect(() => {
    const timer = window.setInterval(() => void load(), 20_000);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [load]);

  /**
   * ONE SET OF NUMBERS FOR ONE DESK (owner report, 25 Nov 2026: "Inbox 5 but I am
   * seeing only 2").
   *
   * The tab counted every open request while the table drew only this seat's
   * work, so the badge promised rows that were never going to appear. The count
   * and the list now come from the same set — what this reader can act on — and
   * the rest is stated plainly in the strip above the table instead of being
   * hidden inside a number.
   */
  const canDecideHere = authService
    .getRoles()
    .some((r: string) => r === "Transport Manager" || r === "Platform Admin");
  const openAll = useMemo(
    () => requests.filter((r) => !["Procured", "Rejected"].includes(r.status)),
    [requests],
  );
  const seatRows = useMemo(
    () =>
      requests.filter((r) => {
        // The buying desk works the whole ledger; the other seats do not.
        if (!canDecideHere) return true;
        // His own buys (a fuel restock he raised) stay in his view: he wrote them.
        if ((r.source || "Store") === "TM") return true;
        return ["Awaiting TM Approval", "Awaiting Receipt Approval"].includes(r.status);
      }),
    [requests, canDecideHere],
  );
  const open = useMemo(
    () => seatRows.filter((r) => !["Procured", "Rejected"].includes(r.status)),
    [seatRows],
  );
  /** Open, but not this seat's: still with Procurement, approving or buying. */
  const buyingDeskHeld = useMemo(() => {
    const mine = new Set(seatRows.map((r) => r.id));
    return openAll.filter((r) => !mine.has(r.id));
  }, [openAll, seatRows]);
  const lowStock = useMemo(() => items.filter((i) => i.stock <= i.reorderLevel), [items]);
  const search = q.trim().toLowerCase();
  const channelCount = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of open) {
      const key = r.source || "Store";
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  }, [open]);
  // A PO raised off a shelf line used to carry only its SKU, so the board
  // printed "SP0270" twice and the desk could not tell what was being bought.
  // The shelf book names those rows; anything the book does not know keeps the
  // name it arrived with.
  const shelfNames = useMemo(
    () => Object.fromEntries(items.map((i) => [String(i.sku || "").trim().toLowerCase(), i.name])),
    [items],
  );
  const inbox = useMemo(
    () => seatRows.filter((r) => {
      if (channel !== "All" && (r.source || "Store") !== channel) return false;
      if (status !== "All" && r.status !== status) return false;
      if (!search) return true;
      const named = shelfNames[String(r.sku || r.partName || "").trim().toLowerCase()] || "";
      return [r.partName, named, r.linkedId, r.requestedBy, r.vendor, r.source, r.sku].some((v) => String(v ?? "").toLowerCase().includes(search));
    }),
    [seatRows, channel, status, search, shelfNames],
  );
  /**
   * WHAT WAS DECIDED, AND WHEN (owner report, 25 Nov 2026: "he approved
   * something and it vanished — no way to track").
   *
   * The inbox is a work queue: a PO leaves it the moment it is approved, which
   * is right for working and wrong for remembering. Every request carries its
   * own stamps (asked, sent to the TM, approved by whom and when, received), so
   * the trail is simply the rows that have one — every desk's, for every seat.
   */
  const decidedRows = useMemo(() => {
    const stamp = (r: Po) =>
      new Date(r.receivedAt || r.approvedAt || r.updatedAt || r.date || 0).getTime();
    return requests
      .filter(
        (r) =>
          Boolean(r.approvedAt) ||
          ["Procured", "Rejected", "Queried"].includes(String(r.status)),
      )
      .sort((a, b) => stamp(b) - stamp(a));
  }, [requests]);
  const historySearch = q.trim().toLowerCase();
  const historyRows = useMemo(
    () =>
      decidedRows.filter((r) => {
        if (status !== "All" && r.status !== status) return false;
        if (!historySearch) return true;
        const named = shelfNames[String(r.sku || r.partName || "").trim().toLowerCase()] || "";
        return [r.partName, named, r.linkedId, r.requestedBy, r.vendor, r.source, r.sku, r.approvedBy, r.decisionNote]
          .some((v) => String(v ?? "").toLowerCase().includes(historySearch));
      }),
    [decidedRows, status, historySearch, shelfNames],
  );
  const priceRows = useMemo(
    () => purchases.filter((p) => !search || [p.itemName, p.sku, p.vendor, p.reference].some((v) => String(v ?? "").toLowerCase().includes(search))),
    [purchases, search],
  );

  const advance = async (po: Po, next: string) => {
    try {
      await fetchApi(`/procurement/${po.id}`, { method: "PATCH", body: JSON.stringify({ status: next }) });
      toast.success(`${po.partName} → ${next}`);
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Could not update that request.");
    }
  };

  const raiseFromShelf = async (item: Item) => {
    try {
      await fetchApi("/procurement", {
        method: "POST",
        body: JSON.stringify({
          partName: item.name,
          quantity: Math.max(item.reorderLevel * 2 - item.stock, 1),
          linkedId: item.sku,
          kind: "Part",
          sku: item.sku,
          category: item.category,
          source: "Procurement",
          requestedBy: "Procurement (low stock)",
          note: `${item.name} is at ${item.stock} on the shelf — reorder level ${item.reorderLevel}.`,
        }),
      });
      toast.success(`PO raised for ${item.name}.`);
      setTab("Inbox");
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Could not raise that PO.");
    }
  };

  const openDoc = async (id: string) => {
    try {
      const doc = await fetchApi<Doc & { dataUrl: string }>(`/procurement/documents/${id}`);
      const a = document.createElement("a");
      a.href = doc.dataUrl;
      a.download = doc.fileName;
      a.click();
    } catch (e: any) {
      toast.error(e?.message || "Could not open that document.");
    }
  };

  const exportPrices = () => {
    const rows = [
      ["Part", "SKU", "Vendor", "Quantity", "Unit cost", "Total", "Date", "Reference"],
      ...priceRows.map((p) => [p.itemName, p.sku, p.vendor || "", p.quantity, p.unitCost ?? "", p.value ?? "", when(p.actedAt), p.reference || ""]),
    ];
    const csv = rows.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "procurement-price-history.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  /**
   * WHO SIGNS THE SPEND. The Transport Manager (or Platform Admin) approves a
   * PO here on the buying desk — the same rule the API's decision endpoint
   * enforces — so a purchase cannot reach stock without his yes.
   */
  const canDecidePo = canDecideHere;

  /**
   * TWO DECISIONS WEAR ONE BUTTON (owner word, 19 Nov 2026).
   *
   * The buying desk books the receipt and the stock waits on the TM's word: a
   * held receipt is decided through `/receipt-decision`, not `/decision`, and
   * the two rows ask different questions when he rejects one — a receipt is
   * rejected for a wrong COUNT or PRICE, a purchase for a wrong VENDOR or PART.
   * The button that opens this call says "Confirm receipt" on a held receipt.
   */
  const decidePo = async (po: Po, approve: boolean) => {
    const onReceipt = po.status === "Awaiting Receipt Approval";
    let note = "";
    if (!approve) {
      note = (
        window.prompt(
          onReceipt
            ? `Reject the receipt for ${poCode(po)} — what is wrong with the count or the price?`
            : `Send ${poCode(po)} back to Procurement — what must change (cheaper vendor, wrong part)?`,
          "",
        ) ?? ""
      ).trim();
      if (!note) return;
    }
    try {
      await fetchApi(
        onReceipt ? `/procurement/${po.id}/receipt-decision` : `/procurement/${po.id}/decision`,
        {
          method: "POST",
          // The receipt endpoint reads `reason`; the PO endpoint reads `note`.
          body: JSON.stringify({ approve, note, reason: note }),
        },
      );
      toast.success(
        onReceipt
          ? approve
            ? `${poCode(po)} receipt confirmed — now in stock.`
            : `${poCode(po)} receipt rejected and sent back to Procurement.`
          : approve
            ? `${poCode(po)} approved — Procurement may buy it.`
            : `${poCode(po)} queried and sent back to Procurement.`,
      );
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Could not save that decision.");
    }
  };

  /**
   * PROCUREMENT'S REVIEW IS ITS OWN ACTION (owner word, 25 Nov 2026).
   *
   * The desk had one forward button, "Send to TM", which refused to move until
   * a vendor and a quoted price were typed — so a request the buyer could not
   * price yet just sat there, and the fallback was a rejection with no reason.
   * Approve sends the request (and every line of it) to the Transport Manager
   * with the budgeted figure; Reject asks why and the store reads it.
   */
  const reviewPo = async (po: Po, approve: boolean) => {
    let note = "";
    if (!approve) {
      note = (
        window.prompt(
          `Reject ${poCode(po)} — why? The store reads this reason on its own card.`,
          "",
        ) ?? ""
      ).trim();
      if (!note) return;
    }
    try {
      await fetchApi(`/procurement/${po.id}/review`, {
        method: "POST",
        body: JSON.stringify({ approve, note }),
      });
      toast.success(
        approve
          ? `${poCode(po)} approved — now with the Transport Manager.`
          : `${poCode(po)} rejected — the store has the reason.`,
      );
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Could not save that review.");
    }
  };

  const pendingRestocks = restocks.filter((r) => r.status === "Pending");
  /** Only the Transport Manager (or Platform Admin) decides a restock. */
  const canDecideRestock = authService
    .getRoles()
    .some((r: string) => r === "Transport Manager" || r === "Platform Admin");

  const decideRestock = async (ask: RestockAsk, decision: "Approved" | "Rejected") => {
    try {
      await fetchApi(`/restock-requests/${ask.id}`, {
        method: "PATCH",
        body: JSON.stringify({ decision }),
      });
      toast.success(
        decision === "Approved"
          ? `${ask.sku} restocked — ${ask.quantity} units added to the shelf.`
          : `Restock of ${ask.sku} declined.`,
      );
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Could not save that decision.");
    }
  };

  const tabs: Array<{ key: Tab; count: number }> = [
    { key: "Inbox", count: open.length },
    { key: "History", count: decidedRows.length },
    { key: "Low stock", count: lowStock.length },
    { key: "Restock", count: pendingRestocks.length },
    { key: "Vendors", count: vendors.length },
    { key: "Price history", count: purchases.length },
    { key: "Documents", count: docs.length },
  ];

  return (
    <div className="space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.01em] text-[#1B2432]">Procurement</h1>
        </div>
        <div className="flex gap-2">
          <Stat label="Open requests" value={open.length} />
          <Stat label="Low / out" value={lowStock.length} tone={lowStock.length ? "warn" : undefined} />
          <Stat
            label="Restock approvals"
            value={pendingRestocks.length}
            tone={pendingRestocks.length ? "warn" : undefined}
          />
          <Stat label="Vendors" value={vendors.length} />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#E7ECF2] bg-white p-1.5">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => {
              setTab(t.key);
              // The status filter belongs to one tab at a time; carrying
              // "Approved" into the inbox would hide every open row.
              setStatus("All");
            }}
            className={
              "flex items-center gap-2 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition " +
              (tab === t.key ? "bg-[#1B2432] text-white" : "text-[#5A6B7F] hover:bg-[#F4F7FA]")
            }
          >
            {t.key}
            <span className={"rounded-full px-1.5 py-0.5 text-[10.5px] " + (tab === t.key ? "bg-white/15" : "bg-[#EEF2F7] text-[#65758A]")}>{t.count}</span>
          </button>
        ))}
      </div>

      {/**
       * THE DESK'S OWN WORK COMES FIRST (owner word, 25 Nov 2026).
       *
       * The read-only "still with Procurement" strip used to sit between the
       * tabs and the inbox, so on a full day the Transport Manager's search
       * box and his own empty/actionable inbox were pushed below fourteen
       * rows of someone else's progress. The buying desk's panel — search,
       * filters and the requests he must act on — is now directly under the
       * tabs, and the progress strip follows it.
       */}
      <div className="rounded-2xl border border-[#E7ECF2] bg-white">
        <div className="flex flex-wrap items-center gap-2 border-b border-[#EDF0F4] px-4 py-3">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tab === "Vendors" ? "Search vendors" : tab === "Documents" ? "Search documents" : "Search part, PO or vendor"}
            className="h-9 w-full max-w-[280px] rounded-lg border border-[#E2E8F0] px-3 text-[12.5px] outline-none focus:border-[#1B2432]"
          />
          {(tab === "Inbox" || tab === "History") && (
            <select value={status} onChange={(e) => setStatus(e.target.value)} className="h-9 rounded-lg border border-[#E2E8F0] px-2 text-[12.5px]">
              {STATUSES.map((s) => <option key={s} value={s}>{s === "All" ? "All statuses" : s}</option>)}
            </select>
          )}
          {tab === "Inbox" && (
            <div className="flex flex-wrap items-center gap-1">
              {["All", ...SOURCES].map((s) => (
                <button
                  key={s}
                  onClick={() => setChannel(s)}
                  className={
                    "rounded-full px-2.5 py-1 text-[11.5px] font-medium transition " +
                    (channel === s ? "bg-[#1B2432] text-white" : "bg-[#F4F7FA] text-[#5A6B7F] hover:bg-[#EAEFF5]")
                  }
                >
                  {s === "All" ? "All desks" : s}
                  {s !== "All" && <span className="ml-1 opacity-70">{channelCount[s] || 0}</span>}
                </button>
              ))}
            </div>
          )}
          {tab === "Inbox" && (
            <button onClick={() => setRaising(true)} className="ml-auto flex items-center gap-1.5 rounded-lg bg-[#1B2432] px-3 py-2 text-[12.5px] font-semibold text-white">
              <Plus className="size-3.5" /> Raise PO
            </button>
          )}
          {tab === "Vendors" && (
            <button onClick={() => setVendorDraft("new")} className="ml-auto flex items-center gap-1.5 rounded-lg bg-[#1B2432] px-3 py-2 text-[12.5px] font-semibold text-white">
              <Plus className="size-3.5" /> Add vendor
            </button>
          )}
          {tab === "Price history" && (
            <button onClick={exportPrices} className="ml-auto flex items-center gap-1.5 rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] font-semibold text-[#41556B]">
              <Download className="size-3.5" /> Export CSV
            </button>
          )}
          {tab === "Documents" && (
            <button onClick={() => setFilingDoc(true)} className="ml-auto flex items-center gap-1.5 rounded-lg bg-[#1B2432] px-3 py-2 text-[12.5px] font-semibold text-white">
              <Plus className="size-3.5" /> Upload document
            </button>
          )}
        </div>

        {loading ? (
          <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">Loading the buying desk…</p>
        ) : tab === "Inbox" ? (
          <Inbox
            rows={inbox}
            shelfNames={shelfNames}
            canDecide={canDecidePo}
            onReceive={setReceiving}
            onAdvance={advance}
            onSubmit={setSubmittingPo}
            onDecide={(po, approve) => void decidePo(po, approve)}
            onReview={(po, approve) => void reviewPo(po, approve)}
            onCorrect={setCorrecting}
          />
        ) : tab === "History" ? (
          <History rows={historyRows} shelfNames={shelfNames} />
        ) : tab === "Low stock" ? (
          <LowStock rows={lowStock} onRaise={raiseFromShelf} />
        ) : tab === "Restock" ? (
          <RestockQueue
            rows={restocks.filter(
              (r) =>
                !search ||
                [r.sku, r.itemName, r.requestedBy, r.status].some((v) =>
                  String(v ?? "").toLowerCase().includes(search),
                ),
            )}
            canDecide={canDecideRestock}
            onDecide={decideRestock}
          />
        ) : tab === "Vendors" ? (
          <Vendors rows={vendors.filter((v) => !search || v.name.toLowerCase().includes(search))} onEdit={setVendorDraft} onDeleted={load} />
        ) : tab === "Price history" ? (
          <PriceHistory rows={priceRows} />
        ) : (
          <Documents rows={docs.filter((d) => !search || d.fileName.toLowerCase().includes(search))} onOpen={openDoc} requests={requests} />
        )}
      </div>

      {tab === "Inbox" && canDecideHere && buyingDeskHeld.length > 0 && (
        <HeldByProcurement rows={buyingDeskHeld} shelfNames={shelfNames} />
      )}

      {receiving && (
        <ReceiveModal
          po={receiving}
          vendors={vendors}
          onClose={() => setReceiving(null)}
          onDone={load}
        />
      )}
      {submittingPo && (
        <SendToTmModal
          po={submittingPo}
          vendors={vendors}
          onClose={() => setSubmittingPo(null)}
          onDone={() => {
            setSubmittingPo(null);
            void load();
          }}
        />
      )}
      {vendorDraft && (
        <VendorModal
          draft={vendorDraft}
          onClose={() => setVendorDraft(null)}
          onDone={load}
        />
      )}
      {raising && (
        <RaiseModal
          items={items}
          vendors={vendors}
          onClose={() => setRaising(false)}
          onDone={load}
        />
      )}
      {correcting && (
        <CorrectCostModal
          po={correcting}
          onClose={() => setCorrecting(null)}
          onDone={() => {
            setCorrecting(null);
            void load();
          }}
        />
      )}
      {filingDoc && (
        <UploadDocumentModal
          requests={requests}
          vendors={vendors}
          onClose={() => setFilingDoc(false)}
          onDone={load}
        />
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "warn" }) {
  return (
    <div className="rounded-xl border border-[#E7ECF2] bg-white px-3 py-2">
      <p className="text-[10.5px] uppercase tracking-wide text-[#8896A6]">{label}</p>
      <p className={"text-[16px] font-semibold " + (tone ? "text-[#B25A00]" : "text-[#1B2432]")}>{value}</p>
    </div>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return <th className="border-b border-[#EDF0F4] px-4 py-2.5 text-[10.5px] font-semibold uppercase tracking-wide text-[#8896A6]">{children}</th>;
}

function Inbox({
  rows,
  shelfNames,
  canDecide,
  onReceive,
  onCorrect,
  onAdvance,
  onSubmit,
  onDecide,
  onReview,
}: {
  rows: Po[];
  /** Shelf SKU → the part's real name, so a SKU-only PO still reads. */
  shelfNames: Record<string, string>;
  /** The Transport Manager's desk: he signs the spend, no one else. */
  canDecide: boolean;
  onReceive: (po: Po) => void;
  /** A received price that was keyed wrong — restate it on the record. */
  onCorrect: (po: Po) => void;
  onAdvance: (po: Po, s: string) => void;
  /** Procurement names the vendor and the quote, then sends it up. */
  onSubmit: (po: Po) => void;
  onDecide: (po: Po, approve: boolean) => void;
  /** Procurement's own review: approve it up to the TM, or reject it with a reason. */
  onReview: (po: Po, approve: boolean) => void;
}) {
  if (!rows.length) return <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">Nothing in the inbox. Requests from Store, Engineering and the TM land here.</p>;
  /**
   * THE READER'S OWN DECISIONS COME FIRST (owner word, 19 Nov 2026).
   *
   * On the Transport Manager's desk, a PO waiting on his signature used to sit
   * wherever it fell — under drafts the buying desk had not even quoted yet —
   * so clearing them meant scrolling the whole inbox. Anything he can approve
   * is lifted; for the buying desk the same rule lifts its own pending work
   * (quote it, source it) above the spend already with the TM. Nothing inside
   * either half is reordered.
   */
  const forThisDesk = (s: string) =>
    canDecide
      ? s === "Awaiting TM Approval"
      : ["Requested", "Sourcing", "Queried"].includes(s);
  const ordered = [...rows].sort((a, b) => {
    const mine = forThisDesk(a.status);
    const theirs = forThisDesk(b.status);
    if (mine !== theirs) return mine ? -1 : 1;
    return 0;
  });
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[900px] border-collapse text-left">
        <thead>
          <tr><Th>PO</Th><Th>Part</Th><Th>Qty</Th><Th>From</Th><Th>Asked by</Th><Th>Est. cost</Th><Th>Status</Th><Th>Action</Th></tr>
        </thead>
        <tbody>
          {ordered.map((r) => (
            <tr key={r.id} className="border-b border-[#F2F5F8] last:border-0">
              <td className="px-4 py-2.5 text-[12px] font-medium text-[#41556B]">{poCode(r)}</td>
              <td className="px-4 py-2.5">
                <p className="text-[12.5px] font-medium text-[#1B2432]">{shelfNames[String(r.sku || r.partName || "").trim().toLowerCase()] || r.partName}</p>
                <p className="text-[11px] text-[#8896A6]">{r.sku || r.category || "Part"}{r.note ? " · " + r.note : ""}</p>
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{r.receivedQty ?? r.quantity}</td>
              <td className="px-4 py-2.5">
                <span className={"rounded-full px-2 py-0.5 text-[10.5px] font-semibold " + (sourceTone[r.source || "Store"] || "bg-[#EEF2F7] text-[#41556B]")}>{r.source || "Store"}</span>
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{r.requestedBy || "—"}<p className="text-[10.5px] text-[#8896A6]">{when(r.date)}</p></td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{money(r.receivedUnitCost ?? r.unitPrice)}</td>
              <td className="px-4 py-2.5"><span className={"rounded-full px-2 py-0.5 text-[10.5px] font-semibold " + statusTone(r.status)}>{r.status}</span></td>
              <td className="px-4 py-2.5">
                {/*
                 * THE CHAIN, IN ORDER: draft → vendor + quote → TM approval →
                 * receive. Receive used to be offered on a draft PO, so the
                 * store was told "not approved yet" and had nowhere to go —
                 * the approval step had no screen at all.
                 */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {/*
                   * "SEND TO TM" IS THE BUYING DESK'S WORD (owner word, 19 Nov
                   * 2026). The TM was reading his own desk with a button that
                   * posts the PO to himself — the step he authorises had no
                   * meaning on the seat that authorises it. Quoting the vendor
                   * and sending it up belongs to procurement and only to
                   * procurement; his own rows say whose desk holds them.
                   */}
                  {["Draft", "Requested", "Sourcing", "Queried"].includes(r.status) &&
                    (!canDecide ? (
                      <>
                        {/* THE BUYING DESK'S DECISION, IN ITS OWN WORDS. It used to
                            be "Send to TM" and refused to move without a vendor and
                            a quote — which is pricing, not approving. */}
                        <button
                          onClick={() => onReview(r, true)}
                          className="rounded-md bg-[#127A45] px-2.5 py-1 text-[11.5px] font-semibold text-white"
                          title="Approve this request — it then reaches the Transport Manager's queue"
                        >
                          Approve → TM
                        </button>
                        <button
                          onClick={() => onReview(r, false)}
                          className="rounded-md border border-[#F3D6D6] px-2.5 py-1 text-[11.5px] font-medium text-[#B42318]"
                          title="Reject it and tell the store why"
                        >
                          Reject
                        </button>
                        <button
                          onClick={() => onSubmit(r)}
                          className="rounded-md border border-[#E2E8F0] px-2.5 py-1 text-[11.5px] font-medium text-[#41556B]"
                          title="Name the vendor and the quoted unit cost before sending it up"
                        >
                          Quote
                        </button>
                      </>
                    ) : (
                      <span className="text-[11px] text-[#8896A6]">With the buying desk</span>
                    ))}
                  {/* A HELD RECEIPT IS THE SAME DESK'S DECISION — the TM
                      confirms what the buying desk counted before the stock
                      lands, and says so in the button's own words. */}
                  {["Awaiting TM Approval", "Awaiting Receipt Approval"].includes(r.status) ? (
                    canDecide ? (
                      <>
                        <button onClick={() => onDecide(r, true)} className="rounded-md bg-[#127A45] px-2.5 py-1 text-[11.5px] font-semibold text-white">{r.status === "Awaiting Receipt Approval" ? "Confirm receipt" : "Approve"}</button>
                        <button onClick={() => onDecide(r, false)} className="rounded-md border border-[#F3D6D6] px-2.5 py-1 text-[11.5px] font-medium text-[#B42318]">{r.status === "Awaiting Receipt Approval" ? "Reject" : "Query"}</button>
                      </>
                    ) : (
                      <span className="text-[11px] text-[#8A5A00]">With the Transport Manager</span>
                    )
                  ) : null}
                  {r.status === "Approved" && (
                    <button onClick={() => onReceive(r)} className="rounded-md bg-[#127A45] px-2.5 py-1 text-[11.5px] font-semibold text-white">Receive</button>
                  )}
                  {![
                    "Procured",
                    "Rejected",
                    "Awaiting TM Approval",
                    "Awaiting Receipt Approval",
                    "Draft",
                    "Requested",
                    "Sourcing",
                    "Queried",
                  ].includes(r.status) && (
                    <button onClick={() => onAdvance(r, "Rejected")} className="rounded-md border border-[#F3D6D6] px-2.5 py-1 text-[11.5px] font-medium text-[#B42318]">Reject</button>
                  )}
                  {/* A RECEIVED PRICE CAN STILL BE WRONG (owner report, 30 Nov
                      2026). The row used to read only who received it — the
                      mistake sat on the books with no way back to it. */}
                  {r.status === "Procured" && (
                    <>
                      <span className="text-[11px] text-[#8896A6]">{r.receivedBy ? "by " + r.receivedBy : "on the shelf"}</span>
                      <button
                        onClick={() => onCorrect(r)}
                        className="rounded-md border border-[#E2E8F0] px-2.5 py-1 text-[11.5px] font-medium text-[#41556B]"
                        title="Restate the price actually paid on this receipt"
                      >
                        Correct price
                      </button>
                    </>
                  )}
                  {r.status === "Rejected" && <span className="text-[11px] text-[#8896A6]">closed</span>}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * HISTORY — THE DECISION TRAIL (owner report, 25 Nov 2026).
 *
 * "He approved something and it vanished, no way to track." The inbox empties
 * as work is cleared, which is correct for working but leaves the Transport
 * Manager with no record of his own approvals. Every decided request stays
 * here with the stamps the API already writes: when it was asked for, when it
 * reached him, who approved it and at what minute, and when it was received.
 */
/**
 * WHAT IS STILL WITH PROCUREMENT (owner word, 25 Nov 2026).
 *
 * The strip used to state a number — "8 requests are still with Procurement" —
 * and nothing else, so the Transport Manager could not tell what those eight
 * were or where each one stood. They are shown here, read-only, with the same
 * columns as his own queue: the material, the quantity, who asked and when, and
 * the exact step it is sitting on.
 */
function HeldByProcurement({
  rows,
  shelfNames,
}: {
  rows: Po[];
  shelfNames: Record<string, string>;
}) {
  const ordered = [...rows].sort(
    (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime(),
  );
  /** Where the request actually is, in the chain the desks work. */
  const where = (r: Po) => {
    if (r.status === "Approved") return "You approved it — Procurement is buying and receiving it";
    if (r.status === "Awaiting Receipt Approval") return "The receipt is waiting on your confirmation";
    if (r.status === "Queried") return "You queried it — back with Procurement to re-quote";
    if (r.status === "Sourcing") return "Procurement is sourcing it — not yet sent to you";
    return "Awaiting Procurement's review — not yet sent to you";
  };
  return (
    <div className="overflow-hidden rounded-xl border border-[#F3E3C3] bg-[#FFFBF2]">
      <div className="border-b border-[#F3E3C3] px-4 py-2.5">
        <p className="text-[12px] font-semibold text-[#8A5A00]">
          {rows.length} request{rows.length === 1 ? " is" : "s are"} still with Procurement — this is
          what they are and where each one stands.
        </p>
        <p className="mt-0.5 text-[11.5px] text-[#A0761F]">
          A request reaches your Inbox when it is yours to decide.
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[960px] border-collapse text-left">
          <thead>
            <tr>
              <Th>PO</Th>
              <Th>Material</Th>
              <Th>Qty</Th>
              <Th>From</Th>
              <Th>Asked by</Th>
              <Th>Est. cost</Th>
              <Th>Status</Th>
              <Th>Where it is</Th>
            </tr>
          </thead>
          <tbody>
            {ordered.map((r) => (
              <tr key={r.id} className="border-b border-[#F3E3C3]/60 last:border-0">
                <td className="px-4 py-2.5 text-[12px] font-medium text-[#41556B]">{poCode(r)}</td>
                <td className="px-4 py-2.5">
                  <p className="text-[12.5px] font-medium text-[#1B2432]">
                    {shelfNames[String(r.sku || r.partName || "").trim().toLowerCase()] || r.partName}
                  </p>
                  <p className="text-[11px] text-[#8896A6]">
                    {r.sku || r.category || "Part"}
                    {r.note ? " · " + r.note : ""}
                  </p>
                </td>
                <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{r.quantity}</td>
                <td className="px-4 py-2.5">
                  <span
                    className={
                      "rounded-full px-2 py-0.5 text-[10.5px] font-semibold " +
                      (sourceTone[r.source || "Store"] || "bg-[#EEF2F7] text-[#41556B]")
                    }
                  >
                    {r.source || "Store"}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-[12px] text-[#41556B]">
                  {r.requestedBy || "—"}
                  <p className="text-[10.5px] text-[#8896A6]">{when(r.date)}</p>
                </td>
                <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{money(r.unitPrice)}</td>
                <td className="px-4 py-2.5">
                  <span className={"rounded-full px-2 py-0.5 text-[10.5px] font-semibold " + statusTone(r.status)}>
                    {r.status}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-[11.5px] leading-4 text-[#8A5A00]">{where(r)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function History({ rows, shelfNames }: { rows: Po[]; shelfNames: Record<string, string> }) {
  if (!rows.length) {
    return (
      <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">
        Nothing has been decided yet. Approvals, queries, receipts and rejections appear here with
        the time they happened.
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1040px] border-collapse text-left">
        <thead>
          <tr>
            <Th>PO</Th>
            <Th>Part</Th>
            <Th>Qty</Th>
            <Th>From</Th>
            <Th>Value</Th>
            <Th>Status</Th>
            <Th>Decision trail</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-[#F2F5F8] last:border-0">
              <td className="px-4 py-2.5 text-[12px] font-medium text-[#41556B]">{poCode(r)}</td>
              <td className="px-4 py-2.5">
                <p className="text-[12.5px] font-medium text-[#1B2432]">
                  {shelfNames[String(r.sku || r.partName || "").trim().toLowerCase()] || r.partName}
                </p>
                <p className="text-[11px] text-[#8896A6]">{r.sku || r.category || "Part"}</p>
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{r.receivedQty ?? r.quantity}</td>
              <td className="px-4 py-2.5">
                <span
                  className={
                    "rounded-full px-2 py-0.5 text-[10.5px] font-semibold " +
                    (sourceTone[r.source || "Store"] || "bg-[#EEF2F7] text-[#41556B]")
                  }
                >
                  {r.source || "Store"}
                </span>
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">
                {money(r.receivedUnitCost ?? r.unitPrice)}
              </td>
              <td className="px-4 py-2.5">
                <span className={"rounded-full px-2 py-0.5 text-[10.5px] font-semibold " + statusTone(r.status)}>
                  {r.status}
                </span>
              </td>
              <td className="px-4 py-2.5">
                <div className="space-y-0.5 text-[11px] leading-4">
                  <p className="text-[#8896A6]">
                    Asked {when(r.date)}
                    {r.requestedBy ? ` · ${r.requestedBy}` : ""}
                  </p>
                  {r.submittedAt ? (
                    <p className="text-[#8896A6]">
                      Sent to TM {when(r.submittedAt)}
                      {r.submittedBy ? ` · ${r.submittedBy}` : ""}
                    </p>
                  ) : null}
                  {r.approvedAt ? (
                    <p className="font-medium text-[#127A45]">
                      Approved {when(r.approvedAt)}
                      {r.approvedBy ? ` · ${r.approvedBy}` : ""}
                      {r.decisionNote ? ` · ${r.decisionNote}` : ""}
                    </p>
                  ) : null}
                  {r.status === "Queried" ? (
                    <p className="font-medium text-[#B42318]">
                      Queried {when(r.updatedAt)}
                      {r.decisionNote ? ` · ${r.decisionNote}` : ""}
                    </p>
                  ) : null}
                  {r.status === "Rejected" ? (
                    <p className="font-medium text-[#B42318]">
                      Rejected {when(r.updatedAt)}
                      {r.decisionNote ? ` · ${r.decisionNote}` : ""}
                    </p>
                  ) : null}
                  {r.receivedAt ? (
                    <p className="text-[#41556B]">
                      Received {when(r.receivedAt)}
                      {r.receivedBy ? ` · ${r.receivedBy}` : ""}
                    </p>
                  ) : null}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LowStock({ rows, onRaise }: { rows: Item[]; onRaise: (i: Item) => void }) {
  if (!rows.length) return <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">Every line is above its reorder level.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] border-collapse text-left">
        <thead><tr><Th>SKU</Th><Th>Item</Th><Th>On shelf</Th><Th>Reorder at</Th><Th>Status</Th><Th>Action</Th></tr></thead>
        <tbody>
          {rows.slice(0, 300).map((i) => (
            <tr key={i.id} className="border-b border-[#F2F5F8] last:border-0">
              <td className="px-4 py-2.5 text-[12px] font-medium text-[#41556B]">{i.sku}</td>
              <td className="px-4 py-2.5 text-[12.5px] text-[#1B2432]">{i.name}<p className="text-[11px] text-[#8896A6]">{i.category}</p></td>
              <td className="px-4 py-2.5 text-[12px] font-semibold text-[#1B2432]">{i.stock}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{i.reorderLevel}</td>
              <td className="px-4 py-2.5">
                <span className={"rounded-full px-2 py-0.5 text-[10.5px] font-semibold " + (i.stock === 0 ? "bg-[#FDECEC] text-[#B42318]" : "bg-[#FFF7E6] text-[#8A5A00]")}>
                  {i.stock === 0 ? "Critical — zero" : "Low stock"}
                </span>
              </td>
              <td className="px-4 py-2.5"><button onClick={() => onRaise(i)} className="rounded-md bg-[#1B2432] px-2.5 py-1 text-[11.5px] font-semibold text-white">Raise PO</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 300 && (
        <p className="border-t border-[#EDF0F4] px-4 py-2.5 text-[11.5px] text-[#8896A6]">
          Showing the 300 most urgent of {rows.length.toLocaleString()} lines below their reorder level.
        </p>
      )}
    </div>
  );
}

/**
 * THE PERMISSION QUEUE — restock requests waiting on the Transport Manager.
 *
 * Approving one is what puts the units on the shelf (the server writes the
 * quantity and the ledger line); declining leaves the shelf untouched and tells
 * the desk that asked. Pending first, decisions below.
 */
function RestockQueue({
  rows,
  canDecide,
  onDecide,
}: {
  rows: RestockAsk[];
  canDecide: boolean;
  onDecide: (ask: RestockAsk, decision: "Approved" | "Rejected") => void;
}) {
  if (!rows.length) {
    return (
      <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">
        No restock requests. The buying desk raises them from Procurement → Inventory.
      </p>
    );
  }
  const ordered = [...rows].sort((a, b) => {
    if ((a.status === "Pending") !== (b.status === "Pending")) return a.status === "Pending" ? -1 : 1;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[880px] border-collapse text-left">
        <thead>
          <tr>
            <Th>Part</Th>
            <Th>On shelf</Th>
            <Th>Add</Th>
            <Th>Est. cost</Th>
            <Th>Asked by</Th>
            <Th>Status</Th>
            <Th>Action</Th>
          </tr>
        </thead>
        <tbody>
          {ordered.map((r) => (
            <tr key={r.id} className="border-b border-[#F2F5F8] last:border-0">
              <td className="px-4 py-2.5">
                <p className="text-[12.5px] font-medium text-[#1B2432]">{r.itemName}</p>
                <p className="text-[11px] text-[#8896A6]">
                  {r.sku}
                  {r.note ? " · " + r.note : ""}
                </p>
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">
                {r.currentStock == null ? "—" : r.currentStock.toLocaleString("en-NG")}
                {r.reorderLevel != null ? (
                  <p className="text-[10.5px] text-[#8896A6]">reorder at {r.reorderLevel}</p>
                ) : null}
              </td>
              <td className="px-4 py-2.5 text-[12px] font-semibold text-[#1B2432]">
                +{r.quantity.toLocaleString("en-NG")}
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">
                {r.unitPrice ? money(r.quantity * r.unitPrice) : "to quote"}
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">
                {r.requestedBy}
                <p className="text-[10.5px] text-[#8896A6]">{when(r.createdAt)}</p>
              </td>
              <td className="px-4 py-2.5">
                <span
                  className={
                    "rounded-full px-2 py-0.5 text-[10.5px] font-semibold " +
                    (r.status === "Approved"
                      ? "bg-[#E9F7EF] text-[#127A45]"
                      : r.status === "Rejected"
                        ? "bg-[#FDECEC] text-[#B42318]"
                        : r.status === "Withdrawn"
                          ? "bg-[#EEF2F7] text-[#41556B]"
                          : "bg-[#FFF7E6] text-[#8A5A00]")
                  }
                >
                  {r.status === "Pending" ? "Awaiting approval" : r.status}
                </span>
                {r.decidedBy ? (
                  <p className="text-[10.5px] text-[#8896A6]">{r.decidedBy}</p>
                ) : null}
              </td>
              <td className="px-4 py-2.5">
                {r.status === "Pending" ? (
                  canDecide ? (
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        onClick={() => onDecide(r, "Approved")}
                        className="rounded-md bg-[#127A45] px-2.5 py-1 text-[11.5px] font-semibold text-white"
                      >
                        Approve
                      </button>
                      <button
                        onClick={() => onDecide(r, "Rejected")}
                        className="rounded-md border border-[#F3D6D6] px-2.5 py-1 text-[11.5px] font-medium text-[#B42318]"
                      >
                        Decline
                      </button>
                    </div>
                  ) : (
                    <span className="text-[11px] text-[#8896A6]">Waiting on the Transport Manager</span>
                  )
                ) : r.status === "Approved" ? (
                  <span className="text-[11px] text-[#8896A6]">
                    {r.appliedQty ? `${r.appliedQty} on the shelf` : "Applied"}
                  </span>
                ) : (
                  <span className="text-[11px] text-[#8896A6]">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Vendors({ rows, onEdit, onDeleted }: { rows: Vendor[]; onEdit: (v: Vendor) => void; onDeleted: () => void }) {
  const remove = async (v: Vendor) => {
    try {
      await fetchApi(`/vendors/${v.id}`, { method: "DELETE" });
      toast.success(`${v.name} removed from the directory.`);
      onDeleted();
    } catch (e: any) {
      toast.error(e?.message || "Could not remove that vendor.");
    }
  };
  if (!rows.length) return <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">No vendors yet — add the workshops and suppliers you buy from.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[780px] border-collapse text-left">
        <thead><tr><Th>Vendor</Th><Th>Contact</Th><Th>Location</Th><Th>Notes</Th><Th>Action</Th></tr></thead>
        <tbody>
          {rows.map((v) => (
            <tr key={v.id} className="border-b border-[#F2F5F8] last:border-0">
              <td className="px-4 py-2.5 text-[12.5px] font-medium text-[#1B2432]">{v.name}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{v.contactName || "—"}<p className="text-[11px] text-[#8896A6]">{[v.phone, v.email].filter(Boolean).join(" · ") || "—"}</p></td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{v.location || "—"}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#6B7788]">{v.notes || "—"}</td>
              <td className="px-4 py-2.5">
                <div className="flex gap-1.5">
                  <button onClick={() => onEdit(v)} className="rounded-md border border-[#E2E8F0] px-2.5 py-1 text-[11.5px] font-medium text-[#41556B]">Edit</button>
                  <button onClick={() => remove(v)} className="rounded-md border border-[#F3D6D6] px-2 py-1 text-[11.5px] text-[#B42318]" aria-label={`Remove ${v.name}`}><Trash2 className="size-3.5" /></button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PriceHistory({ rows }: { rows: Purchase[] }) {
  if (!rows.length) return <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">No purchases booked yet. Price history starts with the first receipt.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[860px] border-collapse text-left">
        <thead><tr><Th>Part</Th><Th>Vendor</Th><Th>Qty</Th><Th>Unit cost</Th><Th>Total</Th><Th>Date</Th><Th>PO</Th></tr></thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id} className="border-b border-[#F2F5F8] last:border-0">
              <td className="px-4 py-2.5 text-[12.5px] text-[#1B2432]">{p.itemName}<p className="text-[11px] text-[#8896A6]">{p.sku}</p></td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{p.vendor || "—"}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{p.quantity}</td>
              <td className="px-4 py-2.5 text-[12px] font-medium text-[#1B2432]">{money(p.unitCost)}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{money(p.value)}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{when(p.actedAt)}</td>
              <td className="px-4 py-2.5 text-[11.5px] text-[#8896A6]">{p.reference || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Documents({ rows, onOpen, requests }: { rows: Doc[]; onOpen: (id: string) => void; requests: Po[] }) {
  const poRef = (id?: string | null) => requests.find((r) => r.id === id)?.linkedId || "—";
  if (!rows.length) return <p className="px-4 py-10 text-center text-[13px] text-[#6B7788]">No documents yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] border-collapse text-left">
        <thead><tr><Th>File</Th><Th>Type</Th><Th>PO</Th><Th>Vendor</Th><Th>Uploaded</Th><Th>Action</Th></tr></thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.id} className="border-b border-[#F2F5F8] last:border-0">
              <td className="px-4 py-2.5">
                <span className="flex items-center gap-2 text-[12.5px] text-[#1B2432]"><FileText className="size-3.5 text-[#8896A6]" />{d.fileName}</span>
                <p className="text-[11px] text-[#8896A6]">{Math.max(1, Math.round(d.size / 1024))} KB</p>
              </td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{d.kind}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{poRef(d.procurementId)}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{d.vendor || "—"}</td>
              <td className="px-4 py-2.5 text-[12px] text-[#41556B]">{when(d.createdAt)}<p className="text-[11px] text-[#8896A6]">{d.uploadedBy || ""}</p></td>
              <td className="px-4 py-2.5"><button onClick={() => onOpen(d.id)} className="rounded-md border border-[#E2E8F0] px-2.5 py-1 text-[11.5px] font-medium text-[#41556B]">Open</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Modal({ title, subtitle, children, footer, onClose }: { title: string; subtitle?: string; children: React.ReactNode; footer?: React.ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B1220]/45 p-4" role="dialog" aria-modal="true">
      <div className="my-6 flex max-h-[calc(100vh-48px)] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-[#EDF0F4] px-5 py-4">
          <div>
            <p className="text-[15px] font-semibold text-[#1B2432]">{title}</p>
            {subtitle && <p className="mt-0.5 text-[12px] text-[#6B7788]">{subtitle}</p>}
          </div>
          <button onClick={onClose} className="rounded-md p-1 text-[#8896A6] hover:bg-[#F4F7FA]" aria-label="Close"><X className="size-4" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="border-t border-[#EDF0F4] bg-[#FBFCFD] px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[11.5px] font-semibold text-[#41556B]">{label}</span>
      {children}
      {hint && <span className="text-[11px] text-[#8896A6]">{hint}</span>}
    </label>
  );
}

const inputCls = "h-9 w-full rounded-lg border border-[#E2E8F0] px-3 text-[12.5px] text-[#1B2432] outline-none focus:border-[#1B2432]";

/**
 * A RECEIVED PRICE WAS KEYED WRONG (owner report, 30 Nov 2026: "the item I
 * purchased with wrong price").
 *
 * Once a PO is received its price is what the shelf blends and the spend
 * reports are built from, and the receive door refuses it a second time. This
 * is the one correction the desk gets: restate what was really paid, say why,
 * and let the API stamp the actor and the minute on the PO's own note.
 */
function CorrectCostModal({ po, onClose, onDone }: { po: Po; onClose: () => void; onDone: () => void }) {
  const paid = Number(po.receivedUnitCost ?? po.unitPrice ?? 0);
  const qty = Number(po.receivedQty ?? po.quantity ?? 0);
  const [price, setPrice] = useState(paid > 0 ? String(paid) : "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const next = Number(price || 0);
  const moved = next > 0 && Math.abs(next - paid) >= 0.01;

  const submit = async () => {
    if (!Number.isFinite(next) || next <= 0) { toast.error("Enter the price actually paid per unit."); return; }
    if (!reason.trim()) { toast.error("Say why the price is changing — the note is the audit trail."); return; }
    setBusy(true);
    try {
      const done = await fetchApi<{ shelf?: { revalued: boolean; note: string } }>(`/procurement/${po.id}/correct-cost`, {
        method: "POST",
        body: JSON.stringify({ unitPrice: next, reason: reason.trim() }),
      });
      toast.success(`Price restated at ${money(next)} a unit${done?.shelf?.revalued ? " — the shelf follows" : ""}.`);
      onDone();
    } catch (e: any) {
      toast.error(e?.message || "Could not correct that price.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Correct the price on ${poCode(po)}`}
      subtitle={`${po.partName} × ${qty} · received ${when(po.receivedAt)}${po.receivedBy ? " by " + po.receivedBy : ""}`}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] text-[#41556B]">
            {next > 0 ? `${money(next)} × ${qty} = ${money(next * qty)}` : "enter what was paid"}
            {moved ? (
              <>
                <span className="mx-1.5 text-[#C7D0DA]">·</span>
                <span className={next > paid ? "text-[#B25A00]" : "text-[#127A45]"}>
                  {next > paid ? "+" : "−"}{money(Math.abs((next - paid) * qty))} against what was booked
                </span>
              </>
            ) : null}
          </p>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] font-medium text-[#41556B]">Cancel</button>
            <button onClick={submit} disabled={busy || !moved} className="rounded-lg bg-[#127A45] px-3.5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-60">
              {busy ? "Saving…" : "Restate the price"}
            </button>
          </div>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Booked price (₦)" hint="What the receipt says today.">
          <input value={money(paid)} readOnly className={inputCls + " bg-[#F7F8FA] text-[#5A6B7F]"} />
        </Field>
        <Field label="Price actually paid (₦)" hint="Per unit, as the invoice reads.">
          <input autoFocus value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" className={inputCls} />
        </Field>
      </div>
      <div className="mt-3">
        <Field label="Why it is changing" hint="Stored on the PO with your name and the minute.">
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            className="w-full rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] text-[#1B2432] outline-none focus:border-[#1B2432]"
            placeholder="e.g. the 28 Nov receipt was keyed at ₦8,000; the vendor's invoice is ₦80,000 a unit"
          />
        </Field>
      </div>
      <p className="mt-3 rounded-lg bg-[#F7F8FA] px-3 py-2 text-[11.5px] leading-5 text-[#5A6B7F]">
        Stock is not moved — the units stay landed. Where this PO's line still owns them the shelf's blend is restated too; where the line was deleted or re-booked elsewhere, only the PO's record changes.
      </p>
    </Modal>
  );
}

function ReceiveModal({ po, vendors, onClose, onDone }: { po: Po; vendors: Vendor[]; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(po.partName);
  const [sku, setSku] = useState(po.sku || "");
  const [category, setCategory] = useState(po.category || "Spare Parts");
  const [qty, setQty] = useState(String(po.receivedQty ?? po.quantity ?? 1));
  const [cost, setCost] = useState(po.unitPrice != null ? String(po.unitPrice) : "");
  const [vendor, setVendor] = useState(po.vendor || "");
  const [kind, setKind] = useState("Receipt");
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<Upload[]>([]);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const addFiles = async (list: FileList | null) => {
    if (!list) return;
    const next: Upload[] = [];
    for (const f of Array.from(list)) {
      try {
        // A scan arrives as camera pixels; the page is all the desk needs, so
        // the browser shrinks it here and the database stores the readable one.
        const doc = await prepareDocument(f);
        next.push({
          kind,
          fileName: doc.fileName,
          mimeType: doc.mimeType,
          dataUrl: doc.dataUrl,
          bytes: doc.bytes,
          originalBytes: doc.originalBytes,
        });
        if (doc.compressed) {
          toast.success(`${f.name} shrunk from ${formatBytes(doc.originalBytes)} to ${formatBytes(doc.bytes)}.`);
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : `${f.name} could not be attached.`);
      }
    }
    setFiles((prev) => [...prev, ...next].slice(0, 6));
    if (fileRef.current) fileRef.current.value = "";
  };

  const total = Number(qty || 0) * Number(cost || 0);

  const submit = async () => {
    const qtyNum = Number(qty);
    const costNum = Number(cost);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) { toast.error("Quantity received must be a positive number."); return; }
    if (!cost.trim() || !Number.isFinite(costNum) || costNum < 0) { toast.error("Enter what was paid per unit."); return; }
    // PROOF OF PURCHASE IS OPTIONAL (owner word, 18 Nov 2026). The buying desk
    // books what physically arrived; the invoice often follows by email days
    // later, so a missing scan must not hold the shelf's stock hostage.
    setBusy(true);
    try {
      await fetchApi(`/procurement/${po.id}/receive`, {
        method: "POST",
        body: JSON.stringify({
          name, sku: sku || name, category, quantity: qtyNum, unitCost: costNum, vendor, note,
          documents: files.map(({ kind: k, fileName, mimeType, dataUrl }) => ({ kind: k, fileName, mimeType, dataUrl })),
        }),
      });
      toast.success(`${name} received — the shelf and ledger are updated.`);
      onDone();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || "Could not receive that purchase.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Receive ${po.linkedId}`}
      subtitle={`${po.partName} · requested by ${po.requestedBy || po.source || "the store"}`}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] text-[#41556B]">
            {files.length ? `${files.length} document${files.length === 1 ? "" : "s"} attached` : "No receipt attached — optional"}
            <span className="mx-1.5 text-[#C7D0DA]">·</span>
            {total > 0 ? money(total) + " total" : "cost not entered"}
          </p>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] font-medium text-[#41556B]">Cancel</button>
            <button onClick={submit} disabled={busy} className="rounded-lg bg-[#127A45] px-3.5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-60">
              {busy ? "Receiving…" : "Receive into stock"}
            </button>
          </div>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Part name"><input value={name} onChange={(e) => setName(e.target.value)} className={inputCls} /></Field>
        <Field label="SKU" hint="Matches the shelf line; a new SKU creates the item."><input value={sku} onChange={(e) => setSku(e.target.value)} className={inputCls} placeholder={name} /></Field>
        <Field label="Category">
          <select value={category} onChange={(e) => setCategory(e.target.value)} className={inputCls}>
            {["Spare Parts", "Tyres", "Lubricants", "Tools", "Safety", "General"].map((c) => <option key={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="Quantity received"><input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="numeric" className={inputCls} /></Field>
        <Field label="Unit cost (₦)" hint="Price actually paid.">
          <input value={cost} onChange={(e) => setCost(e.target.value)} inputMode="decimal" className={inputCls} placeholder="e.g. 18500" />
        </Field>
        <Field label="Vendor">
          <input value={vendor} onChange={(e) => setVendor(e.target.value)} list="vendor-names" className={inputCls} placeholder="Who supplied it" />
          <datalist id="vendor-names">{vendors.map((v) => <option key={v.id} value={v.name} />)}</datalist>
        </Field>
      </div>

      <div className="mt-4 rounded-xl border border-[#E7ECF2] bg-[#FBFCFD] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[12px] font-semibold text-[#1B2432]">
              Proof of purchase <span className="font-normal text-[#8896A6]">(optional)</span>
            </p>
            <p className="text-[11px] text-[#6B7788]">PDF, JPEG or PNG.</p>
          </div>
          <div className="flex items-center gap-2">
            <select value={kind} onChange={(e) => setKind(e.target.value)} className="h-8 rounded-lg border border-[#E2E8F0] bg-white px-2 text-[11.5px]">
              {["Receipt", "Invoice", "Waybill", "Bill of Lading"].map((k) => <option key={k}>{k}</option>)}
            </select>
            <button onClick={() => fileRef.current?.click()} className="rounded-lg bg-[#1B2432] px-2.5 py-1.5 text-[11.5px] font-semibold text-white">Attach file</button>
          </div>
        </div>
        <input ref={fileRef} type="file" multiple accept=".pdf,.png,.jpg,.jpeg" className="hidden" onChange={(e) => void addFiles(e.target.files)} />
        {files.length > 0 && (
          <ul className="mt-2 space-y-1">
            {files.map((f, i) => (
              <li key={`${f.fileName}-${i}`} className="flex items-center justify-between rounded-lg bg-white px-2.5 py-1.5 text-[11.5px] text-[#41556B]">
                <span className="flex items-center gap-1.5">
                  <FileText className="size-3.5 text-[#8896A6]" />{f.fileName}
                  <span className="text-[#8896A6]">· {f.kind}</span>
                  {f.bytes ? <span className="text-[#8896A6]">· {formatBytes(f.bytes)}</span> : null}
                </span>
                <button onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))} className="text-[#B42318]">Remove</button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-3">
        <Field label="Note"><input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="Optional — delivery note, invoice number" /></Field>
      </div>
    </Modal>
  );
}

/**
 * FILE A PROOF OF PURCHASE WITHOUT RECEIVING ANYTHING.
 *
 * The Documents tab was read-only: a receipt could only reach it by riding a
 * receive dialog. Real buying does not wait for that — the invoice comes by
 * email a week later, the waybill travels with the driver. This files a scan
 * against a PO or on its own, and shrinks it on the way in.
 */
function UploadDocumentModal({ requests, vendors, onClose, onDone }: { requests: Po[]; vendors: Vendor[]; onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState("Receipt");
  const [poId, setPoId] = useState("");
  const [vendor, setVendor] = useState("");
  const [files, setFiles] = useState<Upload[]>([]);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const addFiles = async (list: FileList | null) => {
    if (!list) return;
    const next: Upload[] = [];
    for (const f of Array.from(list)) {
      try {
        const doc = await prepareDocument(f);
        next.push({ kind, fileName: doc.fileName, mimeType: doc.mimeType, dataUrl: doc.dataUrl, bytes: doc.bytes, originalBytes: doc.originalBytes });
        if (doc.compressed) toast.success(`${f.name} shrunk from ${formatBytes(doc.originalBytes)} to ${formatBytes(doc.bytes)}.`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : `${f.name} could not be attached.`);
      }
    }
    setFiles((prev) => [...prev, ...next].slice(0, 6));
    if (fileRef.current) fileRef.current.value = "";
  };

  const submit = async () => {
    if (!files.length) { toast.error("Attach the receipt, invoice, waybill or bill of lading first."); return; }
    setBusy(true);
    try {
      for (const f of files) {
        await fetchApi("/procurement/documents", {
          method: "POST",
          body: JSON.stringify({
            kind, procurementId: poId || undefined, vendor: vendor.trim() || undefined,
            fileName: f.fileName, mimeType: f.mimeType, dataUrl: f.dataUrl,
          }),
        });
      }
      toast.success(files.length === 1 ? "Document filed." : `${files.length} documents filed.`);
      onDone();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || "Could not file that document.");
    } finally {
      setBusy(false);
    }
  };

  // Received POs are offered too: an invoice often reaches the desk after the
  // goods did, and it belongs to that purchase — not to nothing. The ones still
  // open are listed first.
  const settled = (r: Po) => ["Procured", "Rejected"].includes(r.status);
  const choices = [...requests].sort((a, b) => Number(settled(a)) - Number(settled(b)));

  return (
    <Modal
      title="Upload document"
      subtitle="PDF, JPEG or PNG."
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] text-[#41556B]">
            {files.length ? `${files.length} file${files.length === 1 ? "" : "s"} ready` : "Nothing attached yet"}
          </p>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] font-medium text-[#41556B]">Cancel</button>
            <button onClick={submit} disabled={busy} className="rounded-lg bg-[#127A45] px-3.5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-60">
              {busy ? "Filing…" : "File document"}
            </button>
          </div>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Document type">
          <select value={kind} onChange={(e) => setKind(e.target.value)} className={inputCls}>
            {["Receipt", "Invoice", "Waybill", "Bill of Lading"].map((k) => <option key={k}>{k}</option>)}
          </select>
        </Field>
        <Field label="Vendor" hint="Who it is from — filled from the PO when you pick one.">
          <input value={vendor} onChange={(e) => setVendor(e.target.value)} list="doc-vendor-names" className={inputCls} placeholder="e.g. Ladipo Parts Ltd" />
          <datalist id="doc-vendor-names">{vendors.map((v) => <option key={v.id} value={v.name} />)}</datalist>
        </Field>
        <Field label="Purchase order" hint="Optional — file it against the buy it belongs to.">
          <select value={poId} onChange={(e) => {
            setPoId(e.target.value);
            const po = requests.find((r) => r.id === e.target.value);
            if (po?.vendor) setVendor(po.vendor);
          }} className={inputCls}>
            <option value="">Not linked to a PO</option>
            {choices.map((r) => (
              <option key={r.id} value={r.id}>{r.linkedId} · {r.partName}{r.status === "Procured" ? " (received)" : ""}</option>
            ))}
          </select>
        </Field>
      </div>

      <div className="mt-4 rounded-xl border border-[#E7ECF2] bg-[#FBFCFD] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[12px] font-semibold text-[#1B2432]">The scan</p>
            <p className="text-[11px] text-[#6B7788]">PDF, JPEG or PNG. A photo or scan is shrunk to a readable size before it is stored.</p>
          </div>
          <button onClick={() => fileRef.current?.click()} className="rounded-lg bg-[#1B2432] px-2.5 py-1.5 text-[11.5px] font-semibold text-white">Attach file</button>
        </div>
        <input ref={fileRef} type="file" multiple accept=".pdf,.png,.jpg,.jpeg" className="hidden" onChange={(e) => void addFiles(e.target.files)} />
        {files.length > 0 && (
          <ul className="mt-2 space-y-1">
            {files.map((f, i) => (
              <li key={`${f.fileName}-${i}`} className="flex items-center justify-between rounded-lg bg-white px-2.5 py-1.5 text-[11.5px] text-[#41556B]">
                <span className="flex items-center gap-1.5">
                  <FileText className="size-3.5 text-[#8896A6]" />{f.fileName}
                  {f.bytes ? <span className="text-[#8896A6]">· {formatBytes(f.bytes)}</span> : null}
                </span>
                <button onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))} className="text-[#B42318]">Remove</button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}

function VendorModal({ draft, onClose, onDone }: { draft: Vendor | "new"; onClose: () => void; onDone: () => void }) {
  const editing = draft !== "new";
  const [form, setForm] = useState({
    name: editing ? draft.name : "",
    contactName: editing ? draft.contactName || "" : "",
    phone: editing ? draft.phone || "" : "",
    email: editing ? draft.email || "" : "",
    location: editing ? draft.location || "" : "",
    notes: editing ? draft.notes || "" : "",
  });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  const submit = async () => {
    if (!form.name.trim()) { toast.error("A vendor needs a name."); return; }
    setBusy(true);
    try {
      if (editing) await fetchApi(`/vendors/${draft.id}`, { method: "PATCH", body: JSON.stringify(form) });
      else await fetchApi("/vendors", { method: "POST", body: JSON.stringify(form) });
      toast.success(editing ? `${form.name} updated.` : `${form.name} added to the directory.`);
      onDone();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || "Could not save that vendor.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={editing ? "Edit vendor" : "Add vendor"}
      subtitle="Suppliers and workshops the company buys from."
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] font-medium text-[#41556B]">Cancel</button>
          <button onClick={submit} disabled={busy} className="rounded-lg bg-[#1B2432] px-3.5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-60">{busy ? "Saving…" : "Save vendor"}</button>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Vendor name"><input value={form.name} onChange={set("name")} className={inputCls} placeholder="e.g. Kenworth Parts Ltd" /></Field>
        <Field label="Contact person"><input value={form.contactName} onChange={set("contactName")} className={inputCls} /></Field>
        <Field label="Phone"><input value={form.phone} onChange={set("phone")} className={inputCls} /></Field>
        <Field label="Email"><input value={form.email} onChange={set("email")} className={inputCls} /></Field>
        <Field label="Market location"><input value={form.location} onChange={set("location")} className={inputCls} placeholder="e.g. Ladipo Market, Lagos" /></Field>
        <Field label="Notes"><input value={form.notes} onChange={set("notes")} className={inputCls} placeholder="Terms, lead time" /></Field>
      </div>
    </Modal>
  );
}

/**
 * RAISE A BUY (PRD §2): the desk starts a purchase itself — a one-off part for a
 * specific repair, the TM's strategic order (bulk tyres, trackers, hardware), or
 * a store consumable — and files it under the desk that asked, so the inbox
 * channel counts stay truthful.
 */
function RaiseModal({ items, vendors, onClose, onDone }: { items: Item[]; vendors: Vendor[]; onClose: () => void; onDone: () => void }) {
  const [source, setSource] = useState("Procurement");
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [qty, setQty] = useState("1");
  const [cost, setCost] = useState("");
  const [vendor, setVendor] = useState("");
  // Opens on this person's own name, not the desk's shared login.
  const [askedBy, setAskedBy] = useState(lastAskedBy());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  // Typing a shelf line's SKU or name links the buy to that line, so receiving
  // lands on the same stock item the store counts.
  const pick = (value: string) => {
    const hit = items.find((i) => i.sku.toLowerCase() === value.toLowerCase() || i.name.toLowerCase() === value.toLowerCase());
    setName(hit ? hit.name : value);
    setSku(hit ? hit.sku : value);
  };

  const submit = async () => {
    const qtyNum = Number(qty);
    if (!name.trim()) { toast.error("What is being bought?"); return; }
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) { toast.error("Quantity must be a positive number."); return; }
    const costNum = cost.trim() ? Number(cost) : null;
    if (costNum !== null && (!Number.isFinite(costNum) || costNum < 0)) { toast.error("Estimated unit cost must be zero or more."); return; }
    const shelf = items.find((i) => i.sku.toLowerCase() === (sku || name).trim().toLowerCase());
    setBusy(true);
    try {
      await fetchApi("/procurement", {
        method: "POST",
        body: JSON.stringify({
          partName: name.trim(),
          sku: (sku || name).trim(),
          category: shelf?.category,
          itemId: shelf?.id,
          quantity: qtyNum,
          kind: "Part",
          status: "Requested",
          source,
          vendor: vendor.trim() || null,
          unitPrice: costNum,
          requestedBy: askedBy.trim() || null,
          note: note.trim() || null,
        }),
      });
      rememberAskedBy(askedBy);
      toast.success(`${name} raised for ${source}.`);
      onDone();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || "Could not raise that purchase.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Raise a purchase"
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] font-medium text-[#41556B]">Cancel</button>
          <button onClick={submit} disabled={busy} className="rounded-lg bg-[#1B2432] px-3.5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-60">
            {busy ? "Raising…" : "Raise PO"}
          </button>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Requested by desk" hint="Which department's request this is.">
          <select value={source} onChange={(e) => setSource(e.target.value)} className={inputCls}>
            {SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </Field>
        <Field label="Asked by" hint="Optional — the person or seat wanting it.">
          <input value={askedBy} onChange={(e) => setAskedBy(e.target.value)} className={inputCls} placeholder="e.g. TM, or a mechanic" />
        </Field>
        <Field label="Part or asset" hint="Type a shelf item or a new one-off part.">
          <input value={name} onChange={(e) => pick(e.target.value)} list="raise-parts" className={inputCls} placeholder="e.g. Tyre 315/80R22.5" />
          <datalist id="raise-parts">
            {items.slice(0, 400).map((i) => <option key={i.id} value={i.name}>{i.sku}</option>)}
          </datalist>
        </Field>
        <Field label="SKU / stock code" hint="Existing codes add to that line; a new code creates it on receiving.">
          <input value={sku} onChange={(e) => setSku(e.target.value)} className={inputCls} placeholder="Matches the shelf" />
        </Field>
        <Field label="Quantity"><input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="numeric" className={inputCls} /></Field>
        <Field label="Estimated unit cost (₦)" hint="Optional — what the buyer expects to pay.">
          <input value={cost} onChange={(e) => setCost(e.target.value)} inputMode="decimal" className={inputCls} placeholder="e.g. 45000" />
        </Field>
        <Field label="Vendor" hint="Optional — the supplier to buy from.">
          <input value={vendor} onChange={(e) => setVendor(e.target.value)} list="raise-vendors" className={inputCls} placeholder="Who supplies it" />
          <datalist id="raise-vendors">{vendors.map((v) => <option key={v.id} value={v.name} />)}</datalist>
        </Field>
        <Field label="Note" hint="Why it's needed, which truck, or the reference.">
          <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="Optional" />
        </Field>
      </div>
    </Modal>
  );
}

/**
 * SEND THE SPEND UP — vendor, quoted unit cost, then the Transport Manager.
 *
 * The API refuses a submission without both: the TM approves an amount from a
 * named supplier, not a blank. The quote is frozen there as the figure the
 * later receipt is measured against.
 */
function SendToTmModal({
  po,
  vendors,
  onClose,
  onDone,
}: {
  po: Po;
  vendors: Vendor[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [vendor, setVendor] = useState(po.vendor || "");
  const [price, setPrice] = useState(po.unitPrice != null ? String(po.unitPrice) : "");
  const [note, setNote] = useState(po.note || "");
  const [busy, setBusy] = useState(false);
  const total = Number(price || 0) * Number(po.receivedQty ?? po.quantity ?? 0);

  const submit = async () => {
    const quoted = Number(price);
    if (!vendor.trim()) {
      toast.error("Name the vendor this part is bought from.");
      return;
    }
    if (!Number.isFinite(quoted) || quoted <= 0) {
      toast.error("Enter the quoted unit cost — the TM approves an amount, not a blank.");
      return;
    }
    setBusy(true);
    try {
      await fetchApi(`/procurement/${po.id}/submit`, {
        method: "POST",
        body: JSON.stringify({ vendor: vendor.trim(), unitPrice: quoted, note }),
      });
      toast.success(`${poCode(po)} sent to the Transport Manager for approval.`);
      onDone();
    } catch (e: any) {
      toast.error(e?.message || "Could not send that PO for approval.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Send ${poCode(po)} to the Transport Manager`}
      subtitle={`${po.partName} × ${po.receivedQty ?? po.quantity}`}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] text-[#41556B]">
            {total > 0 ? money(total) + " to approve" : "quote the unit cost"}
          </p>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg border border-[#E2E8F0] px-3 py-2 text-[12.5px] font-medium text-[#41556B]">Cancel</button>
            <button onClick={submit} disabled={busy} className="rounded-lg bg-[#1B2432] px-3.5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-60">
              {busy ? "Sending…" : "Send for approval"}
            </button>
          </div>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Vendor" hint="Who the part is bought from.">
          <input
            list="po-vendors"
            value={vendor}
            onChange={(e) => setVendor(e.target.value)}
            className={inputCls}
            placeholder="e.g. Dangote Spare Parts"
          />
          <datalist id="po-vendors">
            {vendors.map((v) => (
              <option key={v.id} value={v.name} />
            ))}
          </datalist>
        </Field>
        <Field label="Quoted unit cost (₦)" hint="The price agreed with the vendor.">
          <input
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            inputMode="decimal"
            className={inputCls}
            placeholder="e.g. 18500"
          />
        </Field>
      </div>
      <div className="mt-3">
        <Field label="Note for the Transport Manager">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            className={inputCls}
            placeholder="Why this buy, or what the quote covers."
          />
        </Field>
      </div>
    </Modal>
  );
}
