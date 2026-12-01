/**
 * THE REQUEST HISTORY — read like the Disbursal Request table (owner word,
 * 25 Nov 2026).
 *
 * "See the way you did this request history should almost like this with dates
 * and time of who requested and who approved." So: the search and the period
 * sit on the header line, the body is one clean row per ask, and the bottom
 * strip totals them. Every name carries its own stamp — who asked and WHEN,
 * who approved and WHEN — because a queue is read on time, not on names.
 *
 * The rows come from the request ledger itself. In this yard a repair is not
 * closed by a job card; the workshop asks the store for the part and the store
 * issues it, so these are the real repair events, with the truck, the item, what
 * it was worth and the storeman who handed it over.
 */
import { Download, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { formatDateLines, formatTableDate } from "@/lib/fleetopsx/display-dates";
import type { InventoryRequisition } from "@/lib/fleetopsx/types";

const naira = (value: number) => `₦${Math.round(Number(value) || 0).toLocaleString("en-NG")}`;

const PERIODS = [
  { key: "7", label: "Last 7 days", days: 7 },
  { key: "30", label: "Last 30 days", days: 30 },
  { key: "90", label: "Last 90 days", days: 90 },
  { key: "365", label: "Last 12 months", days: 365 },
  { key: "all", label: "All time", days: 0 },
] as const;

type PeriodKey = (typeof PERIODS)[number]["key"];

type HistoryRow = {
  id: string;
  request: string;
  at: string;
  truck: string;
  part: string;
  /** The shelf code of the part (SKU) — the same code the store picks by. */
  code: string;
  qty: number;
  value: number;
  status: string;
  requestedBy: string;
  requestedAt: string;
  approvedBy: string;
  approvedAt: string;
  tmApprovedBy: string;
  tmApprovedAt: string;
  issuedBy: string;
  issuedAt: string;
};

/** The stage in the words the desks use, not the database's. */
const stageWord = (status: string) =>
  status === "Released"
    ? "Issued"
    : status === "Awaiting Pickup"
      ? "Awaiting store release"
      : status === "Awaiting Procurement"
        ? "Store to buy it"
        : status === "Awaiting Admin Approval"
          ? "Awaiting TM approval"
          : status === "Awaiting HOE Review"
            ? "Awaiting HOE review"
            : status === "Rejected"
              ? "Declined"
              : status;

const toneOf = (status: string) =>
  status === "Released"
    ? "bg-[#EAF7F3] text-[#127A45]"
    : status === "Rejected"
      ? "bg-[#FDECEA] text-[#B42318]"
      : "bg-[#FFF6E6] text-[#8A5A00]";

/** "24 Nov 2026" over "16:43" — the two-line stamp the tables use. */
function Stamp({ value }: { value?: string | null }) {
  if (!value) return <span className="text-[11.5px] text-[#B8BFC8]">—</span>;
  const day = formatTableDate(value);
  if (day === "—") return <span className="text-[11.5px] text-[#B8BFC8]">—</span>;
  return (
    <span className="block text-[11px] leading-[14px] text-[#8E95A1]">
      {day}
      <br />
      {formatDateLines(value).time}
    </span>
  );
}

export function MaintenanceRequestHistory({ requisitions }: { requisitions: InventoryRequisition[] }) {
  const [period, setPeriod] = useState<PeriodKey>("90");
  const [query, setQuery] = useState("");

  const cutoff = useMemo(() => {
    const days = PERIODS.find((p) => p.key === period)?.days ?? 0;
    if (!days) return 0;
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - (days - 1));
    return from.getTime();
  }, [period]);

  const rows = useMemo<HistoryRow[]>(() => {
    const q = query.trim().toLowerCase();
    return requisitions
      .filter((r) => String(r.status) !== "Cancelled")
      .map((r) => {
        const qty = Number(r.releasedQty ?? r.quantity ?? 0) || 0;
        const unit = Number(r.unitCost ?? 0) || 0;
        const released =
          r.releasedValue === null || r.releasedValue === undefined ? null : Number(r.releasedValue);
        return {
          id: r.id,
          request: String(r.requestGroup || ""),
          at: String(r.handoffAt || r.date || ""),
          truck: String(r.truckLabel || r.truckReg || "—"),
          part: String(r.part || "").trim(),
          code: String(r.itemSku || "").trim(),
          qty,
          value: released !== null && Number.isFinite(released) ? released : qty * unit,
          status: String(r.status || ""),
          requestedBy: String(r.mechanic || "").trim(),
          requestedAt: String(r.date || ""),
          approvedBy: String(r.reviewedBy || "").trim(),
          approvedAt: String(r.reviewedAt || ""),
          tmApprovedBy: String(r.tmApprovedBy || "").trim(),
          tmApprovedAt: String(r.tmApprovedAt || ""),
          issuedBy: String(r.pickedBy || "").trim(),
          issuedAt: String(r.handoffAt || ""),
        } satisfies HistoryRow;
      })
      .filter((row) => {
        if (!cutoff) return true;
        const at = new Date(row.at).getTime();
        return !Number.isNaN(at) && at >= cutoff;
      })
      .filter((row) => {
        if (!q) return true;
        return `${row.truck} ${row.part} ${row.code} ${row.requestedBy} ${row.approvedBy} ${row.tmApprovedBy} ${row.issuedBy} ${row.request}`
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }, [requisitions, cutoff, query]);

  const totals = useMemo(
    () => ({
      requests: rows.length,
      trucks: new Set(rows.map((r) => r.truck)).size,
      issued: rows.filter((r) => r.status === "Released").length,
      value: rows.reduce((sum, r) => sum + r.value, 0),
      pending: rows.filter((r) => r.status !== "Released" && r.status !== "Rejected").length,
    }),
    [rows],
  );

  const exportCsv = () => {
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const stamp = (name: string, at: string) =>
      name ? `${name} · ${formatTableDate(at)} ${formatDateLines(at).time}` : "";
    const csv = [
      [
        "Request",
        "Truck",
        "Item",
        "Item code",
        "Qty",
        "Value",
        "Stage",
        "Requested by",
        "Approved by",
        "TM approved",
        "Issued by",
      ],
      ...rows.map((r) => [
        r.request,
        r.truck,
        r.part,
        r.code,
        r.qty,
        r.value,
        stageWord(r.status),
        stamp(r.requestedBy, r.requestedAt),
        stamp(r.approvedBy, r.approvedAt),
        stamp(r.tmApprovedBy, r.tmApprovedAt),
        stamp(r.issuedBy, r.issuedAt),
      ]),
    ]
      .map((line) => line.map(esc).join(","))
      .join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "maintenance-request-history.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="rounded-[10px] border border-[#E2E5E9] bg-white">
      {/* HEADER LINE: what the sheet is, then search and period on the right. */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EDEFF2] px-4 py-3">
        <div className="flex items-center gap-2">
          <h4 className="text-[15px] font-semibold text-[#1B2432]">Request History</h4>
          <span className="grid h-[20px] min-w-[20px] place-items-center rounded-full bg-[#ED351D] px-1.5 text-[11px] font-semibold text-white">
            {totals.requests}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#A6ADB8]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search the request history"
              placeholder="Search truck, item or person"
              className="h-9 w-[250px] rounded-md border border-[#E2E5E9] bg-white pl-8 pr-2.5 text-[12.5px] text-[#1B2432] outline-none placeholder:text-[#A6ADB8] focus:border-[#1B2432]"
            />
          </div>
          <select
            value={period}
            onChange={(e) => setPeriod(e.target.value as PeriodKey)}
            aria-label="Period"
            className="h-9 rounded-md border border-[#E2E5E9] bg-white px-2.5 text-[12.5px] font-medium text-[#1B2432] outline-none focus:border-[#1B2432]"
          >
            {PERIODS.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={exportCsv}
            disabled={rows.length === 0}
            title="Export this history"
            className="grid size-9 place-items-center rounded-md bg-[#ED351D] text-white disabled:opacity-40"
          >
            <Download className="size-4" />
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="px-4 py-10 text-center">
          <p className="text-[14px] font-medium text-[#1B2432]">No request in this period</p>
          <p className="mx-auto mt-1 max-w-[440px] text-[12.5px] text-[#8E95A1]">
            A request appears here the moment the workshop asks the store for a part — with the
            truck, the quantity, who asked and who approved it.
          </p>
        </div>
      ) : (
        <>
          <div className="max-h-[560px] overflow-auto">
            <table className="w-full min-w-[1220px] border-collapse text-left">
              <thead className="sticky top-0 z-10 bg-white">
                <tr className="border-b border-[#EDEFF2] text-[12.5px] font-semibold text-[#1B2432]">
                  <th className="whitespace-nowrap px-4 py-2.5">Request</th>
                  <th className="whitespace-nowrap px-4 py-2.5">Truck</th>
                  <th className="px-4 py-2.5">Item</th>
                  <th className="whitespace-nowrap px-4 py-2.5">Qty</th>
                  <th className="whitespace-nowrap px-4 py-2.5">Value</th>
                  <th className="whitespace-nowrap px-4 py-2.5">Stage</th>
                  <th className="whitespace-nowrap px-4 py-2.5">Requested by</th>
                  <th className="whitespace-nowrap px-4 py-2.5">Approved by</th>
                  <th className="whitespace-nowrap px-4 py-2.5">TM approved</th>
                  <th className="whitespace-nowrap px-4 py-2.5">Issued by</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-[#F2F5F8] last:border-0">
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11.5px] text-[#5C6470]">
                      {r.request || "—"}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-[#1B2432]">
                      {r.truck}
                    </td>
                    <td className="px-4 py-2.5 text-[12.5px] text-[#1B2432]">
                      <span className="block">{r.part}</span>
                      {/* THE PART'S OWN CODE (owner word, 25 Nov 2026) — the same
                          code the store picks the line by. */}
                      <span className="block font-mono text-[10.5px] leading-[13px] text-[#8E95A1]">
                        {r.code || "—"}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] tabular-nums text-[#41556B]">
                      {r.qty.toLocaleString("en-NG")}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] tabular-nums text-[#1B2432]">
                      {r.value > 0 ? naira(r.value) : "—"}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${toneOf(r.status)}`}
                      >
                        {stageWord(r.status)}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="block text-[12.5px] font-medium text-[#1B2432]">
                        {r.requestedBy || "—"}
                      </span>
                      <Stamp value={r.requestedAt} />
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="block text-[12.5px] font-medium text-[#1B2432]">
                        {r.approvedBy || "—"}
                      </span>
                      <Stamp value={r.approvedAt} />
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="block text-[12.5px] font-medium text-[#1B2432]">
                        {r.tmApprovedBy || "—"}
                      </span>
                      <Stamp value={r.tmApprovedAt} />
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="block text-[12.5px] font-medium text-[#1B2432]">
                        {r.issuedBy || "—"}
                      </span>
                      <Stamp value={r.issuedAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* THE STRIP UNDER THE SHEET — the totals the desk reads without counting. */}
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 rounded-b-[10px] bg-[#F7F8FA] px-4 py-2.5 text-[12.5px] text-[#5C6470]">
            <span>
              Requests: <span className="font-semibold text-[#1B2432]">{totals.requests}</span>
            </span>
            <span>
              Trucks: <span className="font-semibold text-[#1B2432]">{totals.trucks}</span>
            </span>
            <span>
              Issued: <span className="font-semibold text-[#1B2432]">{totals.issued}</span>
            </span>
            <span>
              Still pending: <span className="font-semibold text-[#1B2432]">{totals.pending}</span>
            </span>
            <span>
              Value: <span className="font-semibold text-[#ED351D]">{naira(totals.value)}</span>
            </span>
          </div>
        </>
      )}
    </div>
  );
}
