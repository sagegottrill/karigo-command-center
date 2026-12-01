import { createFileRoute, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { authService, lubricantService } from "@/lib/fleetopsx/services";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";
import { PAGE_SIZE } from "@/lib/fleetopsx/pagination";
import { matchesFields } from "@/lib/fleetopsx/search-match";
import {
  approvalGate,
  csvStamp,
  formatMoney,
  formatQuantity,
  jobLocation,
  LUBRICANT_RANGES,
  lubricantUnit,
  resolveVehicle,
  withinRange,
  type LubricantDisbursalRow,
  type LubricantOverview,
  type LubricantRequestRow,
  type LubricantRange,
} from "@/lib/fleetopsx/lubricant";
import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  exportCsv,
  LubricantSearch,
  LubricantTableFooter,
} from "@/components/fleetopsx/lubricant-ui";
import { TmLubricant } from "@/components/fleetopsx/tm-lubricant";
import { formatDateLines } from "@/lib/fleetopsx/display-dates";
import { cn } from "@/lib/utils";

/**
 * Who may see the money.
 *
 * The department dispenses litres; only the Transport Manager, Accounts and the
 * platform see what those litres cost. Fleet Operations has nothing to do with
 * the Lubricant module — it was removed from their portal entirely.
 */
const ALLOWED = [
  "Transport Manager",
  "Platform Admin",
  "Accounts",
  "Accountant",
];

export const Route = createFileRoute("/workspace/app/lubricant")({
  /**
   * ?draw=<id> — WHICH TANK DRAW THE BELL SENT HIM FOR (18 Nov 2026).
   *
   * The HOE-validated notification used to open /active-dispatch/<draw id>, a
   * dispatch page that has no such dispatch and no authorise control on it. It
   * now opens this board and names the draw, so the row is highlighted and
   * scrolled to instead of the reader hunting for it.
   */
  validateSearch: (search: Record<string, unknown>): { draw?: string } => ({
    draw: typeof search.draw === "string" && search.draw ? search.draw : undefined,
  }),
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    if (!authService.getRoles().some((r: string) => ALLOWED.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  head: () => ({
    meta: [
      { title: "Lubricant | FleetOpsX" },
      {
        name: "description",
        content:
          "Diesel and gas in the tank, what was dispensed each day and what it cost, by company and truck.",
      },
    ],
  }),
  component: LubricantReportPage,
});

const REPORT_GRID =
  "grid grid-cols-[minmax(104px,0.85fr)_minmax(0,0.95fr)_minmax(0,0.95fr)_minmax(0,0.8fr)_minmax(0,0.9fr)_minmax(0,1fr)_minmax(0,0.95fr)]";

function ReportDate({ value }: { value?: string | null }) {
  const { date, time } = formatDateLines(value);
  return (
    <span className="min-w-0 text-[14px] leading-4 text-[#5C6470]">
      {date}
      {time && <span className="block text-[12px] text-[#627084]">{time}</span>}
    </span>
  );
}

function StatBox({
  label,
  value,
  unit,
  note,
  accent,
}: {
  label: string;
  value: string;
  unit?: string;
  note?: string;
  accent?: "amber" | "green" | "plain";
}) {
  return (
    <div className="flex flex-col gap-3 rounded-[10px] border border-[#E2E5E9] bg-white p-4 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
      <span className="text-[11.4px] uppercase leading-4 tracking-[0.4px] text-[#627084]">
        {label}
      </span>
      <span className="flex items-end gap-1.5">
        <span className="text-[26px] font-semibold leading-7 tabular-nums text-[#141A1F]">
          {value}
        </span>
        {unit && (
          <span className="pb-0.5 text-[11.4px] uppercase tracking-[0.4px] text-[#627084]">
            {unit}
          </span>
        )}
      </span>
      {note && (
        <span
          className={cn(
            "text-[11.5px] tracking-[0.4px]",
            accent === "amber"
              ? "text-[#ED351D]"
              : accent === "green"
                ? "text-emerald-600"
                : "text-[#627084]",
          )}
        >
          {note}
        </span>
      )}
    </div>
  );
}

function LubricantReportPage() {
  // Read unconditionally (a hook cannot sit after the role branch below).
  const { draw: focusDraw } = Route.useSearch();
  const [overview, setOverview] = useState<LubricantOverview | null>(null);
  const [rows, setRows] = useState<LubricantDisbursalRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [range, setRange] = useState<LubricantRange>("All time");
  const [companies, setCompanies] = useState<string[]>([]);
  const [companyMenu, setCompanyMenu] = useState(false);
  const [page, setPage] = useState(0);
  /** The TM's diesel asks, read by his release gate — the department's queue. */
  const [asks, setAsks] = useState<LubricantRequestRow[]>([]);
  const [queuePage, setQueuePage] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const [next, history, pending] = await Promise.all([
        lubricantService.overview(),
        lubricantService.disbursals(),
        lubricantService.requests().catch(() => [] as LubricantRequestRow[]),
      ]);
      setOverview(next);
      setRows(history);
      setAsks(pending);
    } catch (err) {
      if (loading)
        toast.error(err instanceof Error ? err.message : "Failed to load the lubricant report.");
    } finally {
      setLoading(false);
    }
  }, [loading]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useAutoRefresh(() => void refresh(), []);

  const isTm = authService.getRoles().includes("Transport Manager");
  /*
   * WAITING means the TM has not cleared the dispatch yet (Requested /
   * Approved / Awaiting Approval). It used to mean "no legacy litres blob on
   * the trip", which stacked every Scheduled and in-transit dispatch into
   * this queue forever — the pump only needs the approval gate, and the
   * gate is the status: his final approval IS the release.
   */
  const waitingAsks = useMemo(() => asks.filter((a) => approvalGate(a) === "waiting"), [asks]);
  const waitingForRelease = waitingAsks.length;
  const queuePageCount = Math.max(1, Math.ceil(waitingAsks.length / PAGE_SIZE));
  const safeQueuePage = Math.min(queuePage, queuePageCount - 1);
  const queueRows = waitingAsks.slice(safeQueuePage * PAGE_SIZE, (safeQueuePage + 1) * PAGE_SIZE);

  /** Every company that has ever been dispensed to, so the filter can offer them. */
  const companyOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const r of rows) {
      const name = String(r.trip?.customer ?? "").trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!seen.has(key)) seen.set(key, name);
    }
    return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const want = companies.map((c) => c.toLowerCase());
    return rows.filter((row) => {
      if (!withinRange(row.createdAt, range)) return false;
      const company = String(row.trip?.customer ?? "").trim();
      if (want.length && !want.includes(company.toLowerCase())) return false;
      if (!q) return true;
      const v = resolveVehicle(row);
      // A truck code is matched as a code: P092 finds P092's draws only.
      return matchesFields(
        [
          row.reference,
          v.capNumber,
          v.plate,
          v.driverName,
          v.bodyType,
          row.fuelType,
          company,
          row.dropoff,
        ],
        query,
      );
    });
  }, [rows, query, range, companies]);

  const totals = useMemo(() => {
    const litres: Record<string, number> = {};
    let amount = 0;
    for (const r of filtered) {
      litres[r.fuelType] = (litres[r.fuelType] ?? 0) + r.quantity;
      amount += r.amount;
    }
    return { litres, amount };
  }, [filtered]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const slice = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  const diesel = overview?.stocks.find((s) => s.fuelType === "Diesel");
  const gas = overview?.stocks.find((s) => s.fuelType === "Gas");
  const dayLitres = (overview?.daily.litres.Diesel ?? 0) + (overview?.daily.litres.Gas ?? 0);

  /*
   * THE TRANSPORT MANAGER GETS HIS OWN TWO SCREENS.
   *
   * The board below is the department's: it asks what was pumped and hands
   * litres out. He needs the other side of the counter — what each tank holds,
   * what it was bought for and drawn against, and every litre the department
   * logged. Same route, same data, different job:
   * placed after every hook so the hook order never depends on the role.
   */
  if (isTm) return <TmLubricant focusDraw={focusDraw} />;

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:gap-[30px] md:p-[30px] md:pb-[30px]">
      <div className="flex flex-col gap-[5px]">
        <h2 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#141A1F] md:text-[24px] md:font-medium md:leading-8 md:text-[#1B2432]">
          Lubricant
        </h2>
        <p className="text-[12px] uppercase tracking-[0.4px] text-[#5C6470] md:text-[11.4px] md:text-[rgba(92,100,112,0.6)]">
          What is in the tank, what was dispensed today and what it cost
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatBox
          label="Total Diesel Available"
          value={formatQuantity(diesel?.quantity ?? 0)}
          unit="litres"
          note={
            diesel?.low
              ? `Below the ${formatQuantity(diesel?.minLevel ?? 0)} L minimum`
              : "Above minimum"
          }
          accent={diesel?.low ? "amber" : "green"}
        />
        <StatBox
          label="Total Gas Available"
          value={formatQuantity(gas?.quantity ?? 0)}
          unit="kg"
          note={
            gas?.low
              ? `Below the ${formatQuantity(gas?.minLevel ?? 0)} KG minimum`
              : "Above minimum"
          }
          accent={gas?.low ? "amber" : "green"}
        />
        <StatBox
          label="Diesel & Gas Dispensed Today"
          value={formatQuantity(dayLitres)}
          unit="litres / kg"
          note={`${formatMoney(overview?.daily.amount ?? 0)} today`}
        />
        <StatBox
          label="Trucks Dispensed Today"
          value={formatQuantity(overview?.daily.trucks ?? 0)}
          unit="trucks"
          note={`${formatQuantity(waitingForRelease)} still waiting for lubricant`}
          accent={(overview?.counts.requests ?? 0) > 0 ? "amber" : "plain"}
        />
      </div>

      {waitingAsks.length > 0 ? (
        <div className="flex flex-col gap-3 rounded-[10px] border border-[#E2E5E9] bg-white p-4 shadow-[0px_4px_16px_rgba(12,12,13,0.05)] md:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <h3 className="text-[16px] font-medium text-[#1B2432]">
                Awaiting the Transport Manager ({waitingAsks.length})
              </h3>
              <p className="text-[12px] text-[#5C6470]">
                Dispatches he has not approved yet — his approval is the release that clears the
                pump.
              </p>
            </div>
          </div>
          <div className="flex flex-col divide-y divide-[#E2E5E9]">
            {queueRows.map((ask) => (
              <div key={ask.id} className="flex flex-wrap items-center gap-3 py-2.5">
                <span className="min-w-0 flex-1 text-[13.5px] text-[#344256]">
                  {ask.request.quantity.toLocaleString("en-NG")} {ask.request.fuelType === "Gas" ? "kg" : "L"} ·{" "}
                  {ask.customer || "—"} · {ask.dropoff || "—"}
                </span>
                <span className="shrink-0 rounded-full bg-[#F1F2F4] px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">
                  {ask.status || "Requested"}
                </span>
              </div>
            ))}
          </div>
          {waitingAsks.length > PAGE_SIZE ? (
            <div className="flex flex-wrap items-center gap-2.5 border-t border-[#E2E5E9] pt-4">
              <span className="text-[13.5px] font-semibold tabular-nums text-[#1B2432]">
                {safeQueuePage * PAGE_SIZE + 1} -{" "}
                {Math.min((safeQueuePage + 1) * PAGE_SIZE, waitingAsks.length)}
              </span>
              <span className="text-[13.5px] font-semibold text-[#1B2432]">
                of {waitingAsks.length} awaiting approval
              </span>
              <div className="ml-2 flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={safeQueuePage === 0}
                  onClick={() => setQueuePage((p) => Math.max(0, p - 1))}
                  className="grid size-8 place-items-center rounded-[2px] border border-[#627084] disabled:opacity-40"
                  aria-label="Previous page"
                >
                  <ChevronLeft className="size-[18px] text-[#627084]" />
                </button>
                <button
                  type="button"
                  disabled={safeQueuePage + 1 >= queuePageCount}
                  onClick={() => setQueuePage((p) => p + 1)}
                  className="grid size-8 place-items-center rounded-[2px] border border-[#627084] disabled:opacity-40"
                  aria-label="Next page"
                >
                  <ChevronRight className="size-[18px] text-[#627084]" />
                </button>
              </div>
              <span className="text-[12.5px] text-[#5C6470]">
                Page {safeQueuePage + 1} of {queuePageCount}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-4 rounded-[10px] border border-[#E2E5E9] bg-white p-4 shadow-[0px_4px_16px_rgba(12,12,13,0.05)] md:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-[17px] font-semibold tracking-[0.4px] text-[#1B2432]">
            Dispensed Lubricant
          </h3>
          <div className="flex flex-wrap items-center gap-3">
            <select
              value={range}
              onChange={(e) => {
                setRange(e.target.value as LubricantRange);
                setPage(0);
              }}
              aria-label="Date range"
              className="h-10 rounded border border-[#E2E5E9] bg-white px-3 text-[13.5px] text-[#141A1F] outline-none focus:border-[#1B2432]"
            >
              {LUBRICANT_RANGES.filter((r) => r !== "Today").map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>

            <div className="relative">
              <button
                type="button"
                onClick={() => setCompanyMenu((v) => !v)}
                aria-expanded={companyMenu}
                className={cn(
                  "flex h-10 items-center gap-2 rounded border bg-white px-3 text-[13.5px] tracking-[0.4px]",
                  companies.length
                    ? "border-[#ED351D] text-[#ED351D]"
                    : "border-[#E2E5E9] text-[#141A1F]",
                )}
              >
                {companies.length === 0
                  ? "All companies"
                  : companies.length === 1
                    ? companies[0]
                    : `${companies[0]} +${companies.length - 1}`}
                <span aria-hidden>▾</span>
              </button>
              {companyMenu && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setCompanyMenu(false)} />
                  <div className="absolute right-0 z-40 mt-1 max-h-[280px] w-[240px] overflow-auto rounded-lg border border-[#E2E5E9] bg-white p-2 shadow-[0px_8px_24px_rgba(12,12,13,0.15)]">
                    <button
                      type="button"
                      onClick={() => {
                        setCompanies([]);
                        setPage(0);
                      }}
                      className="mb-1 w-full rounded px-2 py-1.5 text-left text-[13px] text-[#5C6470] hover:bg-[#F1F2F4]"
                    >
                      All companies
                    </button>
                    {companyOptions.length === 0 && (
                      <p className="px-2 py-1.5 text-[12.5px] text-[#9AA1AC]">
                        No company has been dispensed to yet.
                      </p>
                    )}
                    {companyOptions.map((name) => {
                      const ticked = companies.some((c) => c.toLowerCase() === name.toLowerCase());
                      return (
                        <label
                          key={name}
                          className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[13px] text-[#141A1F] hover:bg-[#F1F2F4]"
                        >
                          <input
                            type="checkbox"
                            checked={ticked}
                            onChange={() => {
                              setCompanies((prev) =>
                                ticked
                                  ? prev.filter((c) => c.toLowerCase() !== name.toLowerCase())
                                  : [...prev, name],
                              );
                              setPage(0);
                            }}
                            className="size-4 accent-[#ED351D]"
                          />
                          {name}
                        </label>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            <LubricantSearch
              value={query}
              onChange={(v) => {
                setQuery(v);
                setPage(0);
              }}
              placeholder="Search truck (cap or plate), driver…"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[880px]">
            <div
              className={cn(
                "items-center gap-x-3 border-b border-[#E2E5E9] py-[15px]",
                REPORT_GRID,
              )}
            >
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Date Approved
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Truck
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Driver
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Quantity
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Amount
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Company
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Dispatch ID
              </span>
            </div>

            {loading && rows.length === 0 ? (
              <p className="py-8 text-center text-[13.5px] text-[#5C6470]">
                Loading lubricant report…
              </p>
            ) : slice.length === 0 ? (
              <p className="py-8 text-center text-[13.5px] text-[#5C6470]">
                {rows.length === 0
                  ? "Nothing has been dispensed yet. Every disbursal the Lubricant department logs appears here with what it cost."
                  : "No disbursal matches this filter."}
              </p>
            ) : (
              slice.map((row) => {
                const v = resolveVehicle(row);
                return (
                  <div
                    key={row.id}
                    className={cn(
                      "items-center gap-x-3 border-b border-[#E2E5E9] py-2.5 last:border-b-0",
                      REPORT_GRID,
                    )}
                  >
                    <ReportDate value={row.trip?.approvedAt ?? row.createdAt} />
                    <span className="truncate text-[13px] tracking-[0.4px] text-[#627084]">
                      {v.capNumber === "—" ? "—" : `${v.capNumber} (${v.plate})`}
                    </span>
                    <span className="truncate text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                      {v.driverName}
                    </span>
                    <span className="flex items-baseline gap-1.5 truncate">
                      <span className="text-[14px] font-medium tabular-nums text-[#141A1F]">
                        {formatQuantity(row.quantity)}
                      </span>
                      <span className="text-[10.5px] uppercase tracking-[0.4px] text-[#627084]">
                        {lubricantUnit(row.fuelType)}
                      </span>
                    </span>
                    <span className="truncate text-[14px] font-medium tabular-nums text-[#141A1F]">
                      {formatMoney(row.amount)}
                    </span>
                    <span className="truncate text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                      {row.trip?.customer || jobLocation(row.trip)}
                    </span>
                    <span className="truncate text-[14px] font-medium tracking-[0.4px] text-[#1B2432]">
                      {row.reference}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {filtered.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 rounded-lg bg-[#F1F2F4] px-4 py-3">
            {(["Diesel", "Gas"] as const).map((t) => (
              <span key={t} className="text-[12.5px] tracking-[0.4px] text-[#5C6470]">
                {t}:{" "}
                <span className="font-semibold tabular-nums text-[#141A1F]">
                  {formatQuantity(totals.litres[t] ?? 0)}
                </span>{" "}
                {lubricantUnit(t).toLowerCase()}
              </span>
            ))}
            <span className="text-[12.5px] tracking-[0.4px] text-[#5C6470]">
              Total litres:{" "}
              <span className="font-semibold tabular-nums text-[#141A1F]">
                {formatQuantity((totals.litres.Diesel ?? 0) + (totals.litres.Gas ?? 0))}
              </span>
            </span>
            <span className="text-[12.5px] tracking-[0.4px] text-[#5C6470]">
              Total cost:{" "}
              <span className="font-semibold tabular-nums text-[#ED351D]">
                {formatMoney(totals.amount)}
              </span>
            </span>
          </div>
        )}

        <LubricantTableFooter
          from={filtered.length === 0 ? 0 : safePage * PAGE_SIZE + 1}
          to={Math.min((safePage + 1) * PAGE_SIZE, filtered.length)}
          total={filtered.length}
          page={safePage}
          pageCount={pageCount}
          onPrev={() => setPage((p) => Math.max(0, p - 1))}
          onNext={() => setPage((p) => p + 1)}
          onExport={() =>
            exportCsv(
              "lubricant-dispensed.csv",
              [
                "Date Approved",
                "Truck (Cap)",
                "Truck Plate",
                "Driver",
                "Lubricant",
                "Quantity",
                "Unit",
                "Rate per litre",
                "Amount",
                "Company",
                "Dispatch ID",
                "Dispensed by",
                "Dispensed At",
              ],
              filtered.map((r) => {
                const v = resolveVehicle(r);
                return [
                  csvStamp(r.trip?.approvedAt ?? r.createdAt),
                  v.capNumber,
                  v.plate,
                  v.driverName,
                  r.fuelType,
                  r.quantity,
                  lubricantUnit(r.fuelType),
                  r.unitPrice,
                  r.amount,
                  r.trip?.customer ?? "",
                  r.reference,
                  r.dispensedBy,
                  csvStamp(r.createdAt),
                ];
              }),
            )
          }
        />
      </div>
    </div>
  );
}
