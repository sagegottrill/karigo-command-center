import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Search, X } from "lucide-react";
import { TelemetryWall, type DrillKey } from "./telemetry-wall";
import {
  accountService,
  dashboardService,
  engineeringService,
  fleetService,
  inventoryService,
  lubricantService,
  wallAssets,
} from "@/lib/fleetopsx/services";
import { liveListFuelRequests } from "@/lib/fleetopsx/live-api";
import {
  buildWallStats,
  isDisbursedSheet,
  roadOf,
  type WallInput,
} from "@/lib/fleetopsx/wall-stats";
import { buildStoreOverview } from "@/lib/fleetopsx/store-overview";
import { inPeriod, periodRange, type PeriodKind, type PeriodRange } from "@/lib/fleetopsx/period";
import { isReturnedRequest, tripBucket } from "@/lib/fleetopsx/status-buckets";
import { displayRequestId } from "@/lib/fleetopsx/request-id";
import { classifyStoreLine } from "@/lib/fleetopsx/indirect-categories";
import { formatMoney } from "@/lib/fleetopsx/lubricant";
import type { InventoryItem, InventoryRequisition } from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

/**
 * THE TRANSPORT MANAGER'S LIVE OPERATIONS BOARD (owner word, 20 Nov 2026).
 *
 * The director's television frame, in the working portal: the same four desks,
 * the same dark band, the same trajectory strip — because the TM liked the long
 * view and asked for his dashboard to BE that screen. Two differences, both the
 * owner's:
 *
 *   1. HIS IS NOT GLASS. Every card opens the rows behind its figure — the
 *      requests at that status, the dispatch sheets in that cost, the truck
 *      list, the roster — so the board is a door to the work, not a picture.
 *   2. IT FITS THE WINDOW. The portal has a sidebar and a header, so the board
 *      is scaled to whatever space is left and never scrolls: one frame, the
 *      way the television shows it.
 *
 * The figures come from buildWallStats — the SAME function the wall reads — so
 * the TM and the Director can never be looking at two different numbers for the
 * same word. Completed means 784 till date on both, or neither.
 */

/** One line in the drill drawer. */
export type DrillRow = {
  primary: string;
  secondary?: string;
  value?: string;
  tone?: "ink" | "green" | "red" | "amber";
};

type Drill = { title: string; note?: string; rows: DrillRow[] };

const cash = (value: number) => formatMoney(Math.round(Number(value ?? 0) || 0));

const dayOf = (value: string | Date | null | undefined) => {
  if (!value) return "—";
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString().slice(0, 10);
};

/**
 * A ROW NAMES THE TRUCK, NOT ITS UUID (owner report, 25 Nov 2026).
 *
 * The fleet drill printed `5a3fe92f-a2e7-4f02-9391-3d0f648e9b94` because it read
 * fields the payload never carries (`cap`, `reg`) and fell through to `id`. The
 * roster's own words are `number` (the cap, `P025`) and `registration` (the
 * plate, `MGN899ZJ`) — the same pair the Fleet Registry prints.
 */
const assetLabel = (number: unknown, plate: unknown) => {
  const clean = (v: unknown) => {
    const text = String(v ?? "").trim();
    return !text || /^none$/i.test(text) ? "" : text;
  };
  const num = clean(number);
  const reg = clean(plate);
  return [num, reg ? `(${reg})` : ""].filter(Boolean).join(" ") || "—";
};

/** `Truck Head · LOCAL` — the roster's own word for the asset, never a guess. */
const assetKind = (side: string, kind: unknown) => {
  const word = String(kind ?? "").trim();
  return /^unknown$/i.test(word) || !word ? side : `${side} · ${word}`;
};

/** The route as the partner board writes it: pickup → dropoff, or a dash. */
const laneOf = (trip: any) =>
  [trip.pickup || trip.origin, trip.dropoff || trip.destination].filter(Boolean).join(" → ") || "—";

const toneOfStatus = (status: string): DrillRow["tone"] => {
  if (/complet/i.test(status)) return "green";
  if (/declin/i.test(status)) return "red";
  if (/pending|returned/i.test(status)) return "amber";
  return "ink";
};

/** The request rows under a status, newest first. */
function requestRows(trips: WallInput["trips"], match: (trip: any) => boolean): DrillRow[] {
  return trips
    .filter(match)
    .slice()
    .sort((a, b) => new Date(String(b.createdAt ?? 0)).getTime() - new Date(String(a.createdAt ?? 0)).getTime())
    .map((trip: any) => ({
      primary: `${displayRequestId(trip)} · ${trip.customer?.trim() || "Partner"}`,
      secondary: `${laneOf(trip)} · ${dayOf(trip.createdAt)}`,
      value: String(trip.status ?? "—"),
      tone: toneOfStatus(String(trip.status ?? "")),
    }));
}

/**
 * THE STATUS PALETTE, taken from the partner board.
 *
 * One word, one colour, in both screens: Scheduled is the same green the
 * partner sees, In transit the same violet. The pill is a tint — a 12% wash of
 * the colour with the colour's own ink — so the word IS the colour instead of
 * white type on a solid block that reads as a button.
 */
type StatusTone = { ground: string; ink: string; dot: string };

const TONES = {
  red: { ground: "#FDECEA", ink: "#B42318", dot: "#ED351D" },
  amber: { ground: "#FEF6E7", ink: "#8A5A00", dot: "#F99E1F" },
  orange: { ground: "#FEF0E1", ink: "#9C4E00", dot: "#F99E1F" },
  cyan: { ground: "#E6F7FA", ink: "#0E7490", dot: "#30B0C7" },
  green: { ground: "#E7F6EC", ink: "#137A3D", dot: "#34C759" },
  purple: { ground: "#FBEBFD", ink: "#8E1C9E", dot: "#CB30E0" },
  blue: { ground: "#E8F2FF", ink: "#0055B3", dot: "#007AFF" },
  grey: { ground: "#F1F2F4", ink: "#5C6470", dot: "#C4CAD2" },
} satisfies Record<string, StatusTone>;

const STATUS_TONE: Array<[RegExp, StatusTone]> = [
  [/declin|reject|cancel|withdraw/i, TONES.red],
  [/return/i, TONES.red],
  [/pending|await|request|check ?up|maintenance|repair/i, TONES.amber],
  [/seen|open/i, TONES.orange],
  [/assign/i, TONES.cyan],
  [/schedul|load|offload/i, TONES.green],
  [/transit|dispatch|en route|on trip/i, TONES.purple],
  [/complet|approv|availab|deliver|released/i, TONES.blue],
  [/delet|archiv|closed|inactive/i, TONES.grey],
];

const toneOfValue = (value: string): StatusTone =>
  STATUS_TONE.find(([pattern]) => pattern.test(value))?.[1] ?? TONES.grey;

/** Money and counts keep their own type; a status word becomes a pill. */
const isStatusWord = (value: string) => !/[0-9\u20a6%]/.test(value);

function StatusChip({ value }: { value: string }) {
  const tone = toneOfValue(value);
  return (
    <span
      className="inline-flex h-[21px] shrink-0 items-center gap-1.5 rounded px-2 text-[11px] font-semibold"
      style={{ backgroundColor: tone.ground, color: tone.ink }}
    >
      <span className="size-1.5 rounded-full" style={{ backgroundColor: tone.dot }} />
      {value}
    </span>
  );
}

function FilterChip({
  label,
  count,
  active,
  tone,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  tone?: StatusTone;
  onClick: () => void;
}) {
  const ground = tone ?? TONES.grey;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex h-[26px] items-center gap-1.5 rounded border px-2 text-[11.5px] font-medium transition-colors",
        active ? "border-transparent" : "border-[#E4E6EA] bg-white text-[#5C6470] hover:bg-[#F5F6F8]",
      )}
      style={active ? { backgroundColor: ground.ground, color: ground.ink } : undefined}
    >
      {tone ? <span className="size-1.5 rounded-full" style={{ backgroundColor: ground.dot }} /> : null}
      {label}
      <span className={cn("tabular-nums", active ? "opacity-70" : "text-[#8E95A1]")}>{count}</span>
    </button>
  );
}

/**
 * THE DRAWER'S BODY.
 *
 * A long drill — 956 partner requests — is unreadable as a plain scroll, so it
 * carries its own search and a status filter built from the rows in hand: the
 * counts are computed from the list, never declared, so a chip can never
 * promise a row the list does not have.
 */
function DrillBody({ rows }: { rows: DrillRow[] }) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<string | null>(null);

  const counts = useMemo(() => {
    const tally = new Map<string, number>();
    for (const row of rows) {
      if (!row.value || !isStatusWord(row.value)) continue;
      tally.set(row.value, (tally.get(row.value) ?? 0) + 1);
    }
    return [...tally.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([value, count]) => ({ value, count }));
  }, [rows]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (status && row.value !== status) return false;
      if (!needle) return true;
      return `${row.primary} ${row.secondary ?? ""} ${row.value ?? ""}`
        .toLowerCase()
        .includes(needle);
    });
  }, [rows, query, status]);

  return (
    <>
      <div className="border-b border-[#E4E6EA] px-5 py-2.5">
        <div className="flex h-9 items-center gap-2 rounded border border-[#E4E6EA] bg-white px-2.5 focus-within:border-[#5C6470]/50">
          <Search size={14} className="shrink-0 text-[#8E95A1]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search reference, partner, route…"
            className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[#1B2432] outline-none placeholder:text-[#A7ADB6]"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="grid size-5 shrink-0 place-items-center rounded text-[#8E95A1] hover:bg-[#F1F2F4]"
            >
              <X size={12} />
            </button>
          ) : null}
        </div>
      </div>

      {counts.length > 1 ? (
        <div className="flex flex-wrap gap-1.5 border-b border-[#E4E6EA] px-5 py-2.5">
          <FilterChip
            label="All"
            count={rows.length}
            active={status === null}
            onClick={() => setStatus(null)}
          />
          {counts.map((entry) => (
            <FilterChip
              key={entry.value}
              label={entry.value}
              count={entry.count}
              tone={toneOfValue(entry.value)}
              active={status === entry.value}
              onClick={() => setStatus(status === entry.value ? null : entry.value)}
            />
          ))}
        </div>
      ) : null}

      <div className="flex items-center justify-between border-b border-[#E4E6EA] px-5 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#8E95A1]">
        <span>
          {shown.length === rows.length
            ? `${rows.length} row${rows.length === 1 ? "" : "s"}`
            : `${shown.length} of ${rows.length} rows`}
        </span>
        <span>Newest first</span>
      </div>

      <div className="flex-1 overflow-y-auto">
        {shown.length === 0 ? (
          <p className="px-5 py-6 text-[13px] text-[#5C6470]">
            {rows.length === 0 ? "Nothing behind this figure yet." : "No row matches that."}
          </p>
        ) : (
          <ul className="divide-y divide-[#EEF0F3]">
            {shown.map((row, i) => (
              <li key={`${row.primary}-${i}`} className="flex items-start justify-between gap-3 px-5 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-[12.5px] font-medium text-[#1B2432]">{row.primary}</p>
                  {row.secondary ? (
                    <p className="truncate text-[11px] text-[#8E95A1]">{row.secondary}</p>
                  ) : null}
                </div>
                {row.value ? (
                  isStatusWord(row.value) ? (
                    <StatusChip value={row.value} />
                  ) : (
                    <span
                      className={cn(
                        "shrink-0 text-[11.5px] font-semibold tabular-nums",
                        row.tone === "green"
                          ? "text-[#22B573]"
                          : row.tone === "red"
                            ? "text-[#ED351D]"
                            : row.tone === "amber"
                              ? "text-[#B7791F]"
                              : "text-[#1B2432]",
                      )}
                    >
                      {row.value}
                    </span>
                  )
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

/**
 * WHAT IS BEHIND THE FIGURE.
 *
 * Every drill answers from the same lists the board counted, filtered with the
 * same bucket rule — so a card that says 25 Seen opens exactly 25 rows, never a
 * list the board did not count.
 */
/** One money row: what the drawer prints, plus the number it has to add up to. */
type MoneyRow = DrillRow & { amount: number };

/**
 * THE DIRECT COST CARD'S OWN ROWS (owner report, 25 Nov 2026: "Direct cost is
 * wrong the figures if you add them").
 *
 * The card is ROAD + DIESEL + GAS. Road is the six commitments on a DISBURSED
 * sheet of a trip that is not pending, declined or cancelled; the two fuel
 * lines are what the pump actually poured in the window — never the litres a
 * sheet merely asked for. Every line below is one of those terms, priced by the
 * same rule, so the drawer adds up to the figure it opened from.
 */
function directCostRows(input: WallInput, range: PeriodRange): MoneyRow[] {
  const rows: MoneyRow[] = [];
  for (const trip of input.trips) {
    const bucket = tripBucket(trip);
    if (bucket === "pending" || bucket === "declined") continue;
    if (String(trip.status) === "Cancelled") continue;
    if (!inPeriod((trip as any).createdAt, range)) continue;
    if (!isDisbursedSheet(trip)) continue;
    const total = roadOf(trip);
    if (!(total > 0)) continue;
    rows.push({
      primary: `${displayRequestId(trip)} · ${(trip as any).customer?.trim() || "Partner"}`,
      secondary: `${laneOf(trip)} · ${dayOf((trip as any).createdAt)}`,
      value: cash(total),
      amount: total,
    });
  }
  const pourRow = (
    at: unknown,
    fuelType: unknown,
    qty: number,
    amount: number,
    who?: unknown,
  ) => {
    const fuel = String(fuelType ?? "");
    if (fuel !== "Diesel" && fuel !== "Gas") return;
    if (!inPeriod(at as any, range)) return;
    if (!(amount > 0)) return;
    const name = String(who ?? "").trim();
    rows.push({
      primary: `${Math.round(qty).toLocaleString("en-NG")} ${fuel === "Gas" ? "KG" : "L"} ${fuel.toLowerCase()}`,
      secondary: `Poured · ${dayOf(at as any)}${name ? ` · ${name}` : ""}`,
      value: cash(amount),
      amount,
    });
  };
  for (const p of input.pours as any[]) {
    pourRow(
      p.dispensedAt ?? p.createdAt,
      p.fuelType,
      Number(p.quantity ?? 0),
      Number(p.amount ?? 0),
      p.truckReg || p.requestedFor,
    );
  }
  for (const d of input.disbursals as any[]) {
    pourRow(
      d.createdAt,
      d.fuelType,
      Number(d.quantity ?? 0),
      Number(d.amount ?? 0),
      d.truckReg || d.recipient,
    );
  }
  return rows;
}

/** The Indirect cost card's own rows: the store's money and the workshop's. */
function indirectCostRows(input: WallInput, range: PeriodRange): MoneyRow[] {
  const rows: MoneyRow[] = [];
  for (const m of input.movements as any[]) {
    const kind = String(m.kind ?? "");
    if (!["Issue", "Purchase", "Return"].includes(kind)) continue;
    if (!inPeriod(m.actedAt, range)) continue;
    const value = (kind === "Return" ? -1 : 1) * Math.abs(Number(m.value ?? 0));
    if (!value) continue;
    rows.push({
      primary: String(m.itemName ?? m.sku ?? "Store line"),
      secondary: `${kind} · ${classifyStoreLine(
        `${m.costCategory ?? ""} ${m.itemName ?? ""} ${m.sku ?? ""}`,
      )} · ${dayOf(m.actedAt)}`,
      value: cash(value),
      amount: value,
    });
  }
  for (const o of input.workOrders as any[]) {
    if (String(o.status) === "Cancelled") continue;
    const moment = o.completedAt || o.reportedAt;
    if (!inPeriod(moment, range)) continue;
    const value = Number(o.cost ?? 0);
    if (!value) continue;
    rows.push({
      primary: String(o.truckReg || o.id || "Work order"),
      secondary: `External labour · ${dayOf(moment)}`,
      value: cash(value),
      amount: value,
    });
  }
  for (const e of (input.expenses ?? []) as any[]) {
    if (String(e.type ?? "") !== "Other") continue;
    if (String(e.status ?? "") === "Rejected") continue;
    if (/engineering/i.test(String(e.requester ?? ""))) continue;
    const value = Number(e.amount ?? 0);
    if (!(value > 0)) continue;
    if (!inPeriod(e.date ?? e.createdAt, range)) continue;
    rows.push({
      primary: String(e.description || e.category || "Other expense"),
      secondary: `Other · ${dayOf(e.date ?? e.createdAt)}`,
      value: cash(value),
      amount: value,
    });
  }
  return rows;
}

/** The drawer's shape: highest money first, with the raw numbers dropped. */
const moneyRows = (rows: MoneyRow[]): DrillRow[] =>
  [...rows]
    .sort((a, b) => b.amount - a.amount)
    .map((row) => ({ primary: row.primary, secondary: row.secondary, value: row.value, tone: row.tone }));
function buildDrill(
  key: DrillKey,
  input: WallInput,
  range: PeriodRange,
  assets: { tankValue: number; storeValue: number; total: number } | null,
): Drill {
  const { trips, heads, tails, drivers, pours, disbursals, workOrders, movements, expenses } = input;
  const rangeNote = range.label;
  switch (key) {
    case "requests":
      return {
        title: "Partner requests — raised till date",
        note: `${trips.length} requests on the board, every one of them, whatever its age.`,
        rows: requestRows(trips, () => true),
      };
    case "pending":
      return {
        title: "Pending",
        note: "Requested, not yet opened by the desk.",
        rows: requestRows(trips, (t) => tripBucket(t) === "pending" && !isReturnedRequest(t)),
      };
    case "seen":
      return {
        title: "Seen",
        note: "Approved, or owed a confirmation — the partner now reads it as Seen.",
        rows: requestRows(trips, (t) => {
          const bucket = tripBucket(t);
          return bucket === "approved" || bucket === "awaiting";
        }),
      };
    case "scheduled":
      return {
        title: "Scheduled",
        note: "On the dispatch board with a crew.",
        rows: requestRows(trips, (t) => tripBucket(t) === "scheduled"),
      };
    case "inTransit":
      return {
        title: "In transit",
        note: "On the road right now.",
        rows: requestRows(trips, (t) => tripBucket(t) === "inTransit"),
      };
    case "completed":
      return {
        title: "Completed — till date",
        note: "Every dispatch the yard has closed.",
        rows: requestRows(trips, (t) => tripBucket(t) === "completed"),
      };
    case "declined":
      return {
        title: "Declined",
        note: "Requests the desk turned down.",
        rows: requestRows(trips, (t) => tripBucket(t) === "declined"),
      };
    case "returned":
      return {
        title: "Sent back",
        note: "Handed to the partner to correct.",
        rows: requestRows(trips, isReturnedRequest),
      };
    case "cost-direct": {
      const rows = directCostRows(input, range);
      return {
        title: "Direct cost — the dispatch sheets and the pump",
        note: `${rows.length} commitment${rows.length === 1 ? "" : "s"} — the dispatch sheets plus what the pump poured, for ${rangeNote}.`,
        rows: moneyRows(rows),
      };
    }
    case "cost-indirect": {
      const rows = indirectCostRows(input, range);
      // THE SAME RECEIPT AS THE OTHER TWO DRAWERS (owner report, 25 Nov 2026:
      // "Indirect cost the same thing"): the count and the money it adds up to
      // are printed, so the list can be checked against the card at a glance
      // instead of trusting that it reconciles.
      const total = rows.reduce((sum, row) => sum + row.amount, 0);
      return {
        title: "Indirect cost — purchases, issues, labour, claims",
        note: `${rows.length} rows — the store's money and the workshop's, ${cash(total)} for ${rangeNote}.`,
        rows: moneyRows(rows),
      };
    }
    /**
     * TOTAL COST IS THE SUM OF THE TWO CARDS, SO ITS DRAWER SHOWS BOTH (owner
     * report, 25 Nov 2026: "Total cost Same thing"). The card reads Direct +
     * Indirect but used to open the Direct drawer alone, so its rows could
     * never match the figure above them. It lists every line of both now, and
     * the note states the arithmetic the card printed.
     */
    case "cost-total": {
      const direct = directCostRows(input, range);
      const indirect = indirectCostRows(input, range);
      const directSum = direct.reduce((sum, row) => sum + row.amount, 0);
      const indirectSum = indirect.reduce((sum, row) => sum + row.amount, 0);
      return {
        title: "Total cost — direct and indirect together",
        note: `${direct.length + indirect.length} rows — Direct ${cash(directSum)} + Indirect ${cash(indirectSum)} = Total ${cash(directSum + indirectSum)}, for ${rangeNote}.`,
        rows: moneyRows([...direct, ...indirect]),
      };
    }
    case "diesel-today":
    case "diesel-month": {
      const window = key === "diesel-today" ? "day" : "month";
      const rows: DrillRow[] = [];
      const take = (at: any, fuelType: string, qty: number, amount: number, who?: string) => {
        if (String(fuelType) !== "Diesel") return;
        if (!inPeriod(at, range)) return;
        rows.push({
          primary: `${Math.round(qty).toLocaleString("en-NG")} L diesel`,
          secondary: `${dayOf(at)}${who ? ` · ${who}` : ""}`,
          value: cash(amount),
        });
      };
      for (const p of pours as any[]) {
        take(p.dispensedAt ?? p.createdAt, p.fuelType, Number(p.quantity ?? 0), Number(p.amount ?? 0), p.requestedFor || p.requestedBy);
      }
      for (const d of disbursals as any[]) {
        take(d.createdAt, d.fuelType, Number(d.quantity ?? 0), Number(d.amount ?? 0), d.truckReg || d.recipient);
      }
      return {
        title: key === "diesel-today" ? "Diesel poured today" : "Diesel poured this month",
        note:
          window === "day"
            ? "The yard's own day (Africa/Lagos)."
            : "Month to date, from the pump's ledgers.",
        rows,
      };
    }
    case "fleet": {
      const rows: DrillRow[] = [
        ...heads.map<DrillRow>((h: any) => ({
          primary: assetLabel(h.number ?? h.cabId, h.registration),
          // The dash payload carries no driver, so the old line claimed "no
          // driver" for every truck. The roster's category is what it does
          // know; the driver's name lives on the Staff registry and dispatches.
          secondary: assetKind("Truck Head", h.make),
          value: String(h.status ?? "—"),
          tone: /available/i.test(String(h.status)) ? "green" : "ink",
        })),
        ...tails.map<DrillRow>((t: any) => ({
          primary: assetLabel(t.number, t.registration),
          secondary: assetKind("Truck Tail", t.type),
          value: String(t.status ?? "—"),
          tone: /available/i.test(String(t.status)) ? "green" : "ink",
        })),
      ];
      return {
        title: "Fleet registry",
        note: `${heads.length} heads · ${tails.length} tails${assets ? ` · fuel & parts held ${cash(assets.total)}` : ""}.`,
        rows,
      };
    }
    case "staff":
      return {
        title: "Staff registry — driver roster",
        note: `${drivers.length} drivers on the roster.`,
        rows: (drivers as any[]).map((d) => ({
          primary: String(d.name ?? d.fullName ?? "Driver"),
          secondary: `${d.phone || "no phone"} · licence ${dayOf(d.licenseExpiry)}`,
          value: String(d.status ?? "—"),
          tone: /available|active/i.test(String(d.status)) ? "green" : "ink",
        })),
      };
  }
}

/**
 * The board's own 1600×900 canvas, scaled to the space the portal leaves it.
 *
 * Same rule as the television: the design's proportions never reflow, so a
 * maximised browser, a laptop and a small window all show one whole frame with
 * no scrolling and nothing cropped.
 */
function useBoardFit() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  // 1600×900 is the design's floor, not a letterbox (owner word, 20 Nov 2026).
  // Scaling by the tighter axis alone left blank bands on the other one — a
  // wide portal showed the whole board with empty space each side. The canvas
  // is now widened (or heightened) to whatever the window leaves, at ONE
  // uniform scale, so the board fills the frame with nothing cropped and
  // nothing stretched: only the columns get the extra room.
  const [frame, setFrame] = useState({ scale: 1, width: 1600, height: 900 });
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const fit = () => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (!w || !h) return;
      const scale = Math.min(w / 1600, h / 900);
      if (!scale) return;
      setFrame({
        scale,
        width: Math.max(1600, Math.round(w / scale)),
        height: Math.max(900, Math.round(h / scale)),
      });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, []);
  return { hostRef, ...frame };
}

export function LiveOpsBoard() {
  const navigate = useNavigate();
  const { hostRef, scale, width, height } = useBoardFit();
  const [input, setInput] = useState<WallInput | null>(null);
  // The store card's own reads: the shelf and its request queue. The movement
  // ledger is already on the board (the cost rows use it).
  const [storeItems, setStoreItems] = useState<InventoryItem[]>([]);
  const [storeRequests, setStoreRequests] = useState<InventoryRequisition[]>([]);
  const [assets, setAssets] = useState<
    { tankValue: number; storeValue: number; total: number; unpricedLines: number } | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [periodKind, setPeriodKind] = useState<PeriodKind>("day");
  const [customFrom, setCustomFrom] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 6);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });
  const [customTo, setCustomTo] = useState<string>(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });
  const [clock, setClock] = useState<Date | null>(null);
  const [drill, setDrill] = useState<DrillKey | null>(null);

  useEffect(() => {
    const tick = () => setClock(new Date());
    tick();
    const id = window.setInterval(tick, 60_000);
    return () => window.clearInterval(id);
  }, []);

  /**
   * One read of the board, then every 30 seconds.
   *
   * A list that fails must not blank its section: each read falls back to what
   * the board already had, so a dropped request leaves the rest of the screen
   * standing rather than painting zeroes over real figures.
   */
  const load = useCallback(async () => {
    const read = async <T,>(call: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await Promise.resolve(call());
      } catch {
        return fallback;
      }
    };
    try {
      const [
        overview,
        tails,
        disbursals,
        workOrders,
        movements,
        pours,
        expenses,
        holdings,
        storeRows,
        storeReqs,
      ] = await Promise.all([
        read(() => dashboardService.getOverview(), null),
        read(() => fleetService.listTails(), []),
        read(() => lubricantService.disbursals(), []),
        read(() => engineeringService.listWorkOrders(), []),
        read(() => inventoryService.movements(), []),
        read(() => liveListFuelRequests("?status=Dispensed&limit=500"), null),
        read(() => accountService.list(), []),
        read(() => wallAssets(), null),
        read(() => inventoryService.list(), [] as InventoryItem[]),
        read(() => inventoryService.requisitions(), [] as InventoryRequisition[]),
      ]);
      const loaded =
        !!overview && Array.isArray((overview as any).trips) && Array.isArray((overview as any).drivers);
      if (!loaded) {
        setError("The live operation did not answer — showing the last figures it gave us.");
        return;
      }
      setInput({
        trips: (overview.trips ?? []) as WallInput["trips"],
        heads: (overview.trucks ?? []) as WallInput["heads"],
        drivers: (overview.drivers ?? []) as WallInput["drivers"],
        tails: (tails ?? []) as WallInput["tails"],
        disbursals: (disbursals ?? []) as WallInput["disbursals"],
        workOrders: (workOrders ?? []) as WallInput["workOrders"],
        movements: (movements ?? []) as WallInput["movements"],
        pours: ((pours as any)?.requests ?? []) as WallInput["pours"],
        expenses: (expenses ?? []) as WallInput["expenses"],
      });
      setAssets((holdings as any) ?? null);
      setStoreItems((storeRows ?? []) as InventoryItem[]);
      setStoreRequests((storeReqs ?? []) as InventoryRequisition[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The live operation did not answer.");
    }
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), 30_000);
    const wake = () => {
      if (document.visibilityState !== "hidden") void load();
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [load]);

  const range = useMemo(
    () => periodRange(periodKind, clock ?? new Date(), customFrom, customTo),
    [periodKind, clock, customFrom, customTo],
  );

  const stats = useMemo(
    () => (input ? buildWallStats(input, range, clock ?? new Date()) : null),
    [input, range, clock],
  );

  const store = useMemo(
    () =>
      input
        ? buildStoreOverview(storeItems, input.movements, storeRequests, clock ?? new Date())
        : null,
    [input, storeItems, storeRequests, clock],
  );

  const open = useMemo(
    () => (drill && input ? buildDrill(drill, input, range, assets) : null),
    [drill, input, range, assets],
  );

  useEffect(() => {
    if (!drill) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrill(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drill]);

  return (
    <div className="flex w-full flex-col bg-[#F1F2F4]">
      {/* No page scroll: the board is measured and scaled into the window. */}
      <div
        ref={hostRef}
        className="relative w-full overflow-hidden bg-[#F1F2F4]"
        style={{ height: "calc(100dvh - 72px)" }}
      >
        <div
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width,
            height,
            transform: `scale(${scale})`,
            transformOrigin: "top left",
          }}
        >
          <TelemetryWall
            stats={stats}
            assets={assets}
            store={store}
            onOpenStore={() => navigate({ to: "/workspace/app/store/inventory" })}
            clock={clock}
            periodKind={periodKind}
            onSelectPeriod={setPeriodKind}
            customFrom={customFrom}
            customTo={customTo}
            onSelectCustom={(from, to) => {
              if (from) setCustomFrom(from);
              if (to) setCustomTo(to);
            }}
            loading={!input && !error}
            error={!input ? error : null}
            onDrill={setDrill}
          />
        </div>
      </div>

      {/* --------------------------------------------------- the drill drawer */}
      {open ? (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true">
          <button
            type="button"
            aria-label="Close"
            onClick={() => setDrill(null)}
            className="absolute inset-0 bg-[#1B2432]/30"
          />
          <div className="relative flex h-full w-full max-w-[520px] flex-col bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-[#E4E6EA] px-5 py-4">
              <div>
                <h3 className="text-[15px] font-semibold text-[#1B2432]">{open.title}</h3>
                {open.note ? (
                  <p className="mt-1 text-[11.5px] leading-4 text-[#5C6470]">{open.note}</p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setDrill(null)}
                className="grid size-8 shrink-0 place-items-center rounded border border-[#E4E6EA] text-[#5C6470] hover:bg-[#F5F6F8]"
              >
                <X size={15} />
              </button>
            </div>
            {/* Keyed on the card, so every drill opens on a clean filter. */}
            <DrillBody key={open.title} rows={open.rows} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
