import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Droplet,
  Edit2,
  Flame,
  MoreVertical,
  Printer,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { ConfirmDialog } from "@/components/fleetopsx/confirm-dialog";
import { RowActionMenu } from "@/components/fleetopsx/row-action-menu";
import { exportCsv, printDisbursalLedger, RestockModal } from "@/components/fleetopsx/lubricant-ui";
import { PAGE_SIZE } from "@/lib/fleetopsx/pagination";
import {
  CustomRangePicker,
  PeriodFilter,
  SummaryBar,
  inWindow,
  resolvePeriod,
  useCustomRange,
} from "@/lib/fleetopsx/report-kit";
import { authService, fuelPriceService, lubricantService } from "@/lib/fleetopsx/services";
import { liveListFuelDesk, liveSetFuelRequestStatus, type FuelDesk } from "@/lib/fleetopsx/live-api";
import { ApiError } from "@/lib/fleetopsx/apiClient";
import type { FuelRequest } from "@/lib/fleetopsx/types";
import {
  approvalGate,
  formatMoney,
  formatQuantity,
  lubricantDispatchId,
  lubricantUnit,
  lubricantWithQuantity,
  resolveVehicle,
  type LubricantDisbursalRow,
  type LubricantFuel,
  type LubricantOverview,
  type LubricantRequestRow,
  type LubricantRestock,
} from "@/lib/fleetopsx/lubricant";
import { displayDriverSalary } from "@/lib/fleetopsx/display-ids";
import { cn } from "@/lib/utils";

/**
 * The Transport Manager's Lubricant module — the two screens he works from.
 *
 *   Lubricant Inventory          what is in each tank, what it is worth, what it
 *                                was bought and drawn against, and the restock
 *                                records the department logged.
 *   Logged disbursal            every litre the department handed to a truck, as
 *                                the pump logged it, with the vehicle and
 *                                operator behind each entry. A pour is approved
 *                                when it is written — there is no second
 *                                signature on this side of the counter.
 *
 * The department's own board (dispense, requests, history) stays on its page —
 * this is the side of the counter the money sits on, and it never dispenses.
 */

const FUELS: LubricantFuel[] = ["Diesel", "Gas"];

/** Period presets the ledger is read in (PRD §6), with a custom window. */
type LogPeriod = "All time" | "This week" | "This month" | "This year" | "Custom";
const LOG_PERIODS: readonly LogPeriod[] = [
  "All time",
  "This week",
  "This month",
  "This year",
  "Custom",
];

function logPeriodStart(period: LogPeriod, from: string): Date | null {
  if (period === "All time") return null;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (period === "This week") {
    const day = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - day);
    return start;
  }
  if (period === "This month") return new Date(start.getFullYear(), start.getMonth(), 1);
  if (period === "This year") return new Date(start.getFullYear(), 0, 1);
  const d = new Date(from);
  return Number.isNaN(d.getTime()) ? null : d;
}

const unitWord = (fuel: string) => (fuel === "Gas" ? "KG" : "litres");
const unitLabel = (fuel: string) => (fuel === "Gas" ? "KG" : "LITRES");

function dayLabel(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

/* ------------------------------------------------------------------ pieces ---- */

function Card({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "flex flex-col gap-4 rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]",
        className,
      )}
    >
      {children}
    </div>
  );
}

function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <label className="relative flex h-10 w-full items-center md:w-[320px]">
      <Search className="pointer-events-none absolute left-3 size-4 text-[#9CA3AF]" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="h-10 w-full rounded-[6px] border border-[#E2E5E9] bg-white pl-9 pr-3 text-[13.5px] text-[#1B2432] outline-none placeholder:text-[#9CA3AF] focus:border-[#1B2432]"
      />
    </label>
  );
}

/** The red square beside every search box: narrows the list without a query. */
/**
 * The filter, redesigned: a BOX THAT NAMES WHAT IT IS DOING — the active
 * choice is printed on the face with a chevron, and the menu shows how many
 * rows each option holds, so "Approved — 0" reads honestly instead of looking
 * like the filter dropped rows. The old red icon square hid the current
 * choice entirely, which is how a filter reads as broken.
 */
function FilterButton({
  options,
  value,
  onChange,
  counts,
}: {
  options: string[];
  value: string;
  onChange: (v: string) => void;
  /** Optional per-option row counts, keyed by option — shown in the menu. */
  counts?: Record<string, number>;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const isAll = value === options[0];
  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        type="button"
        aria-label={`Filter: ${value}`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex h-10 shrink-0 items-center gap-2 rounded-[6px] border bg-white px-3 text-[13.5px] transition-colors hover:bg-[#F7F8F9]",
          isAll
            ? "border-[#E2E5E9] font-normal text-[#141A1F]"
            : "border-[#ED351D] font-semibold text-[#1B2432]",
        )}
      >
        <SlidersHorizontal className="size-4 text-[#5C6470]" strokeWidth={1.75} />
        <span className="max-w-[150px] truncate">{value}</span>
        <ChevronDown
          className={cn("size-4 text-[#5C6470] transition-transform", open && "rotate-180")}
          strokeWidth={1.75}
        />
      </button>
      {open ? (
        <div className="absolute right-0 z-20 mt-2 w-[200px] overflow-hidden rounded-[8px] border border-[#E2E5E9] bg-white py-1 shadow-[0px_12px_32px_rgba(12,12,13,0.18)]">
          {options.map((opt) => {
            const count = counts?.[opt];
            return (
              <button
                key={opt}
                type="button"
                onClick={() => {
                  onChange(opt);
                  setOpen(false);
                }}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-[#F1F2F4]",
                  opt === value ? "font-semibold text-[#1B2432]" : "text-[#5C6470]",
                )}
              >
                <span className="w-4 shrink-0">
                  {opt === value && <Check className="size-3.5 text-[#ED351D]" strokeWidth={2.5} />}
                </span>
                <span className="min-w-0 flex-1 truncate">{opt}</span>
                {typeof count === "number" ? (
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums",
                      count > 0 ? "bg-[#F1F2F4] text-[#344256]" : "bg-white text-[#9CA3AF]",
                    )}
                  >
                    {formatQuantity(count)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function Pager({
  from,
  to,
  total,
  page,
  pageCount,
  onPrev,
  onNext,
  onExport,
}: {
  from: number;
  to: number;
  total: number;
  page: number;
  pageCount: number;
  onPrev: () => void;
  onNext: () => void;
  onExport: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2.5 border-t border-[#E2E5E9] pt-5">
      <span className="text-[15px] font-semibold tabular-nums text-[#1B2432]">
        {from} - {to}
      </span>
      <span className="text-[15px] font-semibold text-[#1B2432]">of {formatQuantity(total)}</span>
      <div className="ml-auto flex items-center gap-2.5">
        <button
          type="button"
          disabled={page === 0}
          onClick={onPrev}
          aria-label="Previous page"
          className="grid size-8 place-items-center rounded-[2px] border border-[#627084] disabled:opacity-40"
        >
          <ChevronLeft className="size-[18px] text-[#627084]" />
        </button>
        <button
          type="button"
          disabled={page + 1 >= pageCount}
          onClick={onNext}
          aria-label="Next page"
          className="grid size-8 place-items-center rounded-[2px] border border-[#627084] disabled:opacity-40"
        >
          <ChevronRight className="size-[18px] text-[#627084]" />
        </button>
        <button
          type="button"
          onClick={onExport}
          className="flex h-10 items-center gap-2 rounded-[6px] bg-[#1B2432] px-4 text-[13.5px] font-semibold text-white hover:bg-[#2a3547]"
        >
          <Download className="size-4" />
          Export CSV
        </button>
      </div>
    </div>
  );
}

/** The one word the TM is asking about on his own board: has it left the tank? */
function DisbursedPill({ done, at }: { done: boolean; at?: string | null }) {
  return (
    <span
      title={done && at ? `Dispensed ${dayLabel(at)}` : undefined}
      className={cn(
        "inline-block rounded-[4px] px-2.5 py-1 text-[11px] font-bold",
        done ? "bg-[#22C55E] text-white" : "bg-[#F2C200] text-[#1B2432]",
      )}
    >
      {done ? "Dispensed" : "Awaiting Dispense"}
    </span>
  );
}

function DetailRow({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return (
    <div className="flex items-start justify-between gap-4 text-[12.5px]">
      <span className="shrink-0 text-[#5C6470]">{label}</span>
      <span className="max-w-[60%] text-right font-semibold text-[#1B2432]">{value}</span>
    </div>
  );
}

function TableHead({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("grid items-center gap-3 border-b border-[#E2E5E9] pb-3", className)}>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------ tank draws ---- */

/**
 * TANK DRAWS — the module's own queue (owner word, 17 Nov 2026).
 *
 * An approved draw used to leave the Engineering board and land nowhere the TM
 * could see: the litres were cleared but the module that owns diesel never
 * showed them. Whoever raised it — the store, Engineering, Fleet Ops — once it
 * is approved it waits here, on the pump.
 *
 * The queue belongs to the desk, so this card asks the desk for it — and says
 * so when it may not look. It used to vanish on a failed read, which reads as
 * "nothing to pour" when the truth is "we could not see".
 */
function TankDrawsCard({
  state,
  busyId,
  onAuthorize,
  focusDraw,
}: {
  state: TankDrawsState;
  /** The draw being authorised right now. */
  busyId: string | null;
  onAuthorize: (row: FuelRequest) => void;
  /** ?draw=<id> — the row the bell sent the reader here for. */
  focusDraw?: string;
}) {
  const desk = state.kind === "ready" ? state.desk : null;
  const awaiting = desk?.awaitingTm ?? [];
  const cleared = desk?.cleared ?? [];
  const counts = desk?.counts;
  // Everything on this card that still needs a hand: his word first, then the
  // pump's pour.
  const outstanding = awaiting.length + cleared.length;

  /*
   * BRING THE ROW THE BELL NAMED INTO VIEW (18 Nov 2026).
   *
   * The notification's link used to open a dispatch page for a draw that is not
   * a dispatch: the reader landed on a screen with no row and no control, while
   * the Authorize button sat here. Opening `?draw=<id>` highlights the row and
   * scrolls it into view, so "act here" and "the control is here" are the same
   * sentence.
   */
  const focusRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!focusDraw || !focusRef.current) return;
    focusRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focusDraw, awaiting.length]);

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">Tank Draws</h3>
          {outstanding > 0 ? (
            <span className="grid h-7 min-w-[28px] place-items-center rounded-[4px] bg-[#ED351D] px-2 text-[13px] font-bold text-white">
              {formatQuantity(outstanding)}
            </span>
          ) : null}
          <span className="text-[12.5px] text-[#5C6470]">
            cleared by Engineering, then poured from the tank — whoever raised it
          </span>
        </div>
        {desk ? (
          <a
            href="/workspace/app/lubricant-disbursal"
            className="inline-flex h-9 items-center rounded-[6px] border border-[#E2E5E9] px-3 text-[13px] font-medium text-[#1B2432] hover:bg-[#F1F2F4]"
          >
            Open the diesel desk
          </a>
        ) : null}
      </div>

      {state.kind === "loading" ? (
        <p className="mt-3 text-[13px] text-[#5C6470]">Reading the pump desk…</p>
      ) : null}

      {state.kind === "denied" ? (
        <p className="mt-3 text-[13px] text-[#5C6470]">
          This card reads the pump desk's queue, and your seat is not cleared for it — so the draws waiting to be
          poured are unknown to this screen, not zero. The Transport Manager pours them.
        </p>
      ) : null}

      {state.kind === "failed" ? (
        <p className="mt-3 text-[13px] text-[#B4322A]">
          The pump desk did not answer, so what is cleared to pour is unknown right now — not zero. Reload to try
          again.
        </p>
      ) : null}

      {desk && awaiting.length === 0 && cleared.length === 0 ? (
        <p className="mt-3 text-[13px] text-[#5C6470]">
          Nothing is cleared to pour right now.
          {counts && counts.withEngineering > 0
            ? ` ${formatQuantity(counts.withEngineering)} draw${counts.withEngineering === 1 ? " is" : "s are"} still with the Head of Engineering.`
            : ""}
        </p>
      ) : null}

      {/*
        HIS WORD, NOT THE PUMP'S. These rows came back from Engineering with its
        validation on them; until the Transport Manager authorises, the desk may
        not pour them. They used to appear on no list at all.
      */}
      {awaiting.length > 0 ? (
        <div className="mt-3 rounded-[6px] border border-[#F3D9A4] bg-[#FFF9EC] px-3 py-2">
          <p className="text-[11.5px] font-semibold uppercase tracking-[0.5px] text-[#8A5A00]">
            Awaiting your authorisation
          </p>
          <p className="mb-1 mt-0.5 text-[11.5px] text-[#8A5A00]">
            Validated by the Head of Engineering — the pump may not pour until you release them.
          </p>
          <div className="mt-1 flex flex-col">
            {awaiting.slice(0, 6).map((row) => (
              <div
                key={row.id}
                id={`tank-draw-${row.id}`}
                ref={focusDraw === row.id ? focusRef : undefined}
                className={cn(
                  "grid grid-cols-[110px_130px_1fr_auto] items-center gap-3 border-b border-[#F3E3BF] py-2 text-[13.5px] text-[#344256] last:border-b-0",
                  focusDraw === row.id && "-mx-1 rounded-[4px] bg-[#FCEFC7] px-1 ring-1 ring-[#E0B355]",
                )}
              >
                <span className="truncate font-medium text-[#1B2432]">{row.reference}</span>
                <span>
                  {formatQuantity(row.quantity)} {row.fuelType}
                </span>
                <span className="truncate text-[#5C6470]">
                  {row.requestedBy}
                  {row.requestedFor ? ` — ${row.requestedFor}` : ""} ·{" "}
                  {row.truckLabel || row.plateNumber || "Yard draw"}
                </span>
                <button
                  type="button"
                  disabled={busyId === row.id}
                  onClick={() => onAuthorize(row)}
                  className="h-8 rounded bg-[#1B2432] px-3 text-[12.5px] font-medium text-white hover:bg-[#0F1620] disabled:opacity-60"
                >
                  {busyId === row.id ? "Authorizing…" : "Authorize"}
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {cleared.length > 0 ? (
        <div className="mt-3 flex flex-col">
          {cleared.slice(0, 6).map((row) => (
            <div
              key={row.id}
              className="grid grid-cols-[110px_140px_1fr_1fr] items-center gap-3 border-b border-[#E2E5E9] py-2.5 text-[13.5px] text-[#344256] last:border-b-0"
            >
              <span className="truncate font-medium text-[#1B2432]">{row.reference}</span>
              <span>
                {formatQuantity(row.quantity)} {row.fuelType}
              </span>
              <span className="truncate text-[#5C6470]">
                {row.requestedBy}
                {row.requestedFor ? ` — ${row.requestedFor}` : ""}
              </span>
              <span className="truncate text-[#5C6470]">
                {row.truckLabel || row.plateNumber || "Yard draw"}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {counts ? (
        <div className="mt-2 flex flex-wrap gap-4 text-[12px] text-[#5C6470]">
          {awaiting.length > 0 ? (
            <span>
              Awaiting your word: <b>{formatQuantity(awaiting.length)}</b>
            </span>
          ) : null}
          <span>
            With Engineering: <b>{formatQuantity(counts.withEngineering)}</b>
          </span>
          <span>
            Walk-in at the desk: <b>{formatQuantity(counts.waiting)}</b>
          </span>
          <span>
            Draws poured today: <b>{formatQuantity(counts.dispensedToday)}</b>
          </span>
        </div>
      ) : null}
    </Card>
  );
}

/* ------------------------------------------------------------------- tanks ---- */

function TankCard({
  fuel,
  quantity,
  minLevel,
  price,
  wac,
  valuation,
  opening,
  inbound,
  disbursed,
  dispensedToday,
  onMinLevelEdit,
}: {
  fuel: LubricantFuel;
  quantity: number;
  minLevel: number;
  price: number;
  /** The tank's blended price per litre — what a pour is actually charged. */
  wac: number;
  /** Volume × blended price: the value of the fuel the tank is holding. */
  valuation: number;
  opening: number;
  inbound: number;
  disbursed: number;
  /** Litres/KG that left the tank today — the same figure the dashboard shows. */
  dispensedToday: number;
  onMinLevelEdit?: (fuel: LubricantFuel, current: number) => void;
}) {
  // How full the tank stands against the highest level ever recorded for it —
  // the only honest denominator we hold (there is no typed-in capacity).
  const peak = Math.max(opening, quantity, 1);
  const pct = Math.max(2, Math.min(100, (quantity / peak) * 100));
  const diesel = fuel === "Diesel";
  const tiles: Array<[string, string]> = [
    ["Opening Balance", formatQuantity(opening)],
    ["Inbound Supply", inbound > 0 ? formatQuantity(inbound) : "–"],
    ["Disbursed", formatQuantity(disbursed)],
    // THE DAILY FIGURE, SAID OUT LOUD (owner word, 17 Nov 2026). The dashboard's
    // "diesel today" had no twin on this screen, so the lifetime DISBURSED was
    // being read against it and never matched. Same rule, same day, same litres.
    ["Dispensed Today", formatQuantity(dispensedToday)],
    // WHAT THE FUEL IN THE TANK IS WORTH (18 Nov 2026): volume × blended price,
    // the same arithmetic the delivery blend is built on.
    ["Tank Value", formatMoney(valuation)],
  ];
  return (
    <div
      className={cn(
        "flex flex-col gap-4 rounded-[10px] border bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]",
        diesel ? "border-[#A9E3C6]" : "border-[#F6BDB3]",
      )}
    >
      <div className="flex items-center justify-between">
        <span className="text-[16px] font-semibold text-[#1B2432]">Bulk {fuel} Storage</span>
        <span
          className={cn(
            "grid size-9 place-items-center rounded-[8px]",
            diesel ? "bg-[#E8F8F0] text-[#2BB673]" : "bg-[#FDECEA] text-[#ED351D]",
          )}
        >
          {diesel ? <Droplet className="size-[18px]" /> : <Flame className="size-[18px]" />}
        </span>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex items-end gap-2">
          <span className="text-[32px] font-bold leading-none tabular-nums text-[#1B2432]">
            {formatQuantity(quantity)}
          </span>
          <span className="pb-0.5 text-[12px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">
            {unitLabel(fuel)}
          </span>
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-[#E5E7EB]">
          <span
            className={cn("block h-full rounded-full", diesel ? "bg-[#2BB673]" : "bg-[#ED351D]")}
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="flex items-center justify-between text-[11px] text-[#5C6470]">
          <span title={`Standing rate ₦${formatQuantity(price)} — the pump charges the blended tank price`}>
            Blended ₦{formatQuantity(wac > 0 ? wac : price)} / {fuel === "Gas" ? "KG" : "LITER"}
          </span>
          <span
            className="flex items-center gap-1 cursor-pointer hover:text-blue-600 transition-colors"
            onClick={() => onMinLevelEdit?.(fuel, minLevel)}
            title="Set minimum level"
          >
            Min: {formatQuantity(minLevel)} {unitWord(fuel)}
            <Edit2 className="size-3" />
          </span>
        </div>
      </div>

      <div className={cn("grid gap-3", "grid-cols-2 sm:grid-cols-3 lg:grid-cols-5")}>
        {tiles.map(([label, value]) => (
          <div key={label} className="rounded-[6px] bg-[#1B2432] p-3">
            <p className="text-[10px] font-semibold uppercase tracking-[0.4px] text-[#9CA3AF]">
              {label}
            </p>
            <p className={cn("mt-1 text-[19px] font-semibold tabular-nums", "text-white")}>
              {value}
            </p>
          </div>
        ))}
      </div>

    </div>
  );
}

/** What the desk read told us. A refusal is information, not an empty card. */
type TankDrawsState =
  | { kind: "loading" }
  | { kind: "ready"; desk: FuelDesk }
  | { kind: "denied" }
  | { kind: "failed" };

/* -------------------------------------------------------------- the module ---- */

export function TmLubricant({ focusDraw }: { focusDraw?: string } = {}) {
  const [overview, setOverview] = useState<LubricantOverview | null>(null);
  const [restocks, setRestocks] = useState<LubricantRestock[]>([]);
  const [disbursals, setDisbursals] = useState<LubricantDisbursalRow[]>([]);
  const [asks, setAsks] = useState<LubricantRequestRow[]>([]);
  /**
   * TANK DRAWS (owner word, 17 Nov 2026). A diesel draw raised by the store, by
   * Engineering or by anybody is APPROVED on the Engineering board and then has
   * to be poured from the tank — this module is where that life continues. The
   * queue is the desk's own, so nothing here is a second copy of a decision.
   */
  const [tankDraws, setTankDraws] = useState<TankDrawsState>({ kind: "loading" });
  /** The draw being authorised right now — one at a time, like every other act. */
  const [drawBusy, setDrawBusy] = useState<string | null>(null);
  const [priceRows, setPriceRows] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);

  const [view, setView] = useState<"inventory" | "log">("inventory");
  const [restockQuery, setRestockQuery] = useState("");
  const [restockFuel, setRestockFuel] = useState<string>("All lubricants");
  const [restockPage, setRestockPage] = useState(0);
  const [logQuery, setLogQuery] = useState("");
  const [logPage, setLogPage] = useState(0);
  /** The audit engine (PRD §6): the period, the client, and the window. */
  const [logPeriod, setLogPeriod] = useState<LogPeriod>("All time");
  const [logFrom, setLogFrom] = useState("");
  const [logTo, setLogTo] = useState("");
  const [logClient, setLogClient] = useState("All clients");
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [detail, setDetail] = useState<LubricantDisbursalRow | null>(null);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [priceDraft, setPriceDraft] = useState<Record<string, string>>({});
  const [pricePending, setPricePending] = useState<LubricantFuel | null>(null);
  const [busy, setBusy] = useState(false);
  const [approvedPage, setApprovedPage] = useState(0);
  /** The releases board's own search and filter — never the restock card's. */
  const [releaseQuery, setReleaseQuery] = useState("");
  const [releaseFuel, setReleaseFuel] = useState<string>("All lubricants");
  /** The releases board's own time frame and company. */
  const [releasePeriod, setReleasePeriod] = useState<string>("All time");
  const [releaseCompany, setReleaseCompany] = useState<string>("All companies");
  /** Custom 1 – 15 Sept style ranges, per board. */
  const releaseCustom = useCustomRange();
  /** The restock ledger's own time frame. */
  const [restockPeriod, setRestockPeriod] = useState<string>("All time");
  const restockCustom = useCustomRange();
  /** The approval whose details the ⋮ opened — a read, not a review. */
  const [releaseDetail, setReleaseDetail] = useState<LubricantRequestRow | null>(null);
  /** Restocking moved from the department to the TM — this is his button now. */
  const [restocking, setRestocking] = useState<false | LubricantFuel>(false);

  const handleMinLevelEdit = async (fuel: LubricantFuel, current: number) => {
    const raw = window.prompt(`Set new minimum level for ${fuel} (current: ${current}):`, String(current));
    if (!raw) return;
    const num = Number(raw.replace(/,/g, ""));
    if (!Number.isFinite(num) || num < 0) return;
    try {
      setBusy(true);
      const res = await fetch(`/api/lubricant/tank/${fuel}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${localStorage.getItem("token")}`,
        },
        body: JSON.stringify({ minLevel: num }),
      });
      if (!res.ok) throw new Error(await res.text());
      toast.success(`Updated ${fuel} minimum level.`);
      void refresh();
    } catch (e: any) {
      toast.error(`Failed to update ${fuel} minimum: ` + e.message);
    } finally {
      setBusy(false);
    }
  };

  const refresh = useCallback(async () => {
    try {
      const [next, rs, ds, pending, desk, prices] = await Promise.all([
        lubricantService.overview(),
        lubricantService.restocks().catch(() => [] as LubricantRestock[]),
        lubricantService.disbursals().catch(() => [] as LubricantDisbursalRow[]),
        lubricantService.requests().catch(() => [] as LubricantRequestRow[]),
        liveListFuelDesk()
          .then((desk): TankDrawsState => ({ kind: "ready", desk }))
          .catch((e): TankDrawsState =>
            e instanceof ApiError && (e.status === 401 || e.status === 403)
              ? { kind: "denied" }
              : { kind: "failed" },
          ),
        fuelPriceService.list().catch(() => []),
      ]);
      setOverview(next);
      setRestocks(rs);
      setDisbursals(ds);
      setAsks(pending);
      setTankDraws(desk);
      const map: Record<string, number> = {};
      for (const p of prices) map[p.fuelType] = p.pricePerLitre;
      setPriceRows(Object.keys(map).length > 0 ? map : (next?.prices ?? {}));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load the lubricant inventory.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * THE TRANSPORT MANAGER'S WORD ON AN ENGINEERING-CLEARED DRAW.
   *
   * Requested → HOE Approved → Authorized. The bell sends him here on a draw the
   * Head of Engineering has validated; without this call there was no control to
   * give the second word, so the draw sat between two desks with nobody able to
   * release it.
   */
  const authorizeDraw = useCallback(
    async (row: FuelRequest) => {
      setDrawBusy(row.id);
      try {
        await liveSetFuelRequestStatus(row.id, "Authorized");
        toast.success(`${row.reference} authorized — the pump can dispense it.`);
        window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
        await refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "The authorisation did not save.");
      } finally {
        setDrawBusy(null);
      }
    },
    [refresh],
  );

  const stockFor = (fuel: string) => overview?.stocks.find((s) => s.fuelType === fuel);
  const inboundFor = (fuel: string) =>
    restocks.filter((r) => r.fuelType === fuel).reduce((sum, r) => sum + r.quantity, 0);
  /**
   * EVERY LITRE THAT LEFT THE TANK, both doors (owner word, 17 Nov 2026): the
   * department's logged pours PLUS the desk's dispensed draws. Counting only the
   * first understated the outflow — and with it the opening balance the stock
   * card derives — so the number comes from the server's own total, which knows
   * both ledgers.
   */
  const disbursedFor = (fuel: string) =>
    overview?.totals?.litres?.[fuel] ??
    disbursals.filter((d) => d.fuelType === fuel).reduce((sum, d) => sum + d.quantity, 0);
  /** Opening + inbound − disbursed = what stands now, so opening is the balance
   *  the tank opened at before this ledger began. */
  const openingFor = (fuel: string) => {
    const q = stockFor(fuel)?.quantity ?? 0;
    return Math.max(0, q - inboundFor(fuel) + disbursedFor(fuel));
  };
  /**
   * WHAT THE LEDGER CANNOT EXPLAIN.
   *
   * `openingFor` clamps at zero, so whenever the tank holds less than inbound −
   * disbursed the clamp silently eats the difference: diesel reads opening 0,
   * the tiles add to 7,234 and the balance says 6,819 with nothing to explain
   * the 415. That difference is named here, so the card reconciles by
   * subtraction instead of by a hidden ceiling.
   */
  const priceFor = (fuel: string) => priceRows[fuel] ?? 0;

  /* ------------------------------------------------------------ restocks ---- */

  const restockRows = useMemo(() => {
    const q = restockQuery.trim().toLowerCase();
    const range = resolvePeriod(restockPeriod, restockCustom.custom);
    return restocks.filter((r) => {
      if (restockFuel !== "All lubricants" && r.fuelType !== restockFuel) return false;
      if (!inWindow(r.createdAt, range)) return false;
      if (!q) return true;
      return [r.reference, r.fuelType, r.loggedBy, dayLabel(r.createdAt)].some((v) =>
        String(v ?? "")
          .toLowerCase()
          .includes(q),
      );
    });
  }, [restocks, restockQuery, restockFuel, restockPeriod, restockCustom.custom]);

  /** The delivery totals the restock ledger's footer sums. */
  const restockTotals = useMemo(() => {
    let dieselQty = 0;
    let gasQty = 0;
    let cost = 0;
    let priced = 0;
    for (const r of restockRows) {
      if (r.fuelType === "Gas") gasQty += r.quantity;
      else dieselQty += r.quantity;
      if (Number(r.unitCost) > 0) {
        cost += r.quantity * Number(r.unitCost);
        priced += 1;
      }
    }
    return { dieselQty, gasQty, cost, priced };
  }, [restockRows]);

  const restockPageCount = Math.max(1, Math.ceil(restockRows.length / PAGE_SIZE));
  const safeRestockPage = Math.min(restockPage, restockPageCount - 1);
  const restockSlice = restockRows.slice(
    safeRestockPage * PAGE_SIZE,
    (safeRestockPage + 1) * PAGE_SIZE,
  );

  /* ----------------------------------------------------------------- log ---- */

  const logClients = useMemo(() => {
    const names = new Set<string>();
    for (const d of disbursals) {
      const c = d.customer?.trim() || d.trip?.customer?.trim();
      if (c) names.add(c);
    }
    return ["All clients", ...Array.from(names).sort((a, b) => a.localeCompare(b))];
  }, [disbursals]);

  const logRows = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    const start = logPeriodStart(logPeriod, logFrom);
    const end = logPeriod === "Custom" && logTo ? new Date(`${logTo}T23:59:59`) : null;
    return disbursals.filter((d) => {
      const at = new Date(d.createdAt);
      if (start && (Number.isNaN(at.getTime()) || at < start)) return false;
      if (end && (Number.isNaN(at.getTime()) || at > end)) return false;
      if (logClient !== "All clients") {
        const c = d.customer?.trim() || d.trip?.customer?.trim() || "";
        if (c !== logClient) return false;
      }
      if (!q) return true;
      const v = resolveVehicle(d);
      return [
        d.reference,
        dayLabel(d.createdAt),
        v.driverName,
        v.capNumber,
        v.plate,
        v.driverPhone,
        lubricantWithQuantity(d.fuelType, d.quantity),
        d.dispensedBy,
        d.customer ?? d.trip?.customer,
      ].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(q),
      );
    });
  }, [disbursals, logQuery, logPeriod, logFrom, logTo, logClient]);

  const logPageCount = Math.max(1, Math.ceil(logRows.length / PAGE_SIZE));
  const safeLogPage = Math.min(logPage, logPageCount - 1);
  const logSlice = logRows.slice(safeLogPage * PAGE_SIZE, (safeLogPage + 1) * PAGE_SIZE);
  /** Aggregated analytics (PRD §6): summed volume per fuel in the window. */
  const logTotals = useMemo(() => {
    const totals: Record<string, number> = {};
    for (const d of logRows) totals[d.fuelType] = (totals[d.fuelType] ?? 0) + d.quantity;
    return totals;
  }, [logRows]);


  /** Companies the board can filter by — everyone he has ever released to. */
  const releaseCompanies = useMemo(() => {
    const seen = new Set<string>();
    for (const a of asks) if (a.customer?.trim()) seen.add(a.customer.trim());
    return ["All companies", ...Array.from(seen).sort((x, y) => x.localeCompare(y))];
  }, [asks]);
  /** The window the selection resolves to — null is all time. */
  const releaseRange = useMemo(
    () => resolvePeriod(releasePeriod, releaseCustom.custom),
    [releasePeriod, releaseCustom.custom],
  );
  /** Which of his releases the department has actually poured, by trip. */
  const pouredByTrip = useMemo(() => {
    const map = new Map<string, LubricantDisbursalRow>();
    for (const d of disbursals) if (!map.has(d.tripId)) map.set(d.tripId, d);
    return map;
  }, [disbursals]);

  /**
   * HIS BOARD, drawn as the sheet he reads from (Date Approved · Date
   * Dispensed · … · Dispensed yet?): every trip his FINAL
   * approval has cleared — Scheduled or already moving — with whether the
   * department has dispensed it yet. The approval IS the release; there is
   * no separate authorization step between his sign-off and the pump.
   */
  const approvedRows = useMemo(() => {
    const q = releaseQuery.trim().toLowerCase();
    return asks
      .filter((a) => approvalGate(a) === "released")
      .filter((a) => releaseFuel === "All lubricants" || a.request.fuelType === releaseFuel)
      .filter(
        (a) => releaseCompany === "All companies" || (a.customer?.trim() || "—") === releaseCompany,
      )
      .filter((a) => {
        // A release belongs to the day it was DISPENSED once poured; before
        // that, to the day it was approved. "Two weeks of Diesel for Saba
        // Steel" sums the pours — the figure the reconciliation needs.
        const pour = pouredByTrip.get(a.id);
        return inWindow(pour?.createdAt ?? a.approvedAt ?? a.createdAt, releaseRange);
      })
      .filter((a) => {
        if (!q) return true;
        const v = resolveVehicle(a);
        return [
          lubricantDispatchId(a),
          a.customer,
          v.driverName,
          v.capNumber,
          v.plate,
          displayDriverSalary(a.driver ?? undefined),
          a.dropoff,
        ].some((value) =>
          String(value ?? "")
            .toLowerCase()
            .includes(q),
        );
      })
      .sort((a, b) => String(b.approvedAt ?? "").localeCompare(String(a.approvedAt ?? "")));
  }, [asks, releaseQuery, releaseFuel, releaseCompany, releaseRange, pouredByTrip]);
  /** The sheet's footer: what the FILTERED releases add up to. */
  const releaseTotals = useMemo(() => {
    let dieselQty = 0;
    let gasQty = 0;
    let cost = 0;
    let dispensed = 0;
    for (const a of approvedRows) {
      if (a.request.fuelType === "Gas") gasQty += a.request.quantity;
      else dieselQty += a.request.quantity;
      cost += a.estimatedAmount;
      if (pouredByTrip.has(a.id)) dispensed += 1;
    }
    return { dieselQty, gasQty, cost, dispensed };
  }, [approvedRows, pouredByTrip]);

  const approvedPageCount = Math.max(1, Math.ceil(approvedRows.length / PAGE_SIZE));
  const safeApprovedPage = Math.min(approvedPage, approvedPageCount - 1);
  const approvedSlice = approvedRows.slice(
    safeApprovedPage * PAGE_SIZE,
    (safeApprovedPage + 1) * PAGE_SIZE,
  );
  /* -------------------------------------------------------------- pricing ---- */

  const openPricing = () => {
    const draft: Record<string, string> = {};
    for (const fuel of FUELS) draft[fuel] = String(priceFor(fuel) || "");
    setPriceDraft(draft);
    setPricingOpen(true);
  };

  const confirmPrice = async () => {
    if (!pricePending) return;
    const next = Number(String(priceDraft[pricePending] || "").replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(next) || next <= 0) {
      toast.error("Enter a positive price.");
      return;
    }
    setBusy(true);
    try {
      await fuelPriceService.update(pricePending, next);
      toast.success(
        `${pricePending} priced at ₦${formatQuantity(next)} per ${pricePending === "Gas" ? "kg" : "litre"}.`,
      );
      setPricePending(null);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The price was not saved.");
    } finally {
      setBusy(false);
    }
  };

  /* ---------------------------------------------------------------- views ---- */

  const inventory = (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-[5px]">
          <h2 className="text-[22px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432] md:text-[26px]">
            Diesel & Gas Inventory
          </h2>
          <p className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">
            Manage diesel & gas inventory and restock records
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => setRestocking("Diesel")}
            className="h-10 rounded-[6px] bg-[#ED351D] px-4 text-[13.5px] font-semibold text-white hover:bg-[#d92c15]"
          >
            Restock Inventory
          </button>
          <button
            type="button"
            onClick={() => setView("log")}
            className="h-10 rounded-[6px] bg-[#1B2432] px-4 text-[13.5px] font-semibold text-white hover:bg-[#2a3547]"
          >
            View Disbursal Log
          </button>
          <button
            type="button"
            onClick={openPricing}
            className="h-10 rounded-[6px] bg-[#1B2432] px-4 text-[13.5px] font-semibold text-white hover:bg-[#2a3547]"
          >
            Manage Lubricant Pricing
          </button>
        </div>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        {FUELS.map((fuel) => {
          const stock = stockFor(fuel);
          return (
            <TankCard
              key={fuel}
              fuel={fuel}
              quantity={stock?.quantity ?? 0}
              minLevel={stock?.minLevel ?? 0}
              price={priceFor(fuel)}
              wac={stock?.wac ?? 0}
              valuation={stock?.valuation ?? 0}
              opening={openingFor(fuel)}
              inbound={inboundFor(fuel)}
              disbursed={disbursedFor(fuel)}
              dispensedToday={overview?.daily?.litres?.[fuel] ?? 0}
              onMinLevelEdit={handleMinLevelEdit}
            />
          );
        })}
      </div>

      <TankDrawsCard
        state={tankDraws}
        busyId={drawBusy}
        onAuthorize={(row) => void authorizeDraw(row)}
        focusDraw={focusDraw}
      />

      {/**
       * HIS APPROVALS, drawn as the sheet he reads from: every trip his FINAL
       * approval has cleared, with the one status the sheet tracks — Pending
       * or Dispensed. The approval IS the release; nothing else gates the pump.
       */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h3 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
              Approved Lubricant Releases
            </h3>
            {approvedRows.length > 0 ? (
              <span className="grid h-7 min-w-[28px] place-items-center rounded-[4px] bg-[#ED351D] px-2 text-[13px] font-bold text-white">
                {formatQuantity(approvedRows.length)}
              </span>
            ) : null}
          </div>
          <div className="flex flex-1 items-center justify-end gap-3">
            <SearchField
              value={releaseQuery}
              onChange={(v) => {
                setReleaseQuery(v);
                setApprovedPage(0);
              }}
              placeholder="Search"
            />
            <select
              value={releaseCompany}
              onChange={(e) => {
                setReleaseCompany(e.target.value);
                setApprovedPage(0);
              }}
              aria-label="Filter by company"
              className="h-10 max-w-[170px] rounded-[6px] border border-[#E2E5E9] bg-white px-3 text-[13.5px] text-[#1B2432] outline-none focus:border-[#1B2432]"
            >
              {releaseCompanies.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <PeriodFilter
              value={releasePeriod}
              onChange={(v) => {
                setReleasePeriod(v);
                setApprovedPage(0);
              }}
              custom={releaseCustom.custom}
              customOpen={releaseCustom.open}
              onToggleCustom={releaseCustom.setOpen}
            >
              <CustomRangePicker
                custom={releaseCustom.custom}
                onSet={releaseCustom.set}
                onClear={() => {
                  releaseCustom.clear();
                  setApprovedPage(0);
                }}
              />
            </PeriodFilter>
            <FilterButton
              options={["All lubricants", "Diesel", "Gas"]}
              value={releaseFuel}
              counts={{
                "All lubricants": asks.length,
                Diesel: asks.filter((a) => a.request?.fuelType === "Diesel").length,
                Gas: asks.filter((a) => a.request?.fuelType === "Gas").length,
              }}
              onChange={(v) => {
                setReleaseFuel(v);
                setApprovedPage(0);
              }}
            />
          </div>
        </div>

        <div className="flex flex-col">
          <TableHead className="grid-cols-[1fr_1fr_1fr_1.1fr_1.1fr_0.8fr_0.9fr_1fr_1.1fr_0.9fr_44px] text-[13.5px] font-semibold text-[#1B2432]">
            <span>Date Approved</span>
            <span>Date Dispensed</span>
            <span>Customer</span>
            <span>Truck Head (Cap/Plate No.)</span>
            <span>Driver Details (Salary No./Name)</span>
            <span>Quantity</span>
            <span>Cost</span>
            <span>Destination</span>
            <span>Dispensed by</span>
            <span>Status</span>
            <span />
          </TableHead>
          {loading ? (
            <p className="py-6 text-[13px] text-[#5C6470]">Loading your approvals…</p>
          ) : approvedSlice.length === 0 ? (
            <p className="py-6 text-[13px] text-[#5C6470]">
              Nothing is waiting on the pump. A dispatch lands here the moment your final approval
              schedules it, and turns Dispensed once the department pours it.
            </p>
          ) : (
            approvedSlice.map((ask) => {
              const v = resolveVehicle(ask);
              const pour = pouredByTrip.get(ask.id);
              return (
                <div
                  key={ask.id}
                  className="grid grid-cols-[1fr_1fr_1fr_1.1fr_1.1fr_0.8fr_0.9fr_1fr_1.1fr_0.9fr_44px] items-center gap-3 border-b border-[#E2E5E9] py-3.5 text-[13.5px] text-[#344256]"
                >
                  <span>{dayLabel(ask.approvedAt)}</span>
                  <span>{pour ? dayLabel(pour.createdAt) : "—"}</span>
                  <span className="truncate">{ask.customer || "—"}</span>
                  <span className="truncate text-[#5C6470]">
                    {[v.capNumber, v.plate].filter((x) => x && x !== "—").join(" / ") || "—"}
                  </span>
                  <span className="truncate">
                    {[displayDriverSalary(ask.driver ?? undefined), v.driverName]
                      .filter((x) => x && x !== "—")
                      .join(" · ") || "—"}
                  </span>
                  <span>
                    {formatQuantity(ask.request.quantity)}{" "}
                    <span className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">
                      {unitLabel(ask.request.fuelType)}
                    </span>
                  </span>
                  <span className="font-medium text-[#1B2432]">
                    {formatMoney(ask.estimatedAmount)}
                  </span>
                  <span className="truncate">{ask.dropoff || "—"}</span>
                  <span className="truncate">{pour?.dispensedBy || "—"}</span>
                  <span>
                    <DisbursedPill done={Boolean(pour)} at={pour?.createdAt} />
                  </span>
                  <span className="justify-self-end" onClick={(e) => e.stopPropagation()}>
                    <RowActionMenu
                      open={menuFor === ask.id}
                      onOpenChange={(o) => setMenuFor(o ? ask.id : null)}
                      label={`Options for ${lubricantDispatchId(ask)}`}
                      width={170}
                      items={[{ label: "View Details", onSelect: () => setReleaseDetail(ask) }]}
                    />
                  </span>
                </div>
              );
            })
          )}
        </div>

        {approvedRows.length > 0 ? (
          <SummaryBar
            items={[
              {
                label: releaseCompany === "All companies" ? "Total releases" : releaseCompany,
                value: `${approvedRows.length} release${approvedRows.length === 1 ? "" : "s"}`,
              },
              { label: "Diesel", value: `${formatQuantity(releaseTotals.dieselQty)} L` },
              { label: "Gas", value: `${formatQuantity(releaseTotals.gasQty)} KG` },
              { label: "Dispensed", value: `${releaseTotals.dispensed} of ${approvedRows.length}` },
              { label: "Total cost", value: formatMoney(releaseTotals.cost) },
            ]}
          />
        ) : null}

        <Pager
          from={approvedRows.length === 0 ? 0 : safeApprovedPage * PAGE_SIZE + 1}
          to={Math.min((safeApprovedPage + 1) * PAGE_SIZE, approvedRows.length)}
          total={approvedRows.length}
          page={safeApprovedPage}
          pageCount={approvedPageCount}
          onPrev={() => setApprovedPage((p) => Math.max(0, p - 1))}
          onNext={() => setApprovedPage((p) => p + 1)}
          onExport={() =>
            exportCsv(
              "lubricant-approved-releases.csv",
              [
                "Date Approved",
                "Date Dispensed",
                "Customer",
                "Truck Head (Cap/Plate)",
                "Driver Details (Salary No./Name)",
                "Quantity",
                "Unit",
                "Cost",
                "Destination",
                "Dispensed by",
                "Status",
              ],
              approvedRows.map((ask) => {
                const v = resolveVehicle(ask);
                const pour = pouredByTrip.get(ask.id);
                return [
                  dayLabel(ask.approvedAt),
                  pour ? dayLabel(pour.createdAt) : "",
                  ask.customer ?? "",
                  [v.capNumber, v.plate].filter((x) => x && x !== "—").join(" / "),
                  [displayDriverSalary(ask.driver ?? undefined), v.driverName]
                    .filter((x) => x && x !== "—")
                    .join(" · "),
                  ask.request.quantity,
                  unitLabel(ask.request.fuelType),
                  ask.estimatedAmount,
                  ask.dropoff ?? "",
                  pour?.dispensedBy ?? "",
                  pour ? "Dispensed" : "Pending",
                ];
              }),
            )
          }
        />
      </Card>

      {/**
       * Restock Records, kept because the TM needs to see what entered the
       * tank (Fortune) — filed UNDER the releases board, the way he asked.
       */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <h3 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
              Restock Records
            </h3>
            {/* THE BLEND, SAID ON THE SCREEN HE RECONCILES FROM (18 Nov 2026).
                Every delivery carries the tank it found (volume and blend),
                what it was bought for, and the blend it left behind — so the
                weighted average can be checked here instead of in the book. */}
            <p className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">
              Tank before · purchase price · blend left behind
            </p>
          </div>
          <div className="flex flex-1 items-center justify-end gap-3">
            <SearchField
              value={restockQuery}
              onChange={(v) => {
                setRestockQuery(v);
                setRestockPage(0);
              }}
              placeholder="Search"
            />
            <PeriodFilter
              value={restockPeriod}
              onChange={(v) => {
                setRestockPeriod(v);
                setRestockPage(0);
              }}
              custom={restockCustom.custom}
              customOpen={restockCustom.open}
              onToggleCustom={restockCustom.setOpen}
            >
              <CustomRangePicker
                custom={restockCustom.custom}
                onSet={restockCustom.set}
                onClear={() => {
                  restockCustom.clear();
                  setRestockPage(0);
                }}
              />
            </PeriodFilter>
            <FilterButton
              options={["All lubricants", "Diesel", "Gas"]}
              value={restockFuel}
              counts={{
                "All lubricants": restocks.length,
                Diesel: restocks.filter((r) => r.fuelType === "Diesel").length,
                Gas: restocks.filter((r) => r.fuelType === "Gas").length,
              }}
              onChange={(v) => {
                setRestockFuel(v);
                setRestockPage(0);
              }}
            />
          </div>
        </div>

        <div className="flex flex-col">
          <TableHead className="grid-cols-[1.1fr_1fr_0.8fr_1fr_1.35fr_1fr_1fr_1fr] text-[14px] font-semibold text-[#1B2432]">
            <span>Restock ID</span>
            <span>Date</span>
            <span>Lubricant</span>
            <span>Quantity</span>
            <span>Tank Before</span>
            <span>Purchase ₦/Unit</span>
            <span>Blend After</span>
            <span>Logged by</span>
          </TableHead>
          {loading ? (
            <p className="py-6 text-[13px] text-[#5C6470]">Loading restock records…</p>
          ) : restockSlice.length === 0 ? (
            <p className="py-6 text-[13px] text-[#5C6470]">
              No delivery has been logged into the tank yet. Every diesel or gas purchase the
              department records appears here with who logged it.
            </p>
          ) : (
            restockSlice.map((row) => {
              const unit = unitLabel(row.fuelType);
              // Rows written before the blend existed carry 0/0, which is not a
              // tank that was empty for free — it is a record with no audit.
              const audited = Number(row.newWac ?? 0) > 0;
              const before = Number(row.previousQuantity ?? 0);
              const beforeWac = Number(row.previousWac ?? 0);
              const boughtAt = Number(row.unitCost ?? 0);
              return (
                <div
                  key={row.id}
                  className="grid grid-cols-[1.1fr_1fr_0.8fr_1fr_1.35fr_1fr_1fr_1fr] items-center gap-3 border-b border-[#E2E5E9] py-4 text-[13.5px] text-[#344256]"
                >
                  <span className="font-medium text-[#1B2432]">{row.reference}</span>
                  <span>{dayLabel(row.createdAt)}</span>
                  <span>{row.fuelType}</span>
                  <span>
                    {formatQuantity(row.quantity)}{" "}
                    <span className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">
                      {unit}
                    </span>
                  </span>
                  <span className="tabular-nums">
                    {audited ? (
                      <>
                        {formatQuantity(before)}{" "}
                        <span className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">
                          {unit}
                        </span>
                        {beforeWac > 0 ? (
                          <span className="text-[#5C6470]"> @ {formatMoney(beforeWac)}</span>
                        ) : null}
                      </>
                    ) : (
                      "—"
                    )}
                  </span>
                  <span className="tabular-nums">{boughtAt > 0 ? formatMoney(boughtAt) : "—"}</span>
                  <span className="tabular-nums font-medium text-[#1B2432]">
                    {audited ? formatMoney(Number(row.newWac)) : "—"}
                  </span>
                  <span>{row.loggedBy}</span>
                </div>
              );
            })
          )}
        </div>

        {/* A dash on an old delivery is "not recorded", never "zero" — saying so
            on the screen stops the empty audit from reading as a broken blend. */}
        {restockRows.some((r) => !(Number(r.newWac ?? 0) > 0)) ? (
          <p className="pt-2 text-[11.5px] leading-4 text-[#5C6470]">
            Deliveries logged before the blend was introduced have no tank audit — “—” means not
            recorded, not zero. Every delivery from now on fills these columns.
          </p>
        ) : null}

        {restockRows.length > 0 ? (
          <SummaryBar
            items={[
              { label: "Deliveries", value: String(restockRows.length) },
              { label: "Diesel in", value: `${formatQuantity(restockTotals.dieselQty)} L` },
              { label: "Gas in", value: `${formatQuantity(restockTotals.gasQty)} KG` },
              {
                label: "Delivery cost",
                value:
                  restockTotals.priced === restockRows.length
                    ? formatMoney(restockTotals.cost)
                    : `${formatMoney(restockTotals.cost)} (${restockRows.length - restockTotals.priced} unpriced)`,
              },
            ]}
          />
        ) : null}

        <Pager
          from={restockRows.length === 0 ? 0 : safeRestockPage * PAGE_SIZE + 1}
          to={Math.min((safeRestockPage + 1) * PAGE_SIZE, restockRows.length)}
          total={restockRows.length}
          page={safeRestockPage}
          pageCount={restockPageCount}
          onPrev={() => setRestockPage((p) => Math.max(0, p - 1))}
          onNext={() => setRestockPage((p) => p + 1)}
          onExport={() =>
            exportCsv(
              "lubricant-restocks.csv",
              [
                "Restock ID",
                "Date",
                "Lubricant",
                "Quantity",
                "Unit",
                "Cost per unit",
                "Tank before (volume)",
                "Blend before (per unit)",
                "Blend after (per unit)",
                "Logged by",
              ],
              restockRows.map((r) => [
                r.reference,
                dayLabel(r.createdAt),
                r.fuelType,
                r.quantity,
                unitLabel(r.fuelType),
                r.unitCost ?? "",
                r.previousQuantity ?? "",
                r.previousWac ?? "",
                r.newWac ?? "",
                r.loggedBy,
              ]),
            )
          }
        />
      </Card>
    </>
  );

  const log = (
    <>
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-label="Back to lubricant inventory"
          onClick={() => setView("inventory")}
          className="grid size-9 place-items-center rounded-full text-[#1B2432] hover:bg-white"
        >
          <ArrowLeft className="size-5" />
        </button>
        <h2 className="text-[19px] font-semibold tracking-[0.4px] text-[#1B2432] md:text-[21px]">
          Lubricant disbursed to dispatch
        </h2>
      </div>

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h3 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
              Logged Disbursal
            </h3>
            <span className="grid h-7 min-w-[28px] place-items-center rounded-[4px] bg-[#ED351D] px-2 text-[13px] font-bold text-white">
              {formatQuantity(disbursals.length)}
            </span>
          </div>
          <div className="flex flex-1 items-center justify-end gap-3">
            <SearchField
              value={logQuery}
              onChange={(v) => {
                setLogQuery(v);
                setLogPage(0);
              }}
              placeholder="Search"
            />
          </div>
        </div>

        {/**
         * The audit controls (PRD §6): the period the ledger is read in, the
         * client the litres belong to, and the window itself when neither
         * preset is honest enough. The department's own history carries the
         * same three; this is the money side reading the same facts.
         */}
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">Period</span>
            <select
              value={logPeriod}
              onChange={(e) => {
                setLogPeriod(e.target.value as LogPeriod);
                setLogPage(0);
              }}
              className="h-10 rounded-[6px] border border-[#E2E5E9] bg-white px-3 text-[13.5px] text-[#1B2432] outline-none focus:border-[#1B2432]"
            >
              {LOG_PERIODS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          {logPeriod === "Custom" && (
            <>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">From</span>
                <input
                  type="date"
                  value={logFrom}
                  onChange={(e) => {
                    setLogFrom(e.target.value);
                    setLogPage(0);
                  }}
                  className="h-10 rounded-[6px] border border-[#E2E5E9] bg-white px-3 text-[13.5px] text-[#1B2432] outline-none focus:border-[#1B2432]"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">To</span>
                <input
                  type="date"
                  value={logTo}
                  onChange={(e) => {
                    setLogTo(e.target.value);
                    setLogPage(0);
                  }}
                  className="h-10 rounded-[6px] border border-[#E2E5E9] bg-white px-3 text-[13.5px] text-[#1B2432] outline-none focus:border-[#1B2432]"
                />
              </label>
            </>
          )}
          <label className="flex flex-col gap-1">
            <span className="text-[11px] uppercase tracking-[0.4px] text-[#5C6470]">Client</span>
            <select
              value={logClient}
              onChange={(e) => {
                setLogClient(e.target.value);
                setLogPage(0);
              }}
              className="h-10 max-w-[220px] rounded-[6px] border border-[#E2E5E9] bg-white px-3 text-[13.5px] text-[#1B2432] outline-none focus:border-[#1B2432]"
            >
              {logClients.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-col">
          <TableHead className="grid-cols-[1fr_1fr_1.1fr_1.2fr_1.1fr_1fr_1fr_1.1fr] text-[13.5px] font-semibold text-[#1B2432]">
            <span>Dispatch ID</span>
            <span>Date</span>
            <span>Driver</span>
            <span>Truck Head</span>
            <span>Phone Number</span>
            <span>Lubricant</span>
            {/* The price this pour was CHARGED, snapshotted at the pump — never
                today's tank price applied to an old row (18 Nov 2026). */}
            <span>Applied ₦/L</span>
            <span>Dispensed by</span>
          </TableHead>
          {loading ? (
            <p className="py-6 text-[13px] text-[#5C6470]">Loading the disbursal ledger…</p>
          ) : logSlice.length === 0 ? (
            <p className="py-6 text-[13px] text-[#5C6470]">
              Nothing has been dispensed yet. Every disbursal the Lubricant department logs appears
              here exactly as the pump recorded it.
            </p>
          ) : (
            logSlice.map((row) => {
              const v = resolveVehicle(row);
              const capPlate = [v.capNumber, v.plate].filter((x) => x && x !== "—").join(" · ");
              return (
                <div
                  key={row.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setDetail(row)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") setDetail(row);
                  }}
                  className="grid cursor-pointer grid-cols-[1fr_1fr_1.1fr_1.2fr_1.1fr_1fr_1fr_1.1fr_40px] items-center gap-3 border-b border-[#E2E5E9] py-3.5 text-[13.5px] text-[#344256] hover:bg-[#F7F8F9]"
                >
                  <span className="font-medium text-[#1B2432]">{lubricantDispatchId(row)}</span>
                  <span>{dayLabel(row.createdAt)}</span>
                  <span>{v.driverName}</span>
                  <span className="text-[#5C6470]">{capPlate || "—"}</span>
                  <span className="text-[#5C6470]">{v.driverPhone || "—"}</span>
                  <span>{lubricantWithQuantity(row.fuelType, row.quantity)}</span>
                  <span className="tabular-nums">{formatMoney(row.unitPrice)}</span>
                  <span>{row.dispensedBy}</span>
                </div>
              );
            })
          )}
        </div>

        {logRows.length > 0 ? (
          <SummaryBar
            items={[
              {
                label: logClient !== "All clients" ? logClient : "Total entries",
                value: `${logRows.length} entr${logRows.length === 1 ? "y" : "ies"}`,
              },
              ...Object.entries(logTotals).map(([fuel, total]) => ({
                label: fuel,
                value: `${formatQuantity(total)} ${unitWord(fuel)}`,
              })),
              {
                label: "Total cost",
                value: formatMoney(logRows.reduce((sum, d) => sum + Number(d.amount ?? 0), 0)),
              },
            ]}
          />
        ) : null}

        <Pager
          from={logRows.length === 0 ? 0 : safeLogPage * PAGE_SIZE + 1}
          to={Math.min((safeLogPage + 1) * PAGE_SIZE, logRows.length)}
          total={logRows.length}
          page={safeLogPage}
          pageCount={logPageCount}
          onPrev={() => setLogPage((p) => Math.max(0, p - 1))}
          onNext={() => setLogPage((p) => p + 1)}
          onExport={() =>
            exportCsv(
              "lubricant-disbursals.csv",
              [
                "Dispatch ID",
                "Date",
                "Driver",
                "Truck Head",
                "Phone Number",
                "Client",
                "Lubricant",
                "Quantity",
                "Unit",
                "Applied per litre",
                "Dispensed by",
              ],
              logRows.map((d) => {
                const v = resolveVehicle(d);
                return [
                  lubricantDispatchId(d),
                  dayLabel(d.createdAt),
                  v.driverName,
                  [v.capNumber, v.plate].filter((x) => x && x !== "—").join(" / "),
                  v.driverPhone,
                  d.customer ?? d.trip?.customer ?? "",
                  d.fuelType,
                  d.quantity,
                  unitLabel(d.fuelType),
                  d.unitPrice,
                  d.dispensedBy,
                ];
              }),
            )
          }
        />

        {/** Print Report (PRD §6): the filtered window as a paper ledger —
            volumes only; pricing stays on the inventory view. */}
        <div className="flex justify-end">
          <button
            type="button"
            disabled={logRows.length === 0}
            onClick={() =>
              printDisbursalLedger(logRows, {
                period:
                  logPeriod === "Custom"
                    ? `${logFrom || "…"} → ${logTo || "…"}`
                    : logPeriod.toLowerCase(),
                client: logClient,
              })
            }
            className="flex h-10 items-center gap-2 rounded-[6px] border border-[#1B2432] px-5 text-[13.5px] font-semibold text-[#1B2432] hover:bg-[#F1F2F4] disabled:opacity-40"
          >
            <Printer className="size-4" />
            Print Report
          </button>
        </div>
      </Card>
    </>
  );

  const detailVehicle = detail ? resolveVehicle(detail) : null;

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 md:gap-[26px] md:p-[30px]">
      {view === "inventory" ? inventory : log}

      {/** An approval's own details — what the sheet holds, read-only. */}
      {releaseDetail ? (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[#141A1F]/60 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setReleaseDetail(null);
          }}
        >
          <div className="max-h-[90vh] w-[430px] max-w-full overflow-y-auto rounded-[10px] bg-white p-5 shadow-[0px_18px_50px_rgba(12,12,13,0.28)]">
            <h3 className="text-[20px] font-bold tracking-[0.4px] text-[#1B2432]">
              Dispatch Details
            </h3>
            <p className="mt-1 text-[11px] uppercase tracking-[0.4px] text-[#9CA3AF]">
              TICKET {lubricantDispatchId(releaseDetail)} <span className="mx-1">•</span>{" "}
              {dayLabel(releaseDetail.approvedAt ?? releaseDetail.createdAt).toUpperCase()}
            </p>
            {(() => {
              const v = resolveVehicle(releaseDetail);
              const pour = pouredByTrip.get(releaseDetail.id);
              return (
                <>
                  <div className="mt-4 flex flex-col gap-3 rounded-[6px] bg-[#F1F2F4] p-3">
                    <span className="text-[13px] font-bold text-[#1B2432]">
                      Vehicle &amp; Operator Details
                    </span>
                    <DetailRow label="Truck Head (Cap Number):" value={v.capNumber} />
                    <DetailRow label="Truck Head Plate Number:" value={v.plate} />
                    <DetailRow
                      label="Truck Tail assigned:"
                      value={[v.bodyType, v.tailNumber].filter((x) => x && x !== "—").join(" ")}
                    />
                    <DetailRow
                      label="Driver Assigned:"
                      value={[v.driverName, v.driverCode ? `(${v.driverCode})` : ""]
                        .filter(Boolean)
                        .join(" ")}
                    />
                    <DetailRow label="Driver Contact Phone:" value={v.driverPhone} />
                    <DetailRow label="Destination:" value={releaseDetail.dropoff || undefined} />
                  </div>

                  <div className="mt-4 flex flex-col gap-3 rounded-[6px] bg-[#F1F2F4] p-3">
                    <span className="text-[13px] font-bold text-[#1B2432]">Lubricant</span>
                    <DetailRow
                      label="Quantity:"
                      value={`${formatQuantity(releaseDetail.request.quantity)} ${unitLabel(
                        releaseDetail.request.fuelType,
                      )}`}
                    />
                    <DetailRow label="Date Approved:" value={dayLabel(releaseDetail.approvedAt)} />
                    <DetailRow
                      label="Date Dispensed:"
                      value={pour ? dayLabel(pour.createdAt) : "Not yet dispensed"}
                    />
                    <DetailRow label="Dispensed by:" value={pour?.dispensedBy || "—"} />
                  </div>
                </>
              );
            })()}
            <div className="mt-5 flex items-center justify-end">
              <button
                type="button"
                onClick={() => setReleaseDetail(null)}
                className="h-9 rounded-[6px] px-3 text-[13px] font-semibold text-[#ED351D] hover:bg-[#FDECEA]"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {detail && detailVehicle ? (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[#141A1F]/60 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setDetail(null);
          }}
        >
          <div className="max-h-[90vh] w-[430px] max-w-full overflow-y-auto rounded-[10px] bg-white p-5 shadow-[0px_18px_50px_rgba(12,12,13,0.28)]">
            <h3 className="text-[20px] font-bold tracking-[0.4px] text-[#1B2432]">
              Dispatch Details
            </h3>
            <p className="mt-1 text-[11px] uppercase tracking-[0.4px] text-[#9CA3AF]">
              TICKET {lubricantDispatchId(detail)} <span className="mx-1">•</span>{" "}
              {dayLabel(detail.createdAt).toUpperCase()}
            </p>

            <div className="mt-4 flex flex-col gap-3 rounded-[6px] bg-[#F1F2F4] p-3">
              <span className="text-[13px] font-bold text-[#1B2432]">
                Vehicle & Operator Details
              </span>
              <DetailRow label="Truck Head (Cap Number):" value={detailVehicle.capNumber} />
              <DetailRow label="Truck Head Plate Number:" value={detailVehicle.plate} />
              <DetailRow
                label="Truck Tail assigned:"
                value={[detailVehicle.bodyType, detailVehicle.tailNumber]
                  .filter((x) => x && x !== "—")
                  .join(" ")}
              />
              <DetailRow
                label="Driver Assigned:"
                value={[
                  detailVehicle.driverName,
                  detailVehicle.driverCode ? `(${detailVehicle.driverCode})` : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              />
              <DetailRow label="Driver Contact Phone:" value={detailVehicle.driverPhone} />
              <DetailRow
                label="Destination:"
                value={detail.destination || detail.trip?.dropoff || undefined}
              />
            </div>

            <div className="mt-4 flex flex-col gap-2">
              <span className="text-[13px] font-bold text-[#1B2432]">Dispensed</span>
              <div className="flex items-center gap-2">
                <span className="flex-1 rounded-[4px] bg-[#F1F2F4] px-3 py-2 text-[13px] text-[#344256]">
                  {detail.fuelType}
                </span>
                <span className="w-[130px] rounded-[4px] bg-[#F1F2F4] px-3 py-2 text-right text-[13px] font-semibold tabular-nums text-[#1B2432]">
                  {formatQuantity(detail.quantity)}
                </span>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-2">
              <span className="text-[13px] font-bold text-[#1B2432]">Dispensed by</span>
              <span className="rounded-[4px] bg-[#F1F2F4] px-3 py-2 text-[13px] text-[#344256]">
                {detail.dispensedBy}
              </span>
            </div>

            <p className="mt-3 text-[11px] leading-4 text-[#9CA3AF]">
              As logged at the pump — the entry itself is never edited, so the ledger stays true.
              The pour was approved and released to the truck when it was written.
            </p>

            <div className="mt-5 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setDetail(null)}
                className="h-9 rounded-[6px] px-3 text-[13px] font-semibold text-[#ED351D] hover:bg-[#FDECEA]"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {pricingOpen ? (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[#141A1F]/60 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPricingOpen(false);
          }}
        >
          <div className="w-[520px] max-w-full rounded-[10px] bg-white p-5 shadow-[0px_18px_50px_rgba(12,12,13,0.28)]">
            <h3 className="text-[18px] font-bold tracking-[0.4px] text-[#1B2432]">
              Manage Lubricant Pricing
            </h3>
            {FUELS.map((fuel) => (
              <div key={fuel} className="mt-4 flex flex-col gap-2.5 rounded-[6px] bg-[#F1F2F4] p-4">
                <span className="text-[13px] font-bold text-[#1B2432]">Bulk {fuel} Storage</span>
                <label className="text-[12.5px] text-[#344256]">
                  Price per {fuel === "Gas" ? "KG" : "LITRES"} (₦){" "}
                  <span className="text-[#ED351D]">*</span>
                </label>
                <div className="flex items-center gap-3">
                  <input
                    value={priceDraft[fuel] ?? ""}
                    onChange={(e) =>
                      setPriceDraft((cur) => ({
                        ...cur,
                        [fuel]: e.target.value.replace(/[^0-9.]/g, ""),
                      }))
                    }
                    inputMode="numeric"
                    className="h-11 flex-1 rounded-[6px] border border-[#E2E5E9] bg-white px-3 text-[14px] tabular-nums text-[#1B2432] outline-none focus:border-[#1B2432]"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPricePending(fuel)}
                    className="h-11 rounded-[6px] bg-[#ED351D] px-6 text-[14px] font-semibold text-white hover:bg-[#d92c15] disabled:opacity-50"
                  >
                    Update
                  </button>
                </div>
              </div>
            ))}
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setPricingOpen(false)}
                className="h-9 rounded-[6px] px-3 text-[13px] font-semibold text-[#5C6470] hover:bg-[#F1F2F4]"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={pricePending !== null}
        title="Update this price?"
        body={
          pricePending
            ? `Are you sure you want to update the ${pricePending} price to ₦${formatQuantity(
                Number(pricePending ? priceDraft[pricePending] : 0),
              )} per ${pricePending === "Gas" ? "kg" : "litre"}? Every new disbursal is priced at it — history keeps the rate it was pumped at.`
            : ""
        }
        confirmLabel="Confirm"
        busy={busy}
        onConfirm={() => void confirmPrice()}
        onCancel={() => setPricePending(null)}
      />

      <RestockModal
        open={restocking !== false}
        stocks={overview?.stocks ?? []}
        initialFuel={restocking === false ? undefined : restocking}
        onClose={() => setRestocking(false)}
        onDone={(message) => {
          setRestocking(false);
          toast.success(message);
          void refresh();
        }}
      />
    </div>
  );
}
