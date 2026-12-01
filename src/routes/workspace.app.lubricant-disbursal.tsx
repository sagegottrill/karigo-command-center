import { createFileRoute, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { authService, lubricantService } from "@/lib/fleetopsx/services";
import {
  liveDispenseFuelRequest,
  liveListFuelDesk,
  liveSetFuelRequestStatus,
  type FuelDesk,
} from "@/lib/fleetopsx/live-api";
import type { FuelRequest } from "@/lib/fleetopsx/types";
import { fuelBadge, tmAuthorizableFuel } from "@/lib/fleetopsx/request-status";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";
import { PAGE_SIZE } from "@/lib/fleetopsx/pagination";
import { matchesFields } from "@/lib/fleetopsx/search-match";
import {
  approvalGate,
  csvStamp,
  formatQuantity,
  lubricantDispatchId,
  lubricantUnit,
  lubricantWithQuantity,
  resolveVehicle,
  type LubricantOverview,
  type LubricantRequestRow,
} from "@/lib/fleetopsx/lubricant";
import {
  DispatchDetailsModal,
  exportCsv,
  LubricantSearch,
  LubricantTableFooter,
  printDisbursalTicket,
} from "@/components/fleetopsx/lubricant-ui";
import { FilterButton } from "@/components/fleetopsx/filter-button";
import {
  CustomRangePicker,
  PeriodFilter,
  SummaryBar,
  inWindow,
  resolvePeriod,
  useCustomRange,
} from "@/lib/fleetopsx/report-kit";
import { RowActionMenu } from "@/components/fleetopsx/row-action-menu";
import { cn } from "@/lib/utils";

// Fleet Operations has nothing to do with the Lubricant module — removed from
// their portal entirely, so the gate no longer lets them in.
const ALLOWED = [
  "Lubricant",
  "Lubricant Manager",
  "Lubricant Operations",
  "Inventory",
  "Fuel Manager",
  "Transport Manager",
  "Platform Admin",
];

export const Route = createFileRoute("/workspace/app/lubricant-disbursal")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    if (!authService.getRoles().some((r: string) => ALLOWED.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  head: () => ({
    meta: [
      { title: "Disburse Request | FleetOpsX" },
      { name: "description", content: "Dispense diesel and gas against an active dispatch." },
    ],
  }),
  component: LogDisbursalPage,
});

/**
 * The register the department drew: what left the tank and where it went.
 * Dispatch ID leads (the job is identified by its ticket), and the row closes
 * with the lubricant itself — fuel and quantity in one cell, "Diesel (60)".
 */
const REQUEST_GRID =
  "grid grid-cols-[minmax(110px,0.9fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.85fr)_minmax(0,1fr)_minmax(0,0.95fr)_minmax(0,0.85fr)_44px]";

type FuelFilter = "All" | "Diesel" | "Gas";
const FUEL_FILTERS: readonly FuelFilter[] = ["All", "Diesel", "Gas"];

/**
 * WHOSE DISPATCH PAYS FOR THESE LITRES.
 *
 * The API stamps every draw with the truck head it names (`truckLabel` = cap +
 * plate, `capNumber` = the cap alone). The desk needs it on the row: an internal
 * draw poured against a truck on a load becomes a line on that dispatch's cost
 * sheet, so who is paying is part of reading the draw, not a lookup afterwards.
 */
function truckHeadOf(r: FuelRequest): string | null {
  return r.truckLabel || r.capNumber || r.plateNumber || null;
}

/** "03 Oct, 14:32" — when the draw was raised, so the oldest ask reads first. */
function deskStamp(iso: string) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function LogDisbursalPage() {
  const [requests, setRequests] = useState<LubricantRequestRow[]>([]);
  const [overview, setOverview] = useState<LubricantOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [fuelFilter, setFuelFilter] = useState<FuelFilter>("All");
  const [page, setPage] = useState(0);
  const [active, setActive] = useState<LubricantRequestRow | null>(null);
  /** Whether the row was opened to read, or to pour straight away. */
  const [activeStep, setActiveStep] = useState<"details" | "log">("details");
  const [menuFor, setMenuFor] = useState<string | null>(null);

  /**
   * The tank draws themselves — a request the Transport Manager (or the gate,
   * or a mechanic) raises never touches a dispatch, so the ticket queue above
   * can never show it. It belongs on the SAME screen the attendant works from,
   * because the pump that pours for a partner's truck is the pump that answers
   * this.
   */
  const [desk, setDesk] = useState<FuelDesk | null>(null);
  const [deskAction, setDeskAction] = useState<{
    row: FuelRequest;
    action: "Authorized" | "Declined";
  } | null>(null);
  const [declineReason, setDeclineReason] = useState("");
  const [acting, setActing] = useState(false);
  /** The pour itself: which cleared draw the pump is working, and how much. */
  const [pumpFor, setPumpFor] = useState<FuelRequest | null>(null);
  const [pumpQty, setPumpQty] = useState("");
  const [pumping, setPumping] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [rows, next, deskRows] = await Promise.all([
        lubricantService.requests(),
        lubricantService.overview(),
        // The desk queue is a second source; if it is unavailable the dispatch
        // register above must still load.
        liveListFuelDesk().catch(() => null),
      ]);
      setRequests(rows);
      setOverview(next);
      setDesk(deskRows);
    } catch (err) {
      if (loading)
        toast.error(err instanceof Error ? err.message : "Failed to load the disbursal requests.");
    } finally {
      setLoading(false);
    }
  }, [loading]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useAutoRefresh(() => void refresh(), []);

  /** The queue's own time frame — presets or a custom 1 – 15 Sept pair. */
  const [periodFilter, setPeriodFilter] = useState<string>("All time");
  const rangeCustom = useCustomRange();
  const range = useMemo(
    () => resolvePeriod(periodFilter, rangeCustom.custom),
    [periodFilter, rangeCustom.custom],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return requests.filter((r) => {
      if (fuelFilter !== "All" && r.request?.fuelType !== fuelFilter) return false;
      if (!inWindow(r.approvedAt ?? r.createdAt, range)) return false;
      if (!q) return true;
      const v = resolveVehicle(r);
      // A truck code is matched as a code: P092 finds P092's draws only.
      return matchesFields(
        [
          lubricantDispatchId(r),
          r.reference,
          v.capNumber,
          v.plate,
          v.driverName,
          v.driverPhone,
          r.truckReg,
          r.customer,
          r.dropoff,
          r.status,
          r.request?.fuelType,
        ],
        query,
      );
    });
  }, [requests, query, fuelFilter, range]);

  /**
   * The queue is APPROVED TICKETS ONLY (PRD §2/§3): a row joins it the moment
   * the Transport Manager releases litres, not when the trip is dispatched.
   * What still waits stays visible as a count, never as an attendable row.
   */
  const ready = useMemo(() => filtered.filter((r) => approvalGate(r) === "released"), [filtered]);
  const waitingCount = filtered.length - ready.length;

  /** The queue's footer: tickets attendable now, per fuel, litres to pour. */
  const queueSummary = (
    <SummaryBar
      items={[
        { label: "Tickets", value: String(ready.length) },
        {
          label: "Diesel",
          value: `${formatQuantity(
            ready
              .filter((r) => r.request?.fuelType === "Diesel")
              .reduce((s, r) => s + Number(r.request?.quantity ?? 0), 0),
          )} L`,
        },
        {
          label: "Gas",
          value: `${formatQuantity(
            ready
              .filter((r) => r.request?.fuelType === "Gas")
              .reduce((s, r) => s + Number(r.request?.quantity ?? 0), 0),
          )} KG`,
        },
        ...(waitingCount > 0 ? [{ label: "Waiting on the TM", value: String(waitingCount) }] : []),
      ]}
    />
  );

  const pageCount = Math.max(1, Math.ceil(ready.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const slice = ready.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
  const stocks = overview?.stocks ?? [];
  const prices = overview?.prices ?? {};

  /** Waiting first, then what is cleared to pour, then what the pump poured
   * today — one ledger from ask to litres-out, so the attendant can always
   * find where a draw stands. */
  const deskRows = useMemo(
    () => [
      ...(desk?.waiting ?? []),
      ...(desk?.awaitingTm ?? []),
      ...(desk?.cleared ?? []),
      ...(desk?.today ?? []),
    ],
    [desk],
  );
  /** Waiting on the TM's word: the desk's own queue plus what Engineering has
   *  already cleared — both carry an Authorize button on this screen. */
  const deskWaiting = (desk?.waiting.length ?? 0) + (desk?.awaitingTm.length ?? 0);
  const deskCleared = desk?.cleared.length ?? 0;
  const deskPouredToday = desk?.today.length ?? 0;
  /**
   * A STORE DRAW IS NOT THE DESK'S WORK YET (owner word, 17 Nov 2026).
   *
   * Internal draws go to the Head of Engineering before anyone at the pump may
   * touch them, and the API sends them in their own list (`withEngineering`) so
   * they are never counted in `waiting`. Leaving that list unread hid the draw
   * from this screen altogether — a desk looking for the store's diesel found
   * nothing at all. It is shown here as its own group, named for where it is,
   * with no action but reading until Engineering clears it.
   */
  const deskWithEngineering = desk?.withEngineering ?? [];

  /** The pump — the one action that moves the tank. Authorized rows pour as
   * cleared; a Requested row (cleared at the nozzle) is authorized on the way
   * through, stamped by the server, never skipped. */
  const pourFromPump = async () => {
    if (!pumpFor) return;
    const litres = Number(pumpQty);
    if (!Number.isFinite(litres) || litres <= 0) {
      toast.error("How many litres left the pump? Type the poured quantity.");
      return;
    }
    setPumping(true);
    try {
      const row = await liveDispenseFuelRequest(pumpFor.id, { quantity: litres });
      toast.success(
        `${row.reference} dispensed — ${formatQuantity(row.quantity)} ${row.unit} of ${row.fuelType} left the tank (₦${Number(row.amount ?? 0).toLocaleString()}).`,
      );
      setPumpFor(null);
      setPumpQty("");
      window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The dispense did not save.");
    } finally {
      setPumping(false);
    }
  };

  const applyDeskDecision = async () => {
    if (!deskAction) return;
    const { row, action } = deskAction;
    setActing(true);
    try {
      await liveSetFuelRequestStatus(
        row.id,
        action,
        action === "Declined" ? declineReason.trim() : undefined,
      );
      toast.success(
        action === "Authorized"
          ? `${row.reference} cleared — ${formatQuantity(row.quantity)} ${row.unit} of ${row.fuelType} is released to draw.`
          : `${row.reference} declined${declineReason.trim() ? " — the raiser sees the reason" : ""}.`,
      );
      setDeskAction(null);
      setDeclineReason("");
      window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The decision did not save.");
    } finally {
      setActing(false);
    }
  };

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:gap-[30px] md:p-[30px] md:pb-[30px]">
      <div className="flex flex-col gap-[5px]">
        <h2 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#141A1F] md:text-[24px] md:font-medium md:leading-8 md:text-[#1B2432]">
          Disburse Request
        </h2>
        <p className="text-[12px] uppercase tracking-[0.4px] text-[#5C6470] md:text-[11.4px] md:text-[rgba(92,100,112,0.6)]">
          Log disbursement for active dispatch
        </p>
      </div>

      {/*
       * The OTHER thing the pump answers: tank draws that never touch a trip.
       * The Transport Manager raises them from his own portal (or the gate, or a
       * mechanic), and until now only the bell and the mobile worklist carried
       * them — the attendant working THIS screen could scroll past one forever.
       * Same pump, same queue, same screen as the diesel that goes to partners.
       */}
      <section className="flex flex-col gap-3 rounded-[10px] border border-[#E2E5E9] bg-white p-4 shadow-[0px_4px_16px_rgba(12,12,13,0.05)] md:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E5E9] pb-3">
          <div className="flex items-center gap-2">
            <h3 className="text-[17px] font-semibold tracking-[0.4px] text-[#1B2432]">
              Fuel requests at the desk
            </h3>
            {deskWaiting > 0 && (
              <span className="grid h-6 min-w-6 place-items-center rounded-[10px] bg-[#ED351D] px-1.5 text-[12px] font-medium text-white">
                {deskWaiting}
              </span>
            )}
          </div>
          <p className="text-[12.5px] tracking-[0.4px] text-[#5C6470]">
            {deskWaiting > 0
              ? `${formatQuantity(deskWaiting)} waiting on your word · ${formatQuantity(deskCleared)} cleared to draw`
              : deskCleared > 0
                ? `${formatQuantity(deskCleared)} cleared to draw — the pump pours these`
                : deskPouredToday > 0
                  ? `${formatQuantity(deskPouredToday)} poured today — the pump is quiet`
                  : "tank draws from the Transport Manager, the gate and the mechanic"}
            {deskWithEngineering.length > 0
              ? ` · ${formatQuantity(deskWithEngineering.length)} still with the Head of Engineering`
              : ""}
          </p>
        </div>

        {deskRows.length === 0 ? (
          <p className="py-4 text-center text-[13.5px] text-[#5C6470]">
            {desk === null
              ? "Loading the desk queue…"
              : "No fuel request is waiting. The moment the Transport Manager raises one, it appears here."}
          </p>
        ) : (
          <div className="flex flex-col">
            {deskRows.map((r) => {
              // Engineering draws travel HOE → TM → desk: only HOE-approved (or
              // non-engineering) rows are authorisable here. A Requested
              // engineering draw waits on the Head of Engineering, not the pump.
              const waiting = tmAuthorizableFuel(r);
              // A partner's draw carries no targetType and is not Engineering's:
              // name the stage it is actually waiting on.
              const badge =
                r.awaitingEngineering || r.raisedByPartner ? fuelBadge(r).label : r.status;
              return (
                <div
                  key={r.id}
                  className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-[#E2E5E9] py-2.5 last:border-b-0"
                >
                  <span className="w-[86px] shrink-0 text-[14px] font-medium tabular-nums tracking-[0.4px] text-[#1B2432]">
                    {r.reference}
                  </span>
                  <span className="shrink-0 text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                    {r.fuelType} · {formatQuantity(r.quantity)} {r.unit}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded px-2 py-1 text-[12px] tracking-[0.4px]",
                      truckHeadOf(r)
                        ? "bg-[#F1F2F4] font-medium text-[#344256]"
                        : "bg-transparent text-[#8A93A0]",
                    )}
                    title="Truck head this draw is tied to — its dispatch pays for the litres"
                  >
                    {truckHeadOf(r) ?? "No truck head"}
                  </span>
                  <span className="min-w-[150px] shrink-0 text-[13.5px] tracking-[0.4px] text-[#5C6470]">
                    {r.requestedBy}
                    {r.requestedFor ? ` · for ${r.requestedFor}` : ""}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13.5px] tracking-[0.4px] text-[#627084]">
                    {r.purpose ||
                      (r.source === "Walk-In Sale"
                        ? "Walk-in buyer at the gate"
                        : "Internal draw on the tank")}
                  </span>
                  <span className="shrink-0 text-[12px] tabular-nums tracking-[0.4px] text-[#8A93A0]">
                    {deskStamp(r.createdAt)}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded px-2 py-1 text-[12px] font-medium",
                      r.status === "Authorized"
                        ? "bg-[#E7F6EC] text-[#137A3D]"
                        : r.status === "Declined"
                          ? "bg-[#FDECEA] text-[#C0392B]"
                          : "bg-[#FFF3D6] text-[#8A5A00]",
                    )}
                  >
                    {badge}
                  </span>

                  {waiting ? (
                    <span className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setDeskAction({ row: r, action: "Authorized" })}
                        className="h-8 rounded bg-[#1B2432] px-3 text-[13px] font-medium tracking-[0.4px] text-white hover:bg-[#0F1620]"
                      >
                        Authorize
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeclineReason("");
                          setDeskAction({ row: r, action: "Declined" });
                        }}
                        className="h-8 rounded border border-[#E2E5E9] px-3 text-[13px] font-medium tracking-[0.4px] text-[#C0392B] hover:bg-[#FDECEA]"
                      >
                        Decline
                      </button>
                    </span>
                  ) : r.status === "Authorized" || r.status === "HOE Approved" ? (
                    <button
                      type="button"
                      onClick={() => {
                        setPumpQty(String(r.quantity));
                        setPumpFor(r);
                      }}
                      className="h-8 shrink-0 rounded bg-[#137A3D] px-3 text-[13px] font-medium tracking-[0.4px] text-white hover:bg-[#0F5E2E]"
                    >
                      Dispense
                    </button>
                  ) : r.status === "Requested" ? (
                    // A partner's draw is never Engineering's, whatever the row
                    // was saved with: it waits on the Transport Manager.
                    <span className="shrink-0 text-[12.5px] tracking-[0.4px] text-[#8A5A00]">
                      {r.awaitingEngineering ? "Awaiting HOE review" : "Awaiting your authorisation"}
                    </span>
                  ) : (
                    <span className="shrink-0 text-[12.5px] tracking-[0.4px] text-[#137A3D]">
                      Poured — {deskStamp(r.dispensedAt ?? r.createdAt)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {/*
         * A SEPARATE GROUP, NOT THE DESK'S QUEUE.
         *
         * These are the internal draws (the store's diesel, the workshop's gas)
         * that belong to the Head of Engineering until he validates them. They
         * carry no button and no count against the desk's own work: the block is
         * here so a store draw is never invisible while it waits, and never
         * reads as litres the attendant may pour.
         */}
        {deskWithEngineering.length > 0 && (
          <div className="mt-3 rounded-lg border border-dashed border-[#D3D7DE] bg-[#FBFCFD] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-dashed border-[#D3D7DE] pb-2">
              <div className="flex items-center gap-2">
                <span className="text-[13.5px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  Still with the Head of Engineering
                </span>
                <span className="grid h-5 min-w-5 place-items-center rounded-[10px] bg-[#FFF3D6] px-1.5 text-[11.5px] font-medium text-[#8A5A00]">
                  {formatQuantity(deskWithEngineering.length)}
                </span>
              </div>
              <p className="text-[12px] tracking-[0.4px] text-[#8A93A0]">
                Engineering validates these first — not the desk's work, nothing to pour yet.
              </p>
            </div>
            <div className="flex flex-col">
              {deskWithEngineering.map((r) => (
                <div
                  key={r.id}
                  className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-dashed border-[#E9ECF0] py-2 last:border-b-0"
                >
                  <span className="w-[86px] shrink-0 text-[13.5px] font-medium tabular-nums tracking-[0.4px] text-[#5C6470]">
                    {r.reference}
                  </span>
                  <span className="shrink-0 text-[13.5px] font-medium tracking-[0.4px] text-[#344256]">
                    {r.fuelType} · {formatQuantity(r.quantity)} {r.unit}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded px-2 py-1 text-[12px] tracking-[0.4px]",
                      truckHeadOf(r)
                        ? "bg-white font-medium text-[#344256]"
                        : "bg-transparent text-[#8A93A0]",
                    )}
                    title="Truck head this draw is tied to"
                  >
                    {truckHeadOf(r) ?? "No truck head"}
                  </span>
                  <span className="min-w-[150px] shrink-0 text-[13px] tracking-[0.4px] text-[#5C6470]">
                    {r.requestedBy}
                    {r.requestedFor ? ` · for ${r.requestedFor}` : ""}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] tracking-[0.4px] text-[#8A93A0]">
                    {r.purpose || "Internal draw on the tank"}
                  </span>
                  <span className="shrink-0 text-[12px] tabular-nums tracking-[0.4px] text-[#8A93A0]">
                    {deskStamp(r.createdAt)}
                  </span>
                  <span className="shrink-0 rounded bg-[#FFF3D6] px-2 py-1 text-[12px] font-medium text-[#8A5A00]">
                    Awaiting HOE validation
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <div className="flex flex-col gap-4 rounded-[10px] border border-[#E2E5E9] bg-white p-4 shadow-[0px_4px_16px_rgba(12,12,13,0.05)] md:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {" "}
            <h3 className="text-[17px] font-semibold tracking-[0.4px] text-[#1B2432]">
              Disbursal Request
            </h3>
            {ready.length > 0 && (
              <span className="grid h-6 min-w-6 place-items-center rounded-[10px] bg-[#ED351D] px-1.5 text-[12px] font-medium text-white">
                {ready.length}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <LubricantSearch
              value={query}
              onChange={(v) => {
                setQuery(v);
                setPage(0);
              }}
              placeholder="Search"
            />
            <PeriodFilter
              value={periodFilter}
              onChange={(v) => {
                setPeriodFilter(v);
                setPage(0);
              }}
              custom={rangeCustom.custom}
              customOpen={rangeCustom.open}
              onToggleCustom={rangeCustom.setOpen}
            >
              <CustomRangePicker
                custom={rangeCustom.custom}
                onSet={rangeCustom.set}
                onClear={() => {
                  rangeCustom.clear();
                  setPage(0);
                }}
              />
            </PeriodFilter>
            <FilterButton
              iconOnly
              options={FUEL_FILTERS}
              value={fuelFilter}
              onChange={(next) => {
                setFuelFilter(next);
                setPage(0);
              }}
              noun="lubricant"
              allLabel="All lubricants"
            />
          </div>
        </div>

        {/**
         * The waiting count, not a waiting table: Fleet Ops' dispatches stay
         * invisible as rows until the TM releases them — the attendant sees
         * how many are coming and nothing she may not yet pour.
         */}
        {waitingCount > 0 && (
          <p className="text-[12.5px] tracking-[0.4px] text-[#5C6470]">
            {formatQuantity(waitingCount)} more dispatch{waitingCount === 1 ? "" : "es"} waiting on
            the Transport Manager's release.
          </p>
        )}

        <div className="overflow-x-auto">
          <div className="min-w-[980px]">
            <div
              className={cn(
                "items-center gap-x-3 border-b border-[#E2E5E9] py-[15px]",
                REQUEST_GRID,
              )}
            >
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Dispatch ID
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Driver
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Truck Head
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Tail Type
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Phone Number
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Destination
              </span>
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Lubricant
              </span>
              <span />
            </div>

            {loading && requests.length === 0 ? (
              <p className="py-8 text-center text-[13.5px] text-[#5C6470]">
                Loading disbursal requests…
              </p>
            ) : slice.length === 0 ? (
              <p className="py-8 text-center text-[13.5px] text-[#5C6470]">
                {requests.length === 0
                  ? "No approved ticket yet. A dispatch appears here the moment the Transport Manager releases its litres."
                  : ready.length === 0
                    ? `All ${formatQuantity(filtered.length)} matching dispatch${filtered.length === 1 ? "" : "es"} still wait on the Transport Manager's release.`
                    : `Nothing matches “${query.trim()}”.`}
              </p>
            ) : (
              slice.map((row) => {
                const v = resolveVehicle(row);
                return (
                  <div
                    key={row.id}
                    onClick={() => {
                      setActiveStep("details");
                      setActive(row);
                    }}
                    className={cn(
                      "cursor-pointer items-center gap-x-3 border-b border-[#E2E5E9] py-2.5 last:border-b-0 hover:bg-[#F7F8F9]",
                      REQUEST_GRID,
                    )}
                  >
                    <span className="truncate text-[14px] font-medium tracking-[0.4px] text-[#1B2432]">
                      {lubricantDispatchId(row)}
                    </span>
                    <span className="truncate text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                      {v.driverName}
                    </span>
                    <span className="truncate text-[13px] tracking-[0.4px] text-[#627084]">
                      {v.capNumber}
                    </span>
                    <span className="truncate text-[14px] tracking-[0.4px] text-[#5C6470]">
                      {v.bodyType}
                    </span>
                    <span className="truncate text-[14px] tabular-nums tracking-[0.4px] text-[#5C6470]">
                      {v.driverPhone}
                    </span>
                    <span className="truncate text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                      {row.dropoff || "—"}
                    </span>
                    <span className="truncate text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                      {lubricantWithQuantity(
                        row.request?.fuelType ?? "Diesel",
                        row.request?.quantity ?? 0,
                      )}
                    </span>
                    <span className="justify-self-end" onClick={(e) => e.stopPropagation()}>
                      {/**
                       * The gatekeeper (PRD §2/§3): the ticket reads here the
                       * moment the trip is dispatched, but the pour only opens
                       * once the Transport Manager has RELEASED litres for it —
                       * Fleet Ops' sign-off alone does not fuel a truck.
                       */}
                      <RowActionMenu
                        open={menuFor === row.id}
                        onOpenChange={(o) => setMenuFor(o ? row.id : null)}
                        label={`Options for ${lubricantDispatchId(row)}`}
                        width={180}
                        items={[
                          {
                            label: "View Details",
                            onSelect: () => {
                              setActiveStep("details");
                              setActive(row);
                            },
                          },
                          {
                            label: "Print Ticket",
                            onSelect: () => printDisbursalTicket(row),
                          },
                          {
                            label: "Disburse Lubricant",
                            hidden: approvalGate(row) !== "released",
                            onSelect: () => {
                              setActiveStep("log");
                              setActive(row);
                            },
                          },
                        ]}
                      />
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {ready.length > 0 ? queueSummary : null}

        <LubricantTableFooter
          from={ready.length === 0 ? 0 : safePage * PAGE_SIZE + 1}
          to={Math.min((safePage + 1) * PAGE_SIZE, ready.length)}
          total={ready.length}
          page={safePage}
          pageCount={pageCount}
          onPrev={() => setPage((p) => Math.max(0, p - 1))}
          onNext={() => setPage((p) => p + 1)}
          onExport={() =>
            exportCsv(
              "lubricant-disbursal-requests.csv",
              [
                "Dispatch ID",
                "Driver",
                "Truck Head",
                "Tail Type",
                "Phone Number",
                "Destination",
                "Lubricant",
                "Quantity",
                "Unit",
                "Assigned",
              ],
              ready.map((r) => {
                const v = resolveVehicle(r);
                return [
                  lubricantDispatchId(r),
                  v.driverName,
                  v.capNumber,
                  v.bodyType,
                  v.driverPhone,
                  r.dropoff ?? "",
                  r.request?.fuelType ?? "",
                  r.request?.quantity ?? 0,
                  lubricantUnit(r.request?.fuelType ?? "Diesel"),
                  csvStamp(r.assignedAt ?? r.createdAt),
                ];
              }),
            )
          }
        />
      </div>

      <DispatchDetailsModal
        key={active?.id ?? "none"}
        open={active !== null}
        row={active}
        stocks={stocks}
        prices={prices}
        initialStep={
          activeStep === "log" && active && approvalGate(active) !== "released"
            ? "details"
            : activeStep
        }
        onClose={() => setActive(null)}
        onDone={(message) => {
          setActive(null);
          toast.success(message);
          void refresh();
        }}
      />

      {/* The pump's word on one cleared draw: the litres that actually leave
          the tank, priced by the Transport Manager and snapshotted server-side. */}
      {pumpFor && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-[#141A1F]/60 p-4">
          <div className="flex w-[400px] max-w-full flex-col gap-4 rounded-[10px] bg-white p-6 shadow-[0px_4px_16px_rgba(12,12,13,0.2)]">
            <div className="flex flex-col gap-1">
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Dispense {pumpFor.reference}
              </span>
              <p className="text-[14px] leading-5 text-[#5C6470]">
                {`${pumpFor.fuelType} · raised by ${pumpFor.requestedBy}${pumpFor.requestedFor ? ` for ${pumpFor.requestedFor}` : ""} · cleared by ${pumpFor.authorizedBy || "the desk"}.`}
                {" "}
                These litres leave the tank the moment you dispense.
              </p>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium tracking-[0.4px] text-[#141A1F]">
                Quantity poured ({pumpFor.unit})
                <span className="text-[#5C6470]"> — full {formatQuantity(pumpFor.quantity)} {pumpFor.unit} unless the draw was part-poured</span>
              </span>
              <input
                type="number"
                min="0"
                step="any"
                value={pumpQty}
                onChange={(e) => setPumpQty(e.target.value)}
                autoFocus
                className="w-full rounded border border-[#E2E5E9] bg-white px-3 py-2 text-[14px] tabular-nums tracking-[0.4px] text-[#1B2432] outline-none focus:border-[#1B2432]"
              />
            </label>

            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => {
                  setPumpFor(null);
                  setPumpQty("");
                }}
                disabled={pumping}
                className="h-10 rounded px-5 text-[14px] font-medium text-[#5C6470] hover:bg-[#F1F2F4]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void pourFromPump()}
                disabled={pumping}
                className="h-10 rounded bg-[#137A3D] px-5 text-[14px] font-medium text-white hover:bg-[#0F5E2E] disabled:opacity-60"
              >
                {pumping ? "Pouring…" : "Dispense"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* The desk's word on one draw: clear it to pour, or push it back with a
          reason the Transport Manager reads on his own screen. */}
      {deskAction && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-[#141A1F]/60 p-4">
          <div className="flex w-[400px] max-w-full flex-col gap-4 rounded-[10px] bg-white p-6 shadow-[0px_4px_16px_rgba(12,12,13,0.2)]">
            <div className="flex flex-col gap-1">
              <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                {deskAction.action === "Authorized"
                  ? `Clear ${deskAction.row.reference} to draw?`
                  : `Decline ${deskAction.row.reference}?`}
              </span>
              <p className="text-[14px] leading-5 text-[#5C6470]">
                {`${deskAction.row.fuelType} · ${formatQuantity(deskAction.row.quantity)} ${deskAction.row.unit} · raised by ${deskAction.row.requestedBy}${deskAction.row.requestedFor ? ` for ${deskAction.row.requestedFor}` : ""}.`}
                {deskAction.action === "Authorized"
                  ? " The litres leave the tank when they are poured."
                  : " The raiser is told it was declined."}
              </p>
            </div>

            {deskAction.action === "Declined" && (
              <label className="flex flex-col gap-1.5">
                <span className="text-[13px] font-medium tracking-[0.4px] text-[#141A1F]">
                  Reason <span className="text-[#5C6470]">(optional)</span>
                </span>
                <textarea
                  value={declineReason}
                  onChange={(e) => setDeclineReason(e.target.value)}
                  rows={3}
                  placeholder="example: tank below minimum until the restock lands"
                  className="w-full rounded border border-[#E2E5E9] bg-white px-3 py-2 text-[14px] tracking-[0.4px] text-[#1B2432] outline-none placeholder:text-[#8A93A0] focus:border-[#1B2432]"
                />
              </label>
            )}

            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => {
                  setDeskAction(null);
                  setDeclineReason("");
                }}
                disabled={acting}
                className="h-10 rounded px-5 text-[14px] font-medium text-[#5C6470] hover:bg-[#F1F2F4]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void applyDeskDecision()}
                disabled={acting}
                className={cn(
                  "h-10 rounded px-5 text-[14px] font-medium text-white disabled:opacity-60",
                  deskAction.action === "Authorized"
                    ? "bg-[#1B2432] hover:bg-[#0F1620]"
                    : "bg-[#ED351D] hover:bg-[#D52F18]",
                )}
              >
                {acting ? "Saving…" : deskAction.action === "Authorized" ? "Authorize" : "Decline"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
