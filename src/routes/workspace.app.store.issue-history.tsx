import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  History,
  Printer,
  Undo2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { downloadCsvBlob } from "@/lib/fleetopsx/table-export";
import {
  CardShell,
  CountBadge,
  Dropdown,
  ModalActions,
  ModalShell,
  PagerFooter,
  SearchField,
  StorePageShell,
  FAMILY_OPTIONS,
  familyFromOption,
  familyOfItem,
  csvOf,
  dateOf,
  dmY,
  type ItemFamily,
} from "@/components/fleetopsx/store-portal";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { matchesFields } from "@/lib/fleetopsx/search-match";
import { ExportMenu } from "@/components/fleetopsx/export-menu";
import {
  CustomRangePicker,
  PeriodFilter,
  inWindow,
  resolvePeriod,
  useCustomRange,
  windowLabel,
} from "@/lib/fleetopsx/report-kit";
import { authService, fleetService, inventoryService } from "@/lib/fleetopsx/services";
import { liveListTrucks } from "@/lib/fleetopsx/live-api";
import { assetLabel, truckRefLabel } from "@/lib/fleetopsx/engineering-helpers";
import { printCollectionNote } from "@/lib/fleetopsx/collection-note";
import type {
  InventoryItem,
  InventoryMovement,
  InventoryRequisition,
  TruckHead,
  TruckTail,
} from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/workspace/app/store/issue-history")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = [
      "Parts & Store",
      "Parts and Store",
      "Procurement",
      "Inventory",
      "Transport Manager",
      "Platform Admin",
    ];
    if (!authService.getRoles().some((r: string) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  component: IssueHistoryPage,
});

const PAGE_SIZE = 9;

/** One card = one dispense day for one truck (the ledger's own grouping). */
interface IssueCard {
  key: string;
  date: string;
  truck: string;
  /** "Head P068" / "Tail T012" — the asset the store handed the parts to. */
  truckLabel: string;
  requestedBy: string;
  family: ItemFamily;
  /** What the store issued on this ticket, at the price it left the shelf at. */
  amount: number;
  lines: InventoryMovement[];
  /** The signed ticket behind the movement — it holds the collector's signature. */
  requisition?: InventoryRequisition;
}

/** One part, summed over every truck in the period — the fleet-wide table. */
interface FleetPartTotal {
  sku: string;
  name: string;
  times: number;
  /** Net of returns. */
  units: number;
  returned: number;
  returnedValue: number;
  value: number;
  last: string;
  /** How many trucks drew it at all. */
  trucks: number;
  /** Which assets drew it — head cap numbers and tail numbers, never plates. */
  truckLabels: string[];
  /** Who walked away with it, across those handovers. */
  receivers: string[];
}

/** One part, as one truck has drawn it: how many times, how many units. */
interface TruckPartLine {
  sku: string;
  name: string;
  /** Separate handovers, not units — "issued on 3 different days". */
  times: number;
  units: number;
  /** Units that came back — already taken out of `units` and `value`. */
  returned: number;
  /** The money those returned units released. */
  returnedValue: number;
  value: number;
  last: string;
}

/** One truck's whole draw in the picked period. */
interface TruckTally {
  plate: string;
  /** "Head P038" / "Tail T012" — resolved from the register. */
  label: string;
  /** The people the tickets name as receiving this truck's parts. */
  receivedBy: string[];
  times: number;
  /** Net units: what left less what came back. */
  units: number;
  value: number;
  /** Units returned, and the credit they carried. */
  returned: number;
  returnedValue: number;
  parts: TruckPartLine[];
}

function IssueHistoryPage() {
  const [movements, setMovements] = useState<InventoryMovement[]>([]);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [requisitions, setRequisitions] = useState<InventoryRequisition[]>([]);
  const [heads, setHeads] = useState<TruckHead[]>([]);
  const [tails, setTails] = useState<TruckTail[]>([]);
  const [loading, setLoading] = useState(true);
  /** The same day's issue, told two ways: the tickets, or the trucks' tally. */
  const [view, setView] = useState<"tickets" | "trucks">("tickets");
  const [familyOption, setFamilyOption] = useState(FAMILY_OPTIONS[0] ?? "All Categories");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [reportFor, setReportFor] = useState<IssueCard | null>(null);
  /** The ticket whose unused part is being walked back onto the shelf. */
  const [returnFor, setReturnFor] = useState<IssueCard | null>(null);
  // The ledger's own time frame — presets, or a custom 1 – 15 Sept pair. Default
  // is All time: a store manager opening this page must see every dispense it
  // holds, then narrow down, never be silently handed "today, empty".
  const [period, setPeriod] = useState("All time");
  const rangeCustom = useCustomRange();
  const range = useMemo(
    () => resolvePeriod(period, rangeCustom.custom),
    [period, rangeCustom.custom],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [movementRows, itemRows, reqRows, truckRows, tailRows] = await Promise.all([
        inventoryService.movements(),
        inventoryService.list().catch(() => [] as InventoryItem[]),
        // The signed tickets: the only place the collector's signature survives.
        inventoryService.requisitions().catch(() => [] as InventoryRequisition[]),
        // The register, so every truck reads by its cap number as well as the plate.
        liveListTrucks().catch(() => [] as TruckHead[]),
        fleetService.listTails().catch(() => [] as TruckTail[]),
      ]);
      setMovements(movementRows);
      setItems(itemRows);
      setRequisitions(reqRows);
      setHeads(truckRows);
      setTails(tailRows);
    } catch {
      toast.error("Could not reach the movement ledger. Retry in a moment.");
      setMovements([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * THE TICKET'S OWN WORDS, KEYED BY PLATE (22 Nov 2026).
   *
   * A movement row knows the plate it was posted against and nothing else: the
   * head or tail it belongs to lives on the signed requisition behind it, and
   * so does the person the parts were for. The issue history used to print the
   * plate and the store officer who keyed the handoff — it named neither the
   * asset nor the receiver. This index resolves both.
   */
  const ticketByPlate = useMemo(() => {
    const map = new Map<string, { targetType: string; receivers: string[] }>();
    for (const r of requisitions) {
      const plate = String(r.truckReg ?? "")
        .trim()
        .toUpperCase();
      if (!plate) continue;
      const row = map.get(plate) ?? { targetType: "", receivers: [] };
      if (!row.targetType && r.targetType) row.targetType = r.targetType;
      const who = String(r.recipient || r.mechanic || "").trim();
      if (who && !row.receivers.includes(who)) row.receivers.push(who);
      map.set(plate, row);
    }
    return map;
  }, [requisitions]);

  const cards = useMemo<IssueCard[]>(() => {
    const itemBySku = new Map(items.map((i) => [i.sku, i]));
    const reqById = new Map(requisitions.map((r) => [r.id, r]));
    // The group key is the day and the truck: the physical handoff the store
    // signed for. The reference (a requisition group when present) keeps a
    // multi-line request on one card inside the same day+truck window.
    const buckets = new Map<string, InventoryMovement[]>();
    for (const m of movements) {
      if (m.kind !== "Issue") continue;
      const key = `${dateOf(m.actedAt)}|${(m.truckReg || "").trim().toUpperCase() || "STORE"}`;
      const list = buckets.get(key) ?? [];
      list.push(m);
      buckets.set(key, list);
    }
    const cards: IssueCard[] = [];
    buckets.forEach((lines, key) => {
      const [date, truck] = key.split("|");
      const first = lines[0];
      if (!date || !first) return;
      const familyOf = lines
        .map((l) => {
          const item = itemBySku.get(l.sku);
          return item
            ? familyOfItem(item)
            : familyOfItem({ sku: l.sku, name: l.itemName, category: "" });
        })
        .find(Boolean);
      // The asset, as the yard names it: the head's cap number or the tail's
      // number. A plate alone never told the TM which truck drew the part.
      const ticket = first?.reference ? reqById.get(first.reference) : undefined;
      const who =
        truck === "STORE"
          ? "Store floor"
          : assetLabel(truck, ticket?.targetType, heads, tails);
      cards.push({
        key: `${date} • ${truck === "STORE" ? "Store floor" : truck}`,
        date,
        truck: truck ?? "STORE",
        truckLabel: who,
        requestedBy: first.actedBy,
        family: familyOf ?? "parts",
        amount: lines.reduce((n, l) => n + Math.abs(Number(l.value ?? 0)), 0),
        lines: lines.sort((a, b) => a.itemName.localeCompare(b.itemName)),
        requisition: reqById.get(first.reference) || undefined,
      });
    });
    return cards.sort((a, b) => b.date.localeCompare(a.date));
  }, [movements, items, requisitions, heads, tails]);

  const optionFamily = familyFromOption(familyOption);

  /**
   * BY TRUCK — the Transport Manager's own question.
   *
   * He does not ask "what did the store issue"; he asks "what has this truck
   * been given, and how many times". One row per truck, one line per part: the
   * number of separate handovers, the units, what it cost him, and what came
   * back unused — over the day, the month or the custom range he picks.
   */
  const truckTallies = useMemo<TruckTally[]>(() => {
    const itemBySku = new Map(items.map((i) => [i.sku, i]));
    const familyOf = (sku: string, name: string) => {
      const item = itemBySku.get(sku);
      return item ? familyOfItem(item) : familyOfItem({ sku, name, category: "" });
    };
    const byTruck = new Map<
      string,
      Omit<TruckTally, "parts"> & { parts: Map<string, TruckPartLine> }
    >();
    for (const m of movements) {
      if (m.kind !== "Issue" && m.kind !== "Return") continue;
      if (!inWindow(m.actedAt, range)) continue;
      if (optionFamily && familyOf(m.sku, m.itemName) !== optionFamily) continue;
      const plate = (m.truckReg || "").trim().toUpperCase() || "STORE";
      const row =
        byTruck.get(plate) ?? {
          plate,
          label:
            plate === "STORE"
              ? "Store floor"
              : assetLabel(plate, ticketByPlate.get(plate)?.targetType, heads, tails),
          receivedBy: ticketByPlate.get(plate)?.receivers ?? [],
          times: 0,
          units: 0,
          value: 0,
          returned: 0,
          returnedValue: 0,
          parts: new Map<string, TruckPartLine>(),
        };
      const line =
        row.parts.get(m.sku) ?? {
          sku: m.sku,
          name: m.itemName,
          times: 0,
          units: 0,
          returned: 0,
          returnedValue: 0,
          value: 0,
          last: m.actedAt,
        };
      const qty = Math.abs(Number(m.quantity) || 0);
      const cash = Math.abs(Number(m.value ?? 0));
      if (m.kind === "Issue") {
        row.times += 1;
        row.units += qty;
        row.value += cash;
        line.times += 1;
        line.units += qty;
        line.value += cash;
        if (m.actedAt > line.last) line.last = m.actedAt;
      } else {
        // Net, never gross: the unit leaves the draw and the credit leaves the
        // money, so the TM's figures are what the trucks actually cost him.
        row.units -= qty;
        row.value -= cash;
        row.returned += qty;
        row.returnedValue += cash;
        line.units -= qty;
        line.value -= cash;
        line.returned += qty;
        line.returnedValue += cash;
      }
      row.parts.set(m.sku, line);
      byTruck.set(plate, row);
    }
    let list: TruckTally[] = [...byTruck.values()].map((row) => ({
      ...row,
      parts: [...row.parts.values()].sort(
        (a, b) => b.units - a.units || a.name.localeCompare(b.name),
      ),
    }));
    // THE NUMBER ON THE TRUCK, NOT A FRAGMENT OF A PART CODE (24 Nov 2026).
    // "P092" used to be found inside SP0924, so searching a head surfaced every
    // truck parts whose line codes merely contained those characters.
    list = list.filter((t) =>
      matchesFields(
        [
          t.plate,
          t.label,
          ...t.receivedBy,
          ...t.parts.flatMap((p) => [p.sku, p.name]),
        ],
        query,
      ),
    );
    return list.sort((a, b) => b.value - a.value || b.units - a.units);
  }, [movements, items, heads, tails, ticketByPlate, range, optionFamily, query]);

  /** The same fleet-wide table the Trucks view shows — the CSV carries it too. */
  const fleetPartTotals = useMemo(() => partTotalsOf(truckTallies), [truckTallies]);

  const familyCards = useMemo(
    () => (optionFamily ? cards.filter((c) => c.family === optionFamily) : cards),
    [cards, optionFamily],
  );

  /** The category, then the period — the dispense day itself, in local time. */
  const windowed = useMemo(
    () => familyCards.filter((c) => inWindow(c.lines[0]?.actedAt ?? c.date, range)),
    [familyCards, range],
  );

  const filtered = useMemo(() => {
    /*
     * A TYPED TRUCK NUMBER MEANS THAT TRUCK (owner word, 24 Nov 2026).
     *
     * Searching P092 returned the ticket for Tail B021 as well, because one of
     * that ticket's parts is SKU SP0924 and "p092" sits inside "sp0924". The
     * box now compares field by field and a code must be a field or the start
     * of one: P092 finds the P092 ticket only, SP0924 still finds its line.
     */
    return windowed.filter((c) =>
      matchesFields(
        [
          c.key,
          c.truck,
          c.truckLabel,
          c.requestedBy,
          c.requisition?.recipient,
          c.requisition?.mechanic,
          ...c.lines.flatMap((l) => [l.sku, l.itemName]),
        ],
        query,
      ),
    );
  }, [windowed, query]);

  const periodLabel = windowLabel(period, range);
  /** The money behind those units: what the picked tickets cost, at issue price. */
  const amountOut = useMemo(
    () => filtered.reduce((sum, c) => sum + c.amount, 0),
    [filtered],
  );
  /** Units actually signed out inside the current category + period. */
  const unitsOut = useMemo(
    () => filtered.reduce(
      (sum, c) => sum + c.lines.reduce((n, l) => n + Math.abs(Number(l.quantity) || 0), 0),
      0,
    ),
    [filtered],
  );

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  const exportCsv = () => {
    const totUnits = fleetPartTotals.reduce((n, p) => n + p.units, 0);
    const totTimes = fleetPartTotals.reduce((n, p) => n + p.times, 0);
    const totReturned = fleetPartTotals.reduce((n, p) => n + p.returned, 0);
    const totCredit = fleetPartTotals.reduce((n, p) => n + p.returnedValue, 0);
    const totValue = fleetPartTotals.reduce((n, p) => n + p.value, 0);
    const rows: string[][] = [
      ["Petroline Transport Ltd — Parts Issue History"],
      [`Category: ${familyOption}`, `Period: ${periodLabel}`],
      [
        `Records: ${filtered.length}`,
        `Units issued: ${unitsOut}`,
        `Amount issued: ${Math.round(amountOut)}`,
      ],
      [],
      [
        "Issue Date",
        "Truck (head / tail)",
        "Received By",
        "Issued By",
        "Family",
        "Part Number",
        "Part Name",
        "Quantity",
        "Unit Price",
        "Amount",
        "Ticket Amount",
        "Reference",
      ],
      ...filtered.flatMap((c) =>
        c.lines.map((l) => [
          dmY(c.date),
          c.truckLabel,
          c.requisition?.recipient || c.requisition?.mechanic || "",
          c.requestedBy,
          c.family,
          l.sku,
          l.itemName,
          String(Math.abs(Number(l.quantity) || 0)),
          String(Math.round(Number(l.unitCost ?? 0))),
          String(Math.round(Math.abs(Number(l.value ?? 0)))),
          String(Math.round(c.amount)),
          l.reference,
        ]),
      ),
      [],
      ["Fleet totals by part"],
      [
        `Trucks: ${truckTallies.length}`,
        `Units net: ${totUnits}`,
        `Returned: ${totReturned}`,
        `Credit: ${totCredit}`,
        `Value: ${totValue}`,
      ],
      [
        "Part Number",
        "Part Name",
        "Times Issued",
        "Units Net",
        "Trucks",
        "Trucks (head / tail)",
        "Received By",
        "Returned",
        "Credit",
        "Value",
        "Last Issued",
      ],
      ...fleetPartTotals.map((p) => [
        p.sku,
        p.name,
        String(p.times),
        String(p.units),
        String(p.trucks),
        p.truckLabels.join(", "),
        p.receivers.join(", "),
        String(p.returned),
        String(p.returnedValue),
        String(p.value),
        dmY(p.last),
      ]),
      [],
      [
        "TOTAL",
        "",
        String(totTimes),
        String(totUnits),
        String(truckTallies.length),
        "",
        "",
        String(totReturned),
        String(totCredit),
        String(totValue),
        "",
      ],
    ];
    const slug = (v: string) =>
      v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "all";
    downloadCsvBlob(
      csvOf(rows),
      `parts-issue-history-${slug(familyOption)}-${slug(periodLabel)}`,
    );
  };

  return (
    <>
      <StorePageShell
        title="Requests Issue History"
      >
        <CardShell className="px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h2 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
                Issue Record
              </h2>
              <CountBadge value={view === "trucks" ? truckTallies.length : filtered.length} />
              {/* The same day's ledger, asked two ways: the tickets the store
                  signed, or what each truck has been given. */}
              <div className="flex overflow-hidden rounded-[6px] border border-[#E2E5E9]">
                {([
                  ["tickets", "Tickets"],
                  ["trucks", "By truck"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setView(key);
                      setPage(0);
                    }}
                    className={cn(
                      "px-2.5 py-1 text-[12px] font-medium",
                      view === key
                        ? "bg-[#1B2432] text-white"
                        : "bg-white text-[#5C6470] hover:bg-[#F7F8FA]",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-1 flex-wrap items-center justify-end gap-3">
              <Dropdown
                value={familyOption}
                options={FAMILY_OPTIONS}
                onChange={(v) => {
                  setFamilyOption(v);
                  setPage(0);
                }}
                className="w-[168px]"
                align="right"
              />
              <PeriodFilter
                value={period}
                onChange={(v) => {
                  setPeriod(v);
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
              <SearchField value={query} onChange={setQuery} />
            </div>
          </div>

          {/* What the download will contain — said plainly, above the cards. */}
          <p className="mt-2 text-[12.5px] text-[#5C6470]">
            {familyOption} · {periodLabel} · {filtered.length}{" "}
            {filtered.length === 1 ? "record" : "records"} · {unitsOut}{" "}
            {unitsOut === 1 ? "unit" : "units"} issued ·{" "}
            <span className="font-medium text-[#1B2432]">{cash(amountOut)}</span> worth
          </p>

          {view === "trucks" ? (
            truckTallies.length === 0 ? (
              <div className="py-10">
                <FigmaEmptyState
                  title="Nothing issued to any truck in this period"
                  body="Every handover the store signs lands here, grouped by the truck that drew it — widen the period, or clear the search, to see the rest."
                />
              </div>
            ) : (
              <TruckTallyList
                tallies={truckTallies}
                partTotals={fleetPartTotals}
                onExport={exportCsv}
              />
            )
          ) : loading ? (
            <FigmaLoadingState label="Loading the dispense ledger…" />
          ) : filtered.length === 0 ? (
            <div className="py-10">
              <FigmaEmptyState
                title={
                  cards.length === 0
                    ? "Nothing issued yet on this family"
                    : "Nothing issued in this period"
                }
                body={
                  cards.length === 0
                    ? "Units appear here the moment Complete Handoff signs them out on the request queue — the record is written by the handoff itself."
                    : "This category holds issued parts, but none in the period you picked. Widen the period, or switch back to All time, to see the rest of the ledger."
                }
              />
            </div>
          ) : (
            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
              {pageRows.map((card) => (
                <IssueCardView
                  key={card.key}
                  card={card}
                  onPrint={() => setReportFor(card)}
                  onReturn={() => setReturnFor(card)}
                />
              ))}
            </div>
          )}

          {view === "tickets" && !loading && filtered.length > 0 && (
            <div className="mt-4 -mx-5">
              <PagerFooter
                shownFrom={safePage * PAGE_SIZE + 1}
                shownTo={Math.min(filtered.length, (safePage + 1) * PAGE_SIZE)}
                total={filtered.length}
                page={safePage}
                pageCount={pageCount}
                onPage={setPage}
                onExport={exportCsv}
              />
            </div>
          )}
        </CardShell>
      </StorePageShell>

      {reportFor && (
        <IssueReportModal
          card={reportFor}
          heads={heads}
          tails={tails}
          onClose={() => setReportFor(null)}
        />
      )}
      {returnFor && (
        <ReturnModal
          card={returnFor}
          onClose={() => setReturnFor(null)}
          onDone={() => void load()}
        />
      )}
    </>
  );
}

/* ------------------------------------------------------------- by truck view */

const cash = (n: number) => "₦" + Math.round(n).toLocaleString("en-NG");

/**
 * "What has this truck been given, and how many times?" — truck by truck.
 *
 * Collapsed it is one line per truck with its units and money; opened it names
 * every part, the separate handovers behind it, the units drawn and what came
 * back unused. That is the answer to "how many brake pads has this truck had".
 */
/**
 * THE WHOLE FLEET, PART BY PART. "How many brake pads did we issue in this
 * period, across every truck?" — one line per part, summed over the trucks.
 * Shared by the table on screen and by the CSV, so the sheet the TM takes away
 * agrees with the figure he read before he printed it.
 */
function partTotalsOf(tallies: TruckTally[]): FleetPartTotal[] {
  const byPart = new Map<string, FleetPartTotal>();
  for (const t of tallies) {
    for (const p of t.parts) {
      const row = byPart.get(p.sku) ?? {
        sku: p.sku,
        name: p.name,
        times: 0,
        units: 0,
        returned: 0,
        returnedValue: 0,
        value: 0,
        last: p.last,
        trucks: 0,
        truckLabels: [],
        receivers: [],
      };
      if (!row.truckLabels.includes(t.label)) row.truckLabels.push(t.label);
      for (const who of t.receivedBy) {
        if (who && !row.receivers.includes(who)) row.receivers.push(who);
      }
      row.times += p.times;
      row.units += p.units;
      row.returned += p.returned;
      row.returnedValue += p.returnedValue ?? 0;
      row.value += p.value;
      row.trucks += 1;
      if (p.last > row.last) row.last = p.last;
      byPart.set(p.sku, row);
    }
  }
  return [...byPart.values()].sort((a, b) => b.units - a.units || a.name.localeCompare(b.name));
}

type PartSortKey = "sku" | "times" | "units" | "trucks" | "returned" | "value" | "last";

function TruckTallyList({
  tallies,
  partTotals,
  onExport,
}: {
  tallies: TruckTally[];
  partTotals: FleetPartTotal[];
  /** The page's own CSV builder — the sheet that already carries both views. */
  onExport: () => void;
}) {
  const [open, setOpen] = useState<string | null>(tallies[0]?.plate ?? null);
  const [showTotals, setShowTotals] = useState(true);
  /**
   * THE FLEET SHEET SORTS (owner word, 19 Nov 2026).
   *
   * "Fleet history" is read question-first — the biggest draw, the part most
   * trucks needed, what came back — so every column is a control. The default
   * stays units net, biggest first: the order this table always opened on.
   */
  const [sort, setSort] = useState<{ key: PartSortKey; dir: "asc" | "desc" }>({
    key: "units",
    dir: "desc",
  });
  const sortedTotals = useMemo(() => {
    const of = (p: FleetPartTotal): number | string => {
      switch (sort.key) {
        case "sku":
          return `${p.sku} ${p.name}`.toLowerCase();
        case "times":
          return p.times;
        case "trucks":
          return p.trucks;
        case "returned":
          return p.returned;
        case "value":
          return p.value;
        case "last":
          return p.last;
        case "units":
        default:
          return p.units;
      }
    };
    return [...partTotals].sort((a, b) => {
      const av = of(a);
      const bv = of(b);
      const cmp =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv));
      return sort.dir === "asc" ? cmp : -cmp;
    });
  }, [partTotals, sort]);
  const sortBy = (key: PartSortKey) =>
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "sku" || key === "last" ? "asc" : "desc" },
    );
  /** One column head, one control — the arrow says which way it reads now. */
  const SortHead = ({
    k,
    label,
    className,
  }: {
    k: PartSortKey;
    label: string;
    className: string;
  }) => (
    <th className={cn("py-2 font-semibold", className)}>
      <button
        type="button"
        onClick={() => sortBy(k)}
        title={`Sort by ${label.toLowerCase()}`}
        className="inline-flex items-center gap-1 text-[11px] uppercase tracking-[0.5px] text-[#8E95A1] hover:text-[#1B2432]"
      >
        {label}
        {sort.key === k ? (
          sort.dir === "asc" ? (
            <ArrowUp className="size-3" />
          ) : (
            <ArrowDown className="size-3" />
          )
        ) : (
          <ChevronsUpDown className="size-3 opacity-40" />
        )}
      </button>
    </th>
  );
  const grandUnits = tallies.reduce((n, t) => n + t.units, 0);
  const grandValue = tallies.reduce((n, t) => n + t.value, 0);
  const grandReturned = tallies.reduce((n, t) => n + t.returned, 0);
  const grandCredit = tallies.reduce((n, t) => n + t.returnedValue, 0);

  return (
    <div className="mt-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-[12.5px] text-[#5C6470]">
        {tallies.length} {tallies.length === 1 ? "truck" : "trucks"} drew parts ·{" "}
        <span className="font-medium text-[#1B2432]">
          {grandUnits.toLocaleString()} {grandUnits === 1 ? "unit" : "units"} net
        </span>{" "}
        ·{" "}
        <span className="font-medium text-[#1B2432]">{cash(grandValue)}</span> at the price the store
        issued them
        {grandReturned > 0 ? (
          <>
            {" "}
            · <span className="text-[#0F8A4A]">
              {grandReturned.toLocaleString()} {grandReturned === 1 ? "unit" : "units"} came back —{" "}
              {cash(grandCredit)} credited
            </span>
          </>
        ) : null}
      </p>
        {/* THE SHEET LEAVES THE SCREEN — CSV, Excel, HTML, image and the
            print-ready PDF, all from the fleet totals the desk just read. */}
        <ExportMenu
          csvAction={onExport}
          rows={partTotals.length}
          title="Fleet parts issue history"
          fileNameBase="parts-issue-history-fleet"
          label="Download / print"
        />
      </div>

      {partTotals.length > 0 ? (
        <div
          data-export-card
          className="overflow-hidden rounded-[10px] border border-[#E2E5E9] bg-white"
        >
          <button
            type="button"
            onClick={() => setShowTotals((v) => !v)}
            className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[#F9FAFB]"
          >
            <span>
              <span className="block text-[14px] font-semibold text-[#1B2432]">
                Every part, whole fleet
              </span>
              <span className="block text-[12px] text-[#5C6470]">
                {partTotals.length} {partTotals.length === 1 ? "part" : "parts"} drawn across all trucks in this period
              </span>
            </span>
            <span className="text-[12px] text-[#8E95A1]">
              {showTotals ? "Hide totals" : "See totals"}
            </span>
          </button>
          {showTotals ? (
            <div className="overflow-x-auto border-t border-[#E2E5E9]">
              <table className="w-full min-w-[900px] text-left">
                <thead>
                  <tr className="bg-[#F7F8FA] text-[11px] uppercase tracking-[0.5px] text-[#8E95A1]">
                    <SortHead k="sku" label="Part" className="px-4" />
                    <SortHead k="times" label="Times issued" className="px-3" />
                    <SortHead k="units" label="Units net" className="px-3" />
                    <SortHead k="trucks" label="Trucks" className="px-3" />
                    <th className="px-3 py-2 font-semibold">Received by</th>
                    <SortHead k="returned" label="Returned" className="px-3" />
                    <SortHead k="value" label="Value" className="px-3 text-right" />
                    <SortHead k="last" label="Last issued" className="px-4" />
                  </tr>
                </thead>
                <tbody>
                  {sortedTotals.map((p) => (
                    <tr key={p.sku} className="border-t border-[#EFF1F4] text-[12.5px] text-[#1B2432]">
                      <td className="px-4 py-2">
                        <span className="block font-semibold">{p.sku}</span>
                        <span className="block text-[11.5px] text-[#5C6470]">{p.name}</span>
                        {p.truckLabels.length ? (
                          <span
                            className="block truncate text-[10.5px] text-[#8E95A1]"
                            title={p.truckLabels.join(", ")}
                          >
                            {p.truckLabels.slice(0, 3).join(", ")}
                            {p.truckLabels.length > 3 ? ` +${p.truckLabels.length - 3}` : ""}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{p.times}</td>
                      <td className="px-3 py-2 font-semibold tabular-nums">{p.units.toLocaleString()}</td>
                      <td className="px-3 py-2 tabular-nums">{p.trucks}</td>
                      <td className="px-3 py-2 text-[11.5px] text-[#5C6470]">
                        {p.receivers.length ? (
                          <span
                            className="block max-w-[170px] truncate"
                            title={p.receivers.join(", ")}
                          >
                            {p.receivers.slice(0, 2).join(", ")}
                            {p.receivers.length > 2 ? ` +${p.receivers.length - 2}` : ""}
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {p.returned ? (
                          <span className="text-[#0F8A4A]">
                            {p.returned} ({cash(p.returnedValue ?? 0)})
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{cash(p.value)}</td>
                      <td className="px-4 py-2 text-[11.5px] text-[#5C6470]">{dmY(p.last)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
      {tallies.map((t) => {
        const isOpen = open === t.plate;
        return (
          <div key={t.plate} className="overflow-hidden rounded-[10px] border border-[#E2E5E9] bg-white">
            <button
              type="button"
              onClick={() => setOpen(isOpen ? null : t.plate)}
              className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[#F9FAFB]"
            >
              <span className="min-w-0">
                <span className="block text-[14px] font-semibold text-[#1B2432]">
                  {t.label}
                  {t.plate && !t.label.includes(t.plate) ? (
                    <span className="ml-1.5 text-[11.5px] font-normal text-[#8E95A1]">
                      ({t.plate})
                    </span>
                  ) : null}
                </span>
                <span className="block text-[11.5px] text-[#5C6470]">
                  Received by:{" "}
                  <span className="font-medium text-[#1B2432]">
                    {t.receivedBy.length ? t.receivedBy.join(", ") : "not named on the ticket"}
                  </span>
                </span>
                <span className="block text-[12px] text-[#5C6470]">
                  {t.times} {t.times === 1 ? "handover" : "handovers"} ·{" "}
                  {t.units.toLocaleString()} {t.units === 1 ? "unit" : "units"} net
                  {t.returned > 0 ? (
                    <>
                      {" · "}
                      <span className="text-[#0F8A4A]">
                        {t.returned} returned ({cash(t.returnedValue)} credited)
                      </span>
                    </>
                  ) : null}
                </span>
              </span>
              <span className="flex items-center gap-4">
                <span className="text-[13.5px] font-semibold tabular-nums text-[#1B2432]">
                  {cash(t.value)}
                </span>
                <span className="text-[12px] text-[#8E95A1]">{isOpen ? "Hide parts" : "See parts"}</span>
              </span>
            </button>
            {isOpen ? (
              <div className="overflow-x-auto border-t border-[#E2E5E9]">
                <table className="w-full min-w-[620px] text-left">
                  <thead>
                    <tr className="bg-[#F7F8FA] text-[11px] uppercase tracking-[0.5px] text-[#8E95A1]">
                      <th className="px-4 py-2 font-semibold">Part</th>
                      <th className="px-3 py-2 font-semibold">Times issued</th>
                      <th className="px-3 py-2 font-semibold">Units net</th>
                      <th className="px-3 py-2 font-semibold">Returned</th>
                      <th className="px-3 py-2 text-right font-semibold">Value</th>
                      <th className="px-4 py-2 font-semibold">Last issued</th>
                    </tr>
                  </thead>
                  <tbody>
                    {t.parts.map((p) => (
                      <tr key={p.sku} className="border-t border-[#EFF1F4] text-[12.5px] text-[#1B2432]">
                        <td className="px-4 py-2">
                          <span className="block font-semibold">{p.sku}</span>
                          <span className="block text-[11.5px] text-[#5C6470]">{p.name}</span>
                        </td>
                        <td className="px-3 py-2 tabular-nums">{p.times}</td>
                        <td className="px-3 py-2 tabular-nums">{p.units.toLocaleString()}</td>
                        <td className="px-3 py-2 tabular-nums">
                          {p.returned ? (
                            <span className="text-[#0F8A4A]">
                              {p.returned} ({cash(p.returnedValue ?? 0)})
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">{cash(p.value)}</td>
                        <td className="px-4 py-2 text-[11.5px] text-[#5C6470]">{dmY(p.last)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/* --------------------------------------------------------------- issue card */

function IssueCardView({
  card,
  onPrint,
  onReturn,
}: {
  card: IssueCard;
  onPrint: () => void;
  onReturn: () => void;
}) {
  const req = card.requisition;
  const released = Number(req?.releasedQty ?? req?.quantity ?? 0);
  const returned = Number(req?.returnedQty ?? 0);
  // Only a part that physically left the store can come back, and only up to
  // what is still out with the workshop.
  const remaining =
    req && (req.status === "Released" || req.status === "Received")
      ? Math.max(0, released - returned)
      : 0;
  return (
    <div className="flex flex-col rounded-[12px] border border-[#E2E5E9] bg-white p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12.5px] font-semibold tracking-[0.4px] text-[#1B2432]">
          {dmY(card.date)} • {card.truckLabel}
        </p>
        <div className="flex items-center gap-1.5">
          {remaining > 0 ? (
            <button
              type="button"
              onClick={onReturn}
              className="flex items-center gap-1.5 rounded-[6px] border border-[#E2E5E9] px-2 py-1 text-[11.5px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
            >
              <Undo2 className="size-3.5" />
              Return
            </button>
          ) : null}
          <button
            type="button"
            onClick={onPrint}
            className="flex items-center gap-1.5 rounded-[6px] border border-[#E2E5E9] px-2 py-1 text-[11.5px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
          >
            <Printer className="size-3.5" />
            Print
          </button>
        </div>
      </div>
      {/* The card is the evidence of a handover: the ticket names the person the
          parts were for, and no one else. It used to fall back to `actedBy` —
          the store officer who keyed the handoff — so the record credited a
          receiver who never touched the parts. */}
      <p className="mt-1 text-[12px] text-[#5C6470]">
        Received by:{" "}
        <span className="font-medium text-[#1B2432]">
          {card.requisition?.recipient || "Not named on the ticket"}
        </span>
      </p>
      {returned > 0 ? (
        <p className="text-[12px] text-[#0F8A4A]">
          Returned: {returned} of {released} — {cash(Number(req?.returnedValue ?? 0))} credited off the
          truck, taken back by {req?.returnedBy || "the store"}
        </p>
      ) : null}

      <div className="mt-2 flex-1 overflow-hidden rounded-[8px] border border-[#EFF1F4]">
        <div className="flex items-center justify-between gap-2 bg-[#F7F8FA] px-3 py-1.5 text-[11.5px] font-medium text-[#5C6470]">
          <span className="flex-1">Item Dispensed</span>
          <span className="w-[46px] text-center">Qty</span>
          <span className="w-[74px] text-right">Amount</span>
        </div>
        {card.lines.map((l) => (
          <div
            key={l.id}
            className="flex items-center justify-between gap-2 border-t border-[#EFF1F4] px-3 py-1.5"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12px] font-semibold text-[#1B2432]">{l.sku}</p>
              <p className="line-clamp-2 text-[11px] text-[#5C6470]">{l.itemName}</p>
            </div>
            <span className="grid h-[24px] w-[46px] shrink-0 place-items-center rounded-[6px] border border-[#E2E5E9] px-1.5 text-[11.5px] font-semibold text-[#1B2432]">
              {Math.abs(Number(l.quantity) || 0)}
            </span>
            {/* PRICE AT ISSUE, LINE BY LINE — the TM reads what each part cost
                him here, not only the fleet-wide total on the By truck view. */}
            <span
              className="w-[74px] shrink-0 text-right text-[11.5px] tabular-nums text-[#1B2432]"
              title={
                Number(l.unitCost ?? 0) > 0
                  ? `${cash(Number(l.unitCost ?? 0))} each at issue`
                  : "No price was on the shelf when this left"
              }
            >
              {Math.abs(Number(l.value ?? 0)) > 0 ? cash(Math.abs(Number(l.value ?? 0))) : "—"}
            </span>
          </div>
        ))}
      </div>
      {/* THE TICKET'S WORTH — money on the record, never on the delivery note. */}
      <div className="mt-2 flex items-center justify-between border-t border-[#EFF1F4] pt-2 text-[12px]">
        <span className="text-[#5C6470]">
          {card.lines.length} {card.lines.length === 1 ? "line" : "lines"} · total issued
        </span>
        <span className="font-semibold tabular-nums text-[#1B2432]">{cash(card.amount)}</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------- the printable report § */

function IssueReportModal({
  card,
  heads,
  tails,
  onClose,
}: {
  card: IssueCard;
  heads: TruckHead[];
  tails: TruckTail[];
  onClose: () => void;
}) {
  const officer = authService.getCurrentUser();
  const signed = card.requisition?.signature || null;
  // WHO WALKED AWAY WITH THEM — the name the counter typed at handover (stored
  // on the ticket as its recipient), and nothing else. It used to fall through
  // to `mechanic`/`requestedBy`, which is the store officer who keyed the
  // handoff, so a reprint credited the issuer as his own collector.
  const collectedBy = card.requisition?.recipient || "";

  const printNow = () => {
    const ok = printCollectionNote({
      // The ticket names the asset, never the plate: the yard reads "Head P052",
      // not "GGE106YK".
      reference: card.requisition?.workOrder || `${dmY(card.date)} · ${card.truckLabel}`,
      issuedAt: card.requisition?.handoffAt || card.lines[0]?.actedAt || card.date,
      issuedBy: card.lines[0]?.actedBy || officer?.name || "Store officer",
      collectedBy,
      truck:
        card.truck === "STORE"
          ? null
          : assetLabel(card.truck, card.requisition?.targetType, heads, tails),
      signature: signed,
      lines: card.lines.map((l) => ({
        sku: l.sku,
        name: l.itemName,
        quantity: Math.abs(Number(l.quantity) || 0),
        unitPrice: l.unitCost ?? 0,
      })),
    });
    if (!ok) toast.error("Allow pop-ups for this site to print the delivery note.");
  };

  return (
    <ModalShell title="Delivery note" onClose={onClose} width="max-w-[540px]">
      <div className="rounded-[8px] bg-[#F7F8FA] px-4 py-3">
        <p className="text-[13px] font-semibold text-[#1B2432]">
          {dmY(card.date)} • {card.truckLabel}
        </p>
        <p className="mt-0.5 text-[12px] text-[#5C6470]">
          Collected by:{" "}
          {collectedBy ? `${collectedBy} (on record)` : "blank on the note — written by hand"}
        </p>
        <p className="text-[12px] text-[#5C6470]">
          Issued by: {card.lines[0]?.actedBy || "—"}
        </p>
      </div>

      <div className="mt-3 overflow-hidden rounded-[8px] border border-[#EFF1F4]">
        <div className="flex items-center justify-between bg-[#F7F8FA] px-3 py-2 text-[12px] font-medium text-[#5C6470]">
          <span>Parts Requested</span>
          <span>Quantity</span>
        </div>
        {card.lines.map((l) => (
          <div
            key={l.id}
            className="flex items-center justify-between gap-2 border-t border-[#EFF1F4] px-3 py-2"
          >
            <div className="min-w-0">
              <p className={cn("text-[12.5px] font-semibold text-[#1B2432]")}>{l.sku}</p>
              <p className="line-clamp-2 text-[11px] text-[#5C6470]">{l.itemName}</p>
            </div>
            <span className="grid h-[26px] min-w-[30px] place-items-center rounded-[6px] border border-[#E2E5E9] px-2 text-[12px] font-semibold text-[#1B2432]">
              {Math.abs(Number(l.quantity) || 0)}
            </span>
          </div>
        ))}
      </div>

      {signed ? (
        <div className="mt-3 rounded-[8px] border border-[#EFF1F4] bg-white px-3 py-2">
          <p className="text-[11px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            Signature on the ticket
          </p>
          <img
            src={signed}
            alt={`${collectedBy || "Collector"} signature`}
            className="mt-1 h-[64px] w-full object-contain"
          />
        </div>
      ) : (
        <p className="mt-3 text-[12px] text-[#5C6470]">
          This dispense has no captured signature on the ticket — the note prints a
          blank line for the collector to sign by hand.
        </p>
      )}

      <div className="mt-4">
        <ModalActions
          onCancel={onClose}
          submitLabel="Print evidence"
          onAction={printNow}
          busy={false}
        />
      </div>
    </ModalShell>
  );
}

/* ------------------------------------------------------ the return to shelf */

/**
 * THE UNUSED PART COMES BACK. Asked for 2, fitted 1 — the other one is walked
 * back to the store. The shelf takes it in at the cost it left at and the truck
 * is credited the same value, so the store's count and the truck's money both
 * tell the truth again.
 */
function ReturnModal({
  card,
  onClose,
  onDone,
}: {
  card: IssueCard;
  onClose: () => void;
  onDone: () => void;
}) {
  const req = card.requisition;
  const released = Number(req?.releasedQty ?? req?.quantity ?? 0);
  const returned = Number(req?.returnedQty ?? 0);
  const remaining = Math.max(0, released - returned);
  const [qty, setQty] = useState(String(remaining || 1));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!req) return;
    const n = Math.trunc(Number(qty));
    if (!Number.isFinite(n) || n <= 0) {
      toast.error("How many units came back? Give a whole number above zero.");
      return;
    }
    if (n > remaining) {
      toast.error(`Only ${remaining} unit${remaining === 1 ? "" : "s"} of this ticket are still out.`);
      return;
    }
    setBusy(true);
    try {
      const res = await inventoryService.returnPart(req.id, {
        qty: n,
        reason: reason.trim() || undefined,
      });
      toast.success(
        `${n} × ${req.part} back on the shelf — ${Math.round(
          Number(res.returnedValue) || 0,
        ).toLocaleString()} credited off ${req.truckReg}.`,
      );
      onDone();
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not take the part back.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title="Return to store" onClose={onClose} width="max-w-[520px]">
      <div className="rounded-[8px] bg-[#F7F8FA] px-4 py-3">
        <p className="text-[13px] font-semibold text-[#1B2432]">
          {req?.part || "Part"} — {req?.truckReg || card.truck}
        </p>
        <p className="mt-0.5 text-[12px] text-[#5C6470]">
          {released} released{returned > 0 ? ` · ${returned} already back` : ""} · {remaining} still out
        </p>
      </div>

      <label className="mt-3 flex flex-col gap-1.5">
        <span className="text-[14px] font-medium text-[#141A1F]">How many came back?</span>
        <input
          value={qty}
          onChange={(e) => setQty(e.target.value.replace(/[^0-9]/g, ""))}
          inputMode="numeric"
          className="h-10 w-full rounded-lg border border-[#D3D7DE] px-3 text-[14px] text-[#141A1F] outline-none focus:border-[#1B2432]"
        />
        <span className="text-[12px] text-[#5C6470]">
          The shelf takes them back at the price they left at — not today's price.
        </span>
      </label>

      <label className="mt-3 flex flex-col gap-1.5">
        <span className="text-[14px] font-medium text-[#141A1F]">Why is it coming back?</span>
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. not needed for this repair"
          className="h-10 w-full rounded-lg border border-[#D3D7DE] px-3 text-[14px] text-[#141A1F] outline-none focus:border-[#1B2432]"
        />
      </label>

      <div className="mt-4">
        <ModalActions
          onCancel={onClose}
          submitLabel="Take it back"
          onAction={() => void submit()}
          busy={busy}
        />
      </div>
    </ModalShell>
  );
}
