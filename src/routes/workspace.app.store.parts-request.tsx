import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  BatteryCharging,
  CircleDot,
  Coins,
  Droplets,
  Package,
  Pencil,
  Plus,
  Printer,
  Trash2,
  Wrench,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { downloadCsvBlob } from "@/lib/fleetopsx/table-export";
import { SignaturePad } from "@/components/fleetopsx/signature-pad";
import {
  CardShell,
  CountBadge,
  ModalActions,
  ModalShell,
  PagerFooter,
  SearchField,
  Dropdown,
  FAMILY_LABEL,
  FAMILY_OPTIONS,
  StatusPill,
  StorePageShell,
  familyFromOption,
  familyOfItem,
  csvOf,
  dateOf,
  type ItemFamily,
} from "@/components/fleetopsx/store-portal";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { authService, fleetService, formatNairaFull, inventoryService } from "@/lib/fleetopsx/services";
import { assetLabel, truckRefLabel } from "@/lib/fleetopsx/engineering-helpers";
import { ReturnedNote } from "@/components/fleetopsx/returned-note";
import { printCollectionNote } from "@/lib/fleetopsx/collection-note";
import type { InventoryItem, InventoryRequisition, TruckHead, TruckTail } from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/workspace/app/store/parts-request")({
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
  component: PartsRequestPage,
});

const PAGE_SIZE = 6;

/** A raw API id must never reach the customer's eye: a legacy row without an
    engineering group prints its UUID here, which is not a ticket number. */
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ticketIdOf(key: string): string {
  const k = (key || "").trim();
  if (!k) return "—";
  if (!UUID_RX.test(k)) return k;
  return `PRT-${k
    .replace(/[^0-9a-zA-Z]/g, "")
    .toUpperCase()
    .slice(-5)
    .padStart(5, "0")}`;
}

/** The statuses the store's approved queue reads — never the TM's queue. */
const QUEUE_STATUSES = ["Awaiting Pickup", "Awaiting Procurement"] as const;

/** One card = one request group (a legacy single row carries its own). */
interface RequestCard {
  key: string;
  date: string;
  /** The truck the ticket names — a plate in most rows. */
  truckReg: string;
  /** Truck Head | Truck Tail | Workshop — which side the parts are issued to. */
  targetType: string;
  /** "P068 (GGE90YK)" as the API stamped it; empty on older rows. */
  truckLabel: string;
  requestedBy: string;
  /** Who in the workshop the parts are for (the sheet's "Received by"). */
  recipient: string;
  description: string;
  status: string;
  family: ItemFamily;
  lines: InventoryRequisition[];
  shelf: Map<string, InventoryItem>;
}

function pillFor(status: string): { label: string; tone: "amber" | "green" | "red" | "blue" } {
  switch (status) {
    case "Awaiting HOE Review":
      return { label: "With the Head of Engineering", tone: "amber" };
    case "Awaiting Admin Approval":
      return { label: "With the Transport Manager", tone: "amber" };
    case "Awaiting Pickup":
      return { label: "Approved by Admin", tone: "green" };
    case "Awaiting Procurement":
      return { label: "Approved — Stock Out", tone: "amber" };
    case "Released":
      return { label: "Issued", tone: "blue" };
    case "Rejected":
      return { label: "Declined by Admin", tone: "red" };
    default:
      return { label: status, tone: "amber" };
  }
}

/* ---------------------------------------------------------- valuation tiles */

interface TileSpec {
  label: string;
  value: string;
  sub: string;
  icon: LucideIcon;
  iconClass: string;
  frameClass: string;
}

/**
 * TM's ruling (Nov 2026): unit cost is seen and maintained by the Transport
 * Manager, Platform Admin and Procurement only — the store keeps the shelf. The
 * API strips `unitCost` from a store session's payload, so the tiles used to
 * print "₦0" beside real units. A seat that cannot hold the money counts units
 * instead, the same way the Store Inventory board does.
 */
const COST_VISIBLE_ROLES = [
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
const costVisible = () =>
  authService.getRoles().some((r: string) => COST_VISIBLE_ROLES.includes(r));

function valuationTiles(items: InventoryItem[], showCost: boolean): TileSpec[] {
  const of = (f: ItemFamily) => items.filter((i) => familyOfItem(i) === f);
  const value = (list: InventoryItem[]) => list.reduce((s, i) => s + i.stock * i.unitCost, 0);
  const units = (list: InventoryItem[]) => list.reduce((s, i) => s + i.stock, 0);
  const categories = (list: InventoryItem[]) => new Set(list.map((i) => i.category)).size;
  /** The cost line under a family tile — units carry the tile when cost is hidden. */
  const worth = (list: InventoryItem[], fallback: string) =>
    showCost ? `${formatNairaFull(value(list))} cost valuation` : fallback;

  const all = value(items);
  const spare = of("parts");
  const tyres = of("tyres");
  const rims = of("rims");
  const lubes = of("lubricants");
  const batteries = of("batteries");

  return [
    {
      label: "Total Store Valuation",
      value: showCost ? formatNairaFull(all) : `${units(items).toLocaleString("en-NG")} Units`,
      sub: showCost
        ? `Across ${categories(items)} shelves`
        : `Across ${categories(items)} shelves · valued by the TM`,
      icon: Coins,
      iconClass: "text-[#1B9E6B]",
      frameClass: "border-[#BFE9D8]",
    },
    {
      label: FAMILY_LABEL.parts,
      value: `${units(spare).toLocaleString("en-NG")} Units`,
      sub: `${categories(spare)} SKU categories`,
      icon: Wrench,
      iconClass: "text-[#2F6BD8]",
      frameClass: "border-[#CBD9EE]",
    },
    {
      label: FAMILY_LABEL.tyres,
      value: `${units(tyres).toLocaleString("en-NG")} Units`,
      sub: worth(tyres, `${categories(tyres)} SKU categories`),
      icon: CircleDot,
      iconClass: "text-[#5C6470]",
      frameClass: "border-[#E2E5E9]",
    },
    {
      label: FAMILY_LABEL.rims,
      value: `${units(rims).toLocaleString("en-NG")} Units`,
      sub: worth(rims, `${categories(rims)} SKU categories`),
      icon: CircleDot,
      iconClass: "text-[#5C6470]",
      frameClass: "border-[#E2E5E9]",
    },
    {
      label: "Lubricants & Oils",
      value: `${units(lubes).toLocaleString("en-NG")} Units`,
      sub: worth(lubes, `across ${categories(lubes)} types`),
      icon: Droplets,
      iconClass: "text-[#B98A2F]",
      frameClass: "border-[#EED9AE]",
    },
    {
      label: FAMILY_LABEL.batteries,
      value: units(batteries).toLocaleString("en-NG"),
      sub: worth(batteries, `across ${categories(batteries)} types`),
      icon: BatteryCharging,
      iconClass: "text-[#7C4DCB]",
      frameClass: "border-[#DED1F2]",
    },
  ];
}

function ValuationTile({ tile }: { tile: TileSpec }) {
  const Icon = tile.icon;
  return (
    <div className={cn("rounded-[10px] border bg-white px-3.5 py-3", tile.frameClass)}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10.5px] font-semibold uppercase tracking-[0.5px] text-[#5C6470]">
          {tile.label}
        </p>
        <span className={cn("grid size-6 place-items-center rounded-[6px] bg-[#F7F8FA]")}>
          <Icon className={cn("size-3.5", tile.iconClass)} />
        </span>
      </div>
      <p className="mt-1.5 truncate text-[17px] font-bold tracking-[0.2px] text-[#1B2432]">
        {tile.value}
      </p>
      <p className="mt-0.5 truncate text-[11px] text-[#9AA2AC]">{tile.sub}</p>
    </div>
  );
}

function PartsRequestPage() {
  const [requisitions, setRequisitions] = useState<InventoryRequisition[]>([]);
  const [items, setItems] = useState<InventoryItem[]>([]);
  /** The registry, so a ticket's plate reads back as the head and its cap. */
  const [heads, setHeads] = useState<TruckHead[]>([]);
  /** The tail register, so a request can be logged for a tail number too. */
  const [tails, setTails] = useState<TruckTail[]>([]);
  /** The store's own sheet: log the parts the workshop wrote on its paper. */
  const [logOpen, setLogOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [familyOption, setFamilyOption] = useState(FAMILY_OPTIONS[0] ?? "All Categories");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [issueFor, setIssueFor] = useState<RequestCard | null>(null);
  /** The card whose procurement request is in flight. */
  const [sendingProcurement, setSendingProcurement] = useState<string | null>(null);
  /** The raised ticket the store is correcting while it still waits on the HOE. */
  const [editing, setEditing] = useState<RequestCard | null>(null);

  /**
   * THE ONE BUTTON OUT OF "STOCK OUT".
   *
   * A ticket approved against a part the shelf does not hold had no exit: the
   * issue button was disabled and nobody was ever asked to buy the part. This
   * raises the procurement request(s) and leaves the ticket parked, correctly,
   * until the stock lands.
   */
  const sendToProcurement = async (card: RequestCard) => {
    setSendingProcurement(card.key);
    try {
      const out = await inventoryService.requestProcurementForGroup(card.key);
      if (out.created === 0 && out.reused > 0) {
        toast.success(`${ticketIdOf(card.key)} is already with Procurement — nothing was duplicated.`);
      } else {
        toast.success(
          `${ticketIdOf(card.key)} sent to Procurement — ${out.created} item${out.created === 1 ? "" : "s"} raised.`,
        );
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The procurement request was not sent.");
    } finally {
      setSendingProcurement(null);
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [reqRows, itemRows, headRows, tailRows] = await Promise.all([
        inventoryService.requisitions(),
        inventoryService.list().catch(() => [] as InventoryItem[]),
        fleetService.listHeads().catch(() => [] as TruckHead[]),
        fleetService.listTails().catch(() => [] as TruckTail[]),
      ]);
      setRequisitions(reqRows);
      setItems(itemRows);
      setHeads(headRows);
      setTails(tailRows);
    } catch {
      toast.error("Could not reach the request ledger. Retry in a moment.");
      setRequisitions([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * ONE BUILDER, TWO LISTS: the tickets this desk may issue, and the ones the
   * store has raised that are still with the Head of Engineering or the
   * Transport Manager — the store watches its own request travel instead of
   * watching it vanish until it is approved.
   */
  const buildCards = useCallback((statuses: string[]): RequestCard[] => {
    const shelf = new Map(items.map((i) => [i.id, i]));
    const grouped = new Map<string, InventoryRequisition[]>();
    for (const r of requisitions) {
      if (!statuses.includes(r.status)) continue;
      const key = r.requestGroup || r.id;
      const list = grouped.get(key) ?? [];
      list.push(r);
      grouped.set(key, list);
    }
    return Array.from(grouped.entries()).flatMap(([key, lines]) => {
      const first = lines[0];
      if (!first) return [];
      // The family the card reads under: the shelf line each request names
      // decides it; a line without one falls back to the parts family.
      const familyOf = lines
        .map((l) => {
          const item = l.itemId ? shelf.get(l.itemId) : undefined;
          return item ? familyOfItem(item) : null;
        })
        .find(Boolean);
      return [
        {
          key,
          date: first.date,
          truckReg:
            first.targetType === "Workshop"
              ? "WORKSHOP"
              : first.targetType === "Renovating"
                ? "RENOVATION"
                : first.truckReg,
          truckLabel:
            first.targetType === "Workshop"
              ? "Workshop"
              : first.targetType === "Renovating"
                ? "Renovating"
                : first.truckLabel || "",
          targetType: first.targetType || "",
          requestedBy: first.mechanic,
          recipient: first.recipient || "",
          description: first.description,
          status: first.status,
          family: familyOf ?? "parts",
          lines,
          shelf,
        },
      ];
    });
  }, [requisitions, items]);

  const cards = useMemo(() => buildCards([...QUEUE_STATUSES]), [buildCards]);
  const awaitingCards = useMemo(
    () => buildCards(["Awaiting HOE Review", "Awaiting Admin Approval"]),
    [buildCards],
  );

  const optionFamily = familyFromOption(familyOption);
  const familyCards = useMemo(
    () => (optionFamily ? cards.filter((c) => c.family === optionFamily) : cards),
    [cards, optionFamily],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return familyCards;
    return familyCards.filter((c) =>
      `${ticketIdOf(c.key)} ${c.requestedBy} ${c.description} ${c.lines.map((l) => l.part).join(" ")}`
        .toLowerCase()
        .includes(q),
    );
  }, [familyCards, query]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  const exportCsv = () => {
    const rows: string[][] = [
      [
        "Request Group",
        "Date",
        "Requested By",
        "Description",
        "Status",
        "Part",
        "Unit",
        "Quantity",
        "Unit Cost",
      ],
      ...filtered.flatMap((c) =>
        c.lines.map((l) => [
          c.key,
          dateOf(c.date),
          c.requestedBy,
          c.description,
          c.status,
          l.part,
          c.shelf.get(l.itemId ?? "")?.sku ?? "",
          String(l.releasedQty ?? l.quantity ?? 0),
          String(l.unitCost ?? 0),
        ]),
      ),
    ];
    downloadCsvBlob(csvOf(rows), `approved-part-requests-${familyOption}`);
  };

  const tiles = useMemo(() => valuationTiles(items, costVisible()), [items]);

  return (
    <>
      <StorePageShell
        title="Store Hub"
        subtitle="Manage and issue received approved store item requests."
      >
        {/* The frame's six valuation tiles: the shelf's state at a glance. */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
          {tiles.map((tile) => (
            <ValuationTile key={tile.label} tile={tile} />
          ))}
        </div>

        {/* The store's own requests, still travelling: HOE, then the TM. */}
        {awaitingCards.length > 0 && (
          <div className="mt-4">
            <CardShell className="px-5 py-4">
              <div className="flex items-center gap-3">
                <h2 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  Raised — waiting for approval
                </h2>
                <CountBadge value={awaitingCards.length} />
              </div>
              <p className="mt-1 text-[12.5px] text-[#5C6470]">
                The store logs the request, the Head of Engineering approves it, the Transport
                Manager authorizes it — then it comes back here to be issued.
              </p>
              <div className="mt-3 flex flex-col">
                {awaitingCards.slice(0, 8).map((c) => {
                  const pill = pillFor(c.status);
                  return (
                    <div
                      key={c.key}
                      className="flex flex-wrap items-center justify-between gap-2 border-t border-[#EFF1F4] py-2.5 first:border-t-0"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-semibold text-[#1B2432]">
                          {ticketIdOf(c.key)} · {c.truckLabel || truckRefLabel(c.truckReg, heads)}
                        </p>
                        <p className="truncate text-[12px] text-[#5C6470]">
                          {c.description}
                          {c.lines.length
                            ? " — " + c.lines.map((l) => `${l.part} ×${l.quantity}`).join(", ")
                            : ""}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {/* THE STORE'S OWN CORRECTION WINDOW. A request typed
                            from the workshop's paper can carry a wrong part,
                            count or description — while the Head of Engineering
                            has not ruled on it, the store fixes it in place. */}
                        {c.status === "Awaiting HOE Review" && (
                          <button
                            type="button"
                            onClick={() => setEditing(c)}
                            title="Correct this request before the Head of Engineering approves it"
                            className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-[#E2E5E9] px-2 text-[12px] font-medium text-[#344256] hover:bg-[#F7F8FA]"
                          >
                            <Pencil className="size-3.5" />
                            Edit
                          </button>
                        )}
                        <StatusPill label={pill.label} tone={pill.tone} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </CardShell>
          </div>
        )}

        <div className="mt-4">
          <CardShell className="px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <h2 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  Approved Parts Requests
                </h2>
                <CountBadge value={filtered.length} />
              </div>
              <div className="flex flex-1 flex-wrap items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setLogOpen(true)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-[#137A3D] px-3 text-[13px] font-medium text-white hover:bg-[#0F5E2E]"
                >
                  <Plus className="size-4" />
                  Log a request
                </button>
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
              <FigmaLoadingState label="Loading the approved ticket queue…" />
            ) : filtered.length === 0 ? (
              <div className="py-10">
                <FigmaEmptyState
                  title="No approved request on this family"
                  body="A request reaches this desk only after the Transport Manager approves it. When engineering needs parts for a truck, the approved ticket lands here for the store floor to hand over."
                />
              </div>
            ) : (
              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {pageRows.map((card) => (
                  <RequestCardView
                    key={card.key}
                    card={card}
                    heads={heads}
                    onIssue={() => setIssueFor(card)}
                    requesting={sendingProcurement === card.key}
                    onRequestProcurement={() => void sendToProcurement(card)}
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
        </div>
      </StorePageShell>

      {logOpen && (
        <LogRequestModal
          items={items}
          heads={heads}
          tails={tails}
          onClose={() => setLogOpen(false)}
          onCreated={async () => {
            setLogOpen(false);
            toast.success("Request logged — it is with the Head of Engineering.");
            await load();
          }}
        />
      )}

      {editing && (
        <EditRaisedRequestModal
          card={editing}
          shelf={items}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            toast.success("Request corrected — it is still with the Head of Engineering.");
            await load();
          }}
        />
      )}

      {issueFor && (
        <IssuePartsModal
          card={issueFor}
          heads={heads}
          tails={tails}
          onClose={() => setIssueFor(null)}
          onIssued={async () => {
            toast.success("The parts are issued — the stock movement posts to the ledger.");
            await load();
          }}
        />
      )}
    </>
  );
}

/* --------------------------------------------------------------- part picker */

/**
 * TYPE THE CODE, NOT THE ALPHABET SOUP.
 *
 * The shelf holds thousands of lines, and the workshop's paper gives a code —
 * SP0060. A native select over that list only jumps by the first letters of the
 * name, so the store floor had to scroll. This picker takes the name or the
 * code (SP0060, sp0060, 0060, SP-0060) and narrows the list as you type.
 */
function PartPicker({
  shelf,
  value,
  onChange,
}: {
  shelf: InventoryItem[];
  value: string;
  onChange: (itemId: string) => void;
}) {
  const selected = shelf.find((i) => i.id === value);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);

  /** What is typed must find the line: by name, or by the code on the shelf. */
  const results = useMemo(() => {
    const q = term.trim().toLowerCase();
    if (!q) return shelf.slice(0, 60);
    const compact = q.replace(/[\s\-/]/g, "");
    const bare = compact.replace(/^sp/, "");
    return shelf
      .filter((i) => {
        const name = i.name.toLowerCase();
        const code = (i.sku || "").toLowerCase().replace(/[\s\-/]/g, "");
        const bareCode = code.replace(/^sp/, "");
        return (
          name.includes(q) ||
          code.includes(compact) ||
          (bare.length > 0 && bareCode.includes(bare))
        );
      })
      .slice(0, 60);
  }, [shelf, term]);

  /** The list rides above the modal's overflow, so it opens as a fixed panel. */
  const place = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const height = 264;
    const below = window.innerHeight - r.bottom - 12;
    const top = below >= Math.min(height, 200) ? r.bottom + 4 : Math.max(12, r.top - 4 - height);
    setRect({ left: r.left, top, width: r.width });
  }, []);

  useEffect(() => {
    if (!open) return;
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  useEffect(() => {
    setActive(0);
  }, [term]);

  const choose = (item: InventoryItem) => {
    onChange(item.id);
    setTerm("");
    setOpen(false);
  };

  const shown = open ? term : selected ? `${selected.name} — ${selected.sku}` : "";

  const list = open && rect && typeof document !== "undefined"
    ? createPortal(
        <div
          className="fixed z-[95] overflow-y-auto rounded-[8px] border border-[#E2E5E9] bg-white py-1 shadow-[0px_16px_40px_rgba(12,12,13,0.22)]"
          style={{ left: rect.left, top: rect.top, width: rect.width, maxHeight: 264 }}
          role="listbox"
          /* Keep the input focused, or a scrollbar drag blurs the field and shuts the list. */
          onMouseDown={(e) => e.preventDefault()}
        >
          {results.length === 0 ? (
            <p className="px-3 py-2 text-[12.5px] text-[#8E95A1]">
              No part matches “{term}” — try the code, e.g. SP0060.
            </p>
          ) : (
            results.map((item, i) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(item);
                }}
                onMouseEnter={() => setActive(i)}
                className={cn(
                  "flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-[12.5px] text-[#1B2432]",
                  i === active ? "bg-[#F1F3F6]" : "hover:bg-[#F7F8FA]",
                  item.id === value && "font-semibold",
                )}
              >
                <span className="min-w-0 truncate">
                  {item.name} — <span className="font-mono text-[11.5px]">{item.sku}</span>
                </span>
                <span className="shrink-0 text-[11.5px] text-[#8E95A1]">
                  {item.stock} in stock
                </span>
              </button>
            ))
          )}
        </div>,
        document.body,
      )
    : null;

  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={inputRef}
        value={shown}
        role="combobox"
        aria-expanded={open}
        aria-label="Part"
        autoComplete="off"
        placeholder="Type a part name or code — SP0060"
        onFocus={() => {
          setTerm("");
          setOpen(true);
        }}
        onChange={(e) => {
          setTerm(e.target.value);
          setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.min(results.length - 1, i + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter") {
            if (open && results[active]) {
              e.preventDefault();
              choose(results[active]);
            }
          } else if (e.key === "Escape") {
            setOpen(false);
            setTerm("");
          }
        }}
        className="h-10 w-full rounded-[8px] border border-[#E2E5E9] px-3 text-[13px] text-[#1B2432] placeholder:text-[#A0A6B1]"
      />
      {list}
    </div>
  );
}

/* --------------------------------------------------------- log a request */

/**
 * THE STORE LOGS THE WORKSHOP'S PAPER.
 *
 * The engineering team writes the parts a truck needs on paper; the store types
 * that list in — head + plate, or tail number — and it starts the chain: the
 * Head of Engineering approves it, the Transport Manager authorizes it, and it
 * comes back here for the store floor to issue.
 */
function LogRequestModal({
  items,
  heads,
  tails,
  onClose,
  onCreated,
}: {
  items: InventoryItem[];
  heads: TruckHead[];
  tails: TruckTail[];
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const shelf = useMemo(
    () => [...items].sort((a, b) => a.name.localeCompare(b.name)),
    [items],
  );
  const [side, setSide] = useState<"head" | "tail" | "workshop" | "renovation">("head");
  const [truckId, setTruckId] = useState("");
  /** Whose paper this is — the person in the workshop who collects the parts. */
  const [receivedBy, setReceivedBy] = useState("");
  const [description, setDescription] = useState("");
  const [lines, setLines] = useState<Array<{ itemId: string; quantity: string }>>([
    { itemId: "", quantity: "1" },
  ]);
  const [busy, setBusy] = useState(false);

  const truckOptions =
    side === "head"
      ? heads
          .map((h) => ({
            id: h.id,
            label: `${h.capNumber || h.number || "—"} — ${h.registration || "—"}`,
          }))
          .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
      : tails
          .map((t) => ({ id: t.id, label: `${t.number || "—"} — ${t.registration || "—"}` }))
          .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

  const submit = async () => {
    const head = side === "head" ? heads.find((h) => h.id === truckId) : undefined;
    const tail = side === "tail" ? tails.find((t) => t.id === truckId) : undefined;
    if (side !== "workshop" && !head && !tail) {
      toast.error("Choose the truck this request is for.");
      return;
    }
    if ((side === "workshop" || side === "renovation") && !receivedBy.trim()) {
      toast.error("Say who collects these parts.");
      return;
    }
    if (!description.trim()) {
      toast.error("Say what the parts are for — the Head of Engineering reads this.");
      return;
    }
    const picked = lines
      .map((l) => ({
        item: shelf.find((i) => i.id === l.itemId),
        quantity: Math.trunc(Number(l.quantity)),
      }))
      .filter((l) => l.item && Number.isFinite(l.quantity) && l.quantity > 0);
    if (!picked.length) {
      toast.error("Add at least one part from the shelf.");
      return;
    }
    setBusy(true);
    try {
      await inventoryService.createRequisitionGroup({
        targetType:
          side === "head"
            ? "Truck Head"
            : side === "tail"
              ? "Truck Tail"
              : side === "renovation"
                ? "Renovating"
                : "Workshop",
        truckReg: head?.registration || tail?.registration || tail?.number || "",
        description: description.trim(),
        requestedBy: authService.getCurrentUser()?.name || "Store",
        recipient: receivedBy.trim(),
        lines: picked.map((l) => ({
          part: l.item!.name,
          itemId: l.item!.id,
          quantity: l.quantity,
          unitCost: l.item!.unitCost,
        })),
      });
      await onCreated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The request was not saved.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="Log a parts request"
      subtitle="Type the workshop's paper: which truck, what it needs and how many."
      onClose={onClose}
      width="max-w-[620px]"
      footer={
        <ModalActions
          onCancel={onClose}
          submitLabel={busy ? "Sending…" : "Send to the Head of Engineering"}
          busy={busy}
          onAction={() => void submit()}
        />
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <div>
          <p className="mb-1.5 text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            For
          </p>
          <div className="flex flex-wrap gap-2">
            {(["head", "tail", "workshop", "renovation"] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => {
                  setSide(s);
                  setTruckId("");
                }}
                className={cn(
                  "h-9 rounded-[8px] border px-3 text-[13px] font-medium",
                  side === s
                    ? "border-[#1B2432] bg-[#1B2432] text-white"
                    : "border-[#E2E5E9] text-[#344256] hover:bg-[#F7F8FA]",
                )}
              >
                {s === "head"
                  ? "Truck head"
                  : s === "tail"
                    ? "Truck tail"
                    : s === "renovation"
                      ? "Renovating"
                      : "Workshop"}
              </button>
            ))}
          </div>
          {side === "workshop" || side === "renovation" ? (
            <p className="mt-2 rounded-[8px] bg-[#F7F8FA] px-3 py-2 text-[12px] text-[#5C6470]">
              {side === "renovation"
                ? "No truck — the parts are for the renovation work. Name the person who collects them below."
                : "No truck — the parts are for the workshop itself. Name the person who collects them below."}
            </p>
          ) : (
            <select
              value={truckId}
              onChange={(e) => setTruckId(e.target.value)}
              className="mt-2 h-10 w-full rounded-[8px] border border-[#E2E5E9] px-3 text-[13.5px] text-[#1B2432]"
            >
              <option value="">
                {side === "head" ? "Choose the head (cap number — plate)" : "Choose the tail number"}
              </option>
              {truckOptions.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          )}
        </div>

        <div>
          <p className="mb-1.5 text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            Received by
            {(side === "workshop" || side === "renovation") && (
              <span className="text-[#ED351D]"> *</span>
            )}
          </p>
          <input
            value={receivedBy}
            onChange={(e) => setReceivedBy(e.target.value)}
            placeholder={
              side === "renovation"
                ? "Who collects these parts for the renovation"
                : "Who in the workshop collects these parts"
            }
            className="h-10 w-full rounded-[8px] border border-[#E2E5E9] px-3 text-[13.5px] text-[#1B2432] placeholder:text-[#A0A6B1]"
          />
        </div>

        <div>
          <p className="mb-1.5 text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            What it is for
          </p>
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="e.g. brake pads and brake oil for the check-up"
            className="h-10 w-full rounded-[8px] border border-[#E2E5E9] px-3 text-[13.5px] text-[#1B2432]"
          />
        </div>

        <div>
          <p className="mb-1.5 text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            Parts
          </p>
          <div className="flex flex-col gap-2">
            {lines.map((line, index) => (
              <div key={index} className="flex items-center gap-2">
                <PartPicker
                  shelf={shelf}
                  value={line.itemId}
                  onChange={(itemId) =>
                    setLines((prev) =>
                      prev.map((l, i) => (i === index ? { ...l, itemId } : l)),
                    )
                  }
                />
                <input
                  value={line.quantity}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((l, i) => (i === index ? { ...l, quantity: e.target.value } : l)),
                    )
                  }
                  inputMode="numeric"
                  aria-label="Quantity"
                  className="h-10 w-[72px] rounded-[8px] border border-[#E2E5E9] px-2 text-center text-[13px] text-[#1B2432]"
                />
                <button
                  type="button"
                  onClick={() =>
                    setLines((prev) => (prev.length === 1 ? prev : prev.filter((_, i) => i !== index)))
                  }
                  className="grid size-9 shrink-0 place-items-center rounded-[8px] border border-[#E2E5E9] text-[#C0392B] hover:bg-[#FDECEA]"
                  aria-label="Remove this part"
                >
                  <Trash2 className="size-4" />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setLines((prev) => [...prev, { itemId: "", quantity: "1" }])}
            className="mt-2 inline-flex items-center gap-1 text-[12.5px] font-medium text-[#1B2432] hover:underline"
          >
            <Plus className="size-3.5" />
            Add another part
          </button>
        </div>
      </div>
    </ModalShell>
  );
}

/* ------------------------------------------------- correct a raised request */

/**
 * THE STORE CORRECTS ITS OWN PAPER — until the Head of Engineering rules.
 *
 * The request was typed in from the workshop's handwritten list, so a part
 * name, a count or the description can be wrong. Until now the store could only
 * watch the ticket travel: the approver decided whatever had been typed. While
 * the ticket still sits at Awaiting HOE Review the store edits the ask in place
 * — same ticket number, same place in the chain — so a typo is corrected
 * instead of being declined and raised again.
 */
function EditRaisedRequestModal({
  card,
  shelf,
  onClose,
  onSaved,
}: {
  card: RequestCard;
  shelf: InventoryItem[];
  onClose: () => void;
  /** Saved in place — the page reloads and the card keeps its place. */
  onSaved: () => Promise<void>;
}) {
  const sortedShelf = useMemo(
    () => [...shelf].sort((a, b) => a.name.localeCompare(b.name)),
    [shelf],
  );
  const [description, setDescription] = useState(card.description || "");
  const [edits, setEdits] = useState<Record<string, { part: string; quantity: string }>>(() =>
    Object.fromEntries(
      card.lines.map((l) => [l.id, { part: l.part, quantity: String(l.quantity) }]),
    ),
  );
  /** Lines taken off and lines put on — both land on the same ticket. */
  const [removed, setRemoved] = useState<string[]>([]);
  const [added, setAdded] = useState<Array<{ itemId: string; quantity: string }>>([]);
  const [busy, setBusy] = useState(false);
  /** A legacy single-row ticket has no group to add a part to. */
  const grouped = card.lines.every((l) => Boolean(l.requestGroup));
  const kept = card.lines.filter((l) => !removed.includes(l.id));

  const save = async () => {
    if (!description.trim()) {
      toast.error("Say what the parts are for — the Head of Engineering reads this.");
      return;
    }
    if (kept.length === 0 && added.length === 0) {
      toast.error("A request needs at least one part.");
      return;
    }
    for (const line of kept) {
      const e = edits[line.id];
      if (!e?.part.trim()) {
        toast.error("Name every part on the request.");
        return;
      }
      if (Math.trunc(Number(e.quantity)) <= 0) {
        toast.error("Every line needs a quantity of at least 1.");
        return;
      }
    }
    for (const line of added) {
      if (!line.itemId || Math.trunc(Number(line.quantity)) <= 0) {
        toast.error("Pick the part you are adding and how many of it.");
        return;
      }
    }
    setBusy(true);
    try {
      // Parts taken off leave the ticket; parts added join it at the stage it
      // already sits at, so no approval the request earned is lost.
      for (const id of removed) await inventoryService.removeRequisitionLine(id);
      for (const line of added) {
        const item = sortedShelf.find((i) => i.id === line.itemId);
        if (!item) continue;
        await inventoryService.addRequisitionLine(card.key, {
          part: item.name,
          quantity: Math.trunc(Number(line.quantity)),
          itemId: item.id,
          unitCost: item.unitCost,
        });
      }
      for (const line of kept) {
        const e = edits[line.id];
        const data: { part?: string; quantity?: number; description?: string } = {};
        const part = e?.part.trim() ?? line.part;
        const quantity = Math.trunc(Number(e?.quantity));
        if (part && part !== line.part) data.part = part;
        if (quantity > 0 && quantity !== line.quantity) data.quantity = quantity;
        if (description.trim() !== (card.description || "")) data.description = description.trim();
        if (Object.keys(data).length > 0) await inventoryService.updateRequisition(line.id, data);
      }
      await onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The correction was not saved.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="Edit parts request"
      subtitle={`${ticketIdOf(card.key)} • still with the Head of Engineering`}
      onClose={onClose}
      width="max-w-[620px]"
      footer={
        <ModalActions
          onCancel={onClose}
          submitLabel={busy ? "Saving…" : "Save correction"}
          busy={busy}
          onAction={() => void save()}
        />
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <div>
          <p className="mb-1.5 text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            For
          </p>
          <p className="rounded-[8px] bg-[#F7F8FA] px-3 py-2 text-[13px] text-[#1B2432]">
            {card.truckLabel || (card.truckReg === "WORKSHOP" ? "Workshop" : card.truckReg)}
          </p>
        </div>

        <div>
          <p className="mb-1.5 text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            What it is for
          </p>
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="e.g. brake pads and brake oil for the check-up"
            className="h-10 w-full rounded-[8px] border border-[#E2E5E9] px-3 text-[13.5px] text-[#1B2432]"
          />
        </div>

        <div>
          <p className="mb-1.5 text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
            Parts
          </p>
          <div className="flex flex-col gap-2">
            {kept.map((line) => {
              const e = edits[line.id] ?? { part: line.part, quantity: String(line.quantity) };
              const lastOne = kept.length + added.length <= 1;
              return (
                <div key={line.id} className="flex items-center gap-2">
                  <input
                    value={e.part}
                    onChange={(ev) =>
                      setEdits((p) => ({ ...p, [line.id]: { ...e, part: ev.target.value } }))
                    }
                    aria-label="Part name"
                    className="h-10 min-w-0 flex-1 rounded-[8px] border border-[#E2E5E9] px-3 text-[13px] text-[#1B2432]"
                  />
                  <input
                    value={e.quantity}
                    onChange={(ev) =>
                      setEdits((p) => ({ ...p, [line.id]: { ...e, quantity: ev.target.value } }))
                    }
                    inputMode="numeric"
                    aria-label="Quantity"
                    className="h-10 w-[72px] rounded-[8px] border border-[#E2E5E9] px-2 text-center text-[13px] text-[#1B2432]"
                  />
                  <button
                    type="button"
                    onClick={() => setRemoved((p) => [...p, line.id])}
                    disabled={lastOne || !grouped}
                    title={
                      lastOne
                        ? "A request needs at least one part."
                        : "Take this part off the request"
                    }
                    className="grid size-9 shrink-0 place-items-center rounded-[8px] border border-[#E2E5E9] text-[#C0392B] hover:bg-[#FDECEA] disabled:opacity-40"
                    aria-label={`Remove ${line.part}`}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              );
            })}
            {added.map((line, index) => (
              <div key={`new-${index}`} className="flex items-center gap-2">
                <PartPicker
                  shelf={sortedShelf}
                  value={line.itemId}
                  onChange={(itemId) =>
                    setAdded((prev) =>
                      prev.map((l, i) => (i === index ? { ...l, itemId } : l)),
                    )
                  }
                />
                <input
                  value={line.quantity}
                  onChange={(e) =>
                    setAdded((prev) =>
                      prev.map((l, i) => (i === index ? { ...l, quantity: e.target.value } : l)),
                    )
                  }
                  inputMode="numeric"
                  aria-label="Quantity"
                  className="h-10 w-[72px] rounded-[8px] border border-[#E2E5E9] px-2 text-center text-[13px] text-[#1B2432]"
                />
                <button
                  type="button"
                  onClick={() => setAdded((prev) => prev.filter((_, i) => i !== index))}
                  className="grid size-9 shrink-0 place-items-center rounded-[8px] border border-[#E2E5E9] text-[#C0392B] hover:bg-[#FDECEA]"
                  aria-label="Remove this part"
                >
                  <Trash2 className="size-4" />
                </button>
              </div>
            ))}
          </div>
          {grouped && (
            <button
              type="button"
              onClick={() => setAdded((prev) => [...prev, { itemId: "", quantity: "1" }])}
              className="mt-2 inline-flex items-center gap-1 text-[12.5px] font-medium text-[#1B2432] hover:underline"
            >
              <Plus className="size-3.5" />
              Add another part
            </button>
          )}
        </div>

        <p className="rounded-[8px] bg-[#F7F8FA] px-3 py-2 text-[12px] text-[#5C6470]">
          The Head of Engineering reads this correction before he approves. Once he has
          decided, the request is no longer editable here.
        </p>
      </div>
    </ModalShell>
  );
}

/* ------------------------------------------------------------- request card */

function RequestCardView({
  card,
  heads,
  onIssue,
  onRequestProcurement,
  requesting,
}: {
  card: RequestCard;
  /** The registry — the ticket stores a plate, the card names the head. */
  heads: TruckHead[];
  onIssue: () => void;
  /** The shelf is empty — ask the buying desk to stock it. */
  onRequestProcurement: () => void;
  requesting: boolean;
}) {
  const pill = pillFor(card.status);
  const issueable = card.lines.some((l) => l.status === "Awaiting Pickup");
  /** Approved, but nothing on the shelf can fill it — only Procurement can move it. */
  const stockOut = !issueable && card.status === "Awaiting Procurement";
  return (
    <div
      className={cn(
        "flex flex-col rounded-[12px] border bg-white p-3",
        issueable ? "border-[#ED351D]" : "border-[#E2E5E9]",
      )}
    >
      {/* The design's card header: the ticket id, and nothing else — the status
          pill rides the list header, the button tells the truth about the row. */}
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0">
          {/* The truck the yard knows: cap number first, plate in brackets. A
              ticket number alone never told the store floor which truck it was. */}
          <p className="truncate text-[13px] font-semibold tracking-[0.2px] text-[#1B2432]">
            {card.truckLabel || truckRefLabel(card.truckReg, heads)}
          </p>
          <p className="text-[11px] text-[#8E95A1]">{ticketIdOf(card.key)}</p>
        </span>
        <StatusPill label={pill.label} tone={pill.tone} />
      </div>

      {card.description && (
        <div className="mt-2 rounded-[8px] bg-[#FDF2F1] px-3 py-2">
          <p className="text-[12px] font-semibold text-[#ED351D]">Description:</p>
          <p className="mt-0.5 line-clamp-2 text-[12px] leading-[16px] text-[#5C6470]">
            {card.description}
          </p>
        </div>
      )}
      <p className="text-[12px] font-medium text-[#1B2432]">
        Requested by:&nbsp;
        <span className="font-normal text-[#5C6470]">{card.requestedBy || "—"}</span>
      </p>
      {card.recipient && (
        <p className="text-[12px] font-medium text-[#1B2432]">
          Received by:&nbsp;
          <span className="font-normal text-[#5C6470]">{card.recipient}</span>
        </p>
      )}

      <div className="mt-2 flex-1 overflow-hidden rounded-[8px] border border-[#EFF1F4]">
        <div className="flex items-center justify-between bg-[#F7F8FA] px-3 py-1.5 text-[11.5px] font-medium text-[#5C6470]">
          <span>Item Details</span>
          <span>Quantity</span>
        </div>
        {card.lines.map((l) => (
          <div
            key={l.id}
            className="flex items-center justify-between gap-2 border-t border-[#EFF1F4] px-3 py-1.5"
          >
            <div className="min-w-0">
              <p className="truncate text-[12px] font-semibold text-[#1B2432]">{l.part}</p>
              <p className="line-clamp-2 text-[11px] text-[#5C6470]">
                {card.shelf.get(l.itemId ?? "")?.name || "Not on the shelf"}
              </p>
            </div>
            <span className="grid h-[24px] min-w-[28px] shrink-0 place-items-center rounded-[6px] border border-[#E2E5E9] px-1.5 text-[11.5px] font-semibold text-[#1B2432]">
              {l.quantity.toLocaleString("en-NG")}
            </span>
          </div>
        ))}
      </div>

      {/* The unbalanced part is already back on the shelf and off the truck. */}
      <ReturnedNote lines={card.lines} className="mt-2" />

      <button
        type="button"
        onClick={onIssue}
        disabled={!issueable}
        title={
          issueable
            ? "Hand over the parts against the mechanic's signature"
            : "Approved but the shelf is empty — send it to Procurement"
        }
        className="mt-3 h-[38px] w-full rounded-[8px] bg-[#1B2432] text-[13.5px] font-medium text-white hover:bg-[#2A3849] disabled:cursor-not-allowed disabled:opacity-40"
      >
        Process and Issue Item
      </button>

      {stockOut ? (
        <button
          type="button"
          onClick={onRequestProcurement}
          disabled={requesting}
          title="Ask the buying desk to stock this part so the ticket can be issued"
          className="mt-2 h-[38px] w-full rounded-[8px] bg-[#ED351D] text-[13.5px] font-medium text-white hover:bg-[#d62e19] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {requesting ? "Sending…" : "Request from Procurement"}
        </button>
      ) : null}
    </div>
  );
}

/* --------------------------------------------------------- issue (handoff) */

function IssuePartsModal({
  card,
  heads,
  tails,
  onClose,
  onIssued,
}: {
  card: RequestCard;
  /** The register, so the note names the head's cap or the tail's number. */
  heads: TruckHead[];
  tails: TruckTail[];
  onClose: () => void;
  /** Posted to the ledger — the page reloads, the modal stays for the paper. */
  onIssued: () => Promise<void>;
}) {
  const [sign, setSign] = useState<string | null>(null);
  /** Who physically takes the parts — typed here, printed on the delivery note. */
  // Deliberately empty: the counter types who is actually walking away with the
  // parts, as the LAST step before the handover. Pre-filling it (the requester,
  // or worse the store's own officer) is how a note ended up naming the issuer
  // as the person who collected his own parts.
  const [collector, setCollector] = useState("");
  const [busy, setBusy] = useState(false);
  // What actually left the shelf, so the note lists the parts that were issued
  // — not the ones a failed retry left behind.
  const [issued, setIssued] = useState<{ at: string; lines: RequestCard["lines"] } | null>(null);
  const lines = card.lines.filter((l) => l.status === "Awaiting Pickup");

  const confirm = async () => {
    if (!sign || sign.length < 40) {
      toast.error("The mechanic's signature is required before the parts leave the shelf.");
      return;
    }
    setBusy(true);
    const done: RequestCard["lines"] = [];
    for (const line of lines) {
      try {
        await inventoryService.completeHandoff(line.id, sign, line.quantity, collector.trim());
        done.push(line);
      } catch {
        /* reported below, and the line stays on the card for a retry */
      }
    }
    setBusy(false);
    if (done.length > 0) {
      setIssued({ at: new Date().toISOString(), lines: done });
      await onIssued();
    }
    if (done.length === lines.length) return;
    toast.error(
      done.length === 0
        ? "The release did not post — check stock and retry."
        : `${done.length} of ${lines.length} line(s) issued; the rest refused — retry from the card.`,
    );
  };

  const printNote = () => {
    const officer = authService.getCurrentUser();
    const ok = printCollectionNote({
      reference: ticketIdOf(card.key),
      issuedAt: issued?.at ?? new Date().toISOString(),
      issuedBy: officer?.name || "Store officer",
      collectedBy: collector.trim(),
      truck: assetLabel(
        (issued?.lines ?? lines)[0]?.truckReg || card.truckReg,
        card.targetType,
        heads,
        tails,
      ),
      signature: sign,
      lines: (issued?.lines ?? lines).map((l) => ({
        sku: l.part,
        name: card.shelf.get(l.itemId ?? "")?.name || l.part,
        quantity: l.quantity,
        unitPrice: l.unitCost ?? 0,
      })),
    });
    if (!ok) toast.error("Allow pop-ups for this site to print the delivery note.");
  };

  return (
    <ModalShell
      title="Issue Part Request"
      subtitle={ticketIdOf(card.key)}
      onClose={onClose}
      width="max-w-[560px]"
    >
      {card.description && (
        <div className="rounded-[8px] bg-[#FDF2F1] px-4 py-3">
          <p className="text-[12px] font-semibold text-[#ED351D]">Description</p>
          <p className="mt-0.5 text-[12.5px] text-[#5C6470]">{card.description}</p>
        </div>
      )}

      <div className="mt-3 overflow-hidden rounded-[8px] border border-[#EFF1F4]">
        <div className="flex items-center justify-between bg-[#F7F8FA] px-3 py-2 text-[12px] font-medium text-[#5C6470]">
          <span>Parts Requested</span>
          <span>Quantity</span>
        </div>
        {lines.map((l) => (
          <div
            key={l.id}
            className="flex items-center justify-between border-t border-[#EFF1F4] px-3 py-2"
          >
            <div className="min-w-0">
              <p className="truncate text-[12.5px] font-semibold text-[#1B2432]">{l.part}</p>
              {costVisible() && (
                <p className="text-[11px] text-[#5C6470]">{formatNairaFull(l.unitCost ?? 0)}</p>
              )}
            </div>
            <span className="grid h-[26px] min-w-[30px] place-items-center rounded-[6px] border border-[#E2E5E9] px-2 text-[12px] font-semibold text-[#1B2432]">
              {l.quantity.toLocaleString("en-NG")}
            </span>
          </div>
        ))}
      </div>

      {issued ? (
        <div className="mt-4 rounded-[8px] border border-[#BFE3CC] bg-[#F1F9F4] px-4 py-3">
          <p className="text-[13.5px] font-semibold text-[#1B7A43]">
            Issued — {issued.lines.reduce((n, l) => n + l.quantity, 0)} unit(s) off the
            shelf.
          </p>
          <p className="mt-1 text-[12px] text-[#5C6470]">
            The movement is posted to the ledger. Print the delivery note now — it is
            the record that this person walked away with these parts, with their
            signature on it.
          </p>
        </div>
      ) : (
        <div className="mt-4">
          <p className="mb-1.5 text-[13.5px] font-medium text-[#1B2432]">
            Mechanic's signature<span className="text-[#ED351D]"> *</span>
          </p>
          <SignaturePad onChange={setSign} className="h-[150px] w-full" />
          {/* THE LAST THING KEYED BEFORE THE PARTS GO OUT. The person at the
              counter types who is taking them — so the delivery note names the
              collector the store actually watched walk away, never itself. */}
          <p className="mb-1.5 mt-4 text-[13.5px] font-medium text-[#1B2432]">
            Collected by{" "}
            <span className="text-[12.5px] font-normal text-[#5C6470]">
              (optional — the printed note leaves a blank line to write in by hand)
            </span>
          </p>
          <input
            value={collector}
            onChange={(e) => setCollector(e.target.value)}
            placeholder="Name of the person taking these parts"
            className="h-10 w-full rounded-[8px] border border-[#E2E5E9] px-3 text-[13.5px] text-[#1B2432] placeholder:text-[#A0A6B1]"
          />
        </div>
      )}

      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="h-[38px] rounded-[8px] border border-[#E2E5E9] px-4 text-[13px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
        >
          {issued ? "Close" : "Cancel"}
        </button>
        {issued ? (
          <button
            type="button"
            onClick={printNote}
            className="flex h-[38px] items-center gap-2 rounded-[8px] bg-[#1B2432] px-4 text-[13px] font-medium text-white hover:bg-[#2A3849]"
          >
            <Printer className="size-4" />
            Print delivery note
          </button>
        ) : (
          <button
            type="button"
            onClick={confirm}
            disabled={busy}
            className="h-[38px] rounded-[8px] bg-[#1B2432] px-4 text-[13px] font-medium text-white hover:bg-[#2A3849] disabled:opacity-50"
          >
            {busy ? "Issuing…" : "Complete Handoff"}
          </button>
        )}
      </div>
    </ModalShell>
  );
}
