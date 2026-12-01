import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Check, ListFilter, Search, X } from "lucide-react";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { PartnerPortalShell } from "@/components/fleetopsx/partner-portal-shell";
import { RowActionMenu } from "@/components/fleetopsx/row-action-menu";
import { displayRequestedTruckType } from "@/lib/fleetopsx/display-ids";
import { displayRequestId } from "@/lib/fleetopsx/request-id";
import {
  isPartnerEditableStatus,
  isPartnerWithdrawable,
  partnerPortalOrder,
  toPartnerUiStatus,
  type PartnerUiStatus,
} from "@/lib/fleetopsx/status-buckets";
import { authService, tripService } from "@/lib/fleetopsx/services";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";
import type { Trip } from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/workspace/customer-portal/_auth/dashboard")({
  component: PartnerPortalDashboard,
});

/**
 * The partner's word for a request comes from the SHARED mapper, not a copy of
 * it. This page used to carry its own switch that read `truckReg` raw, so a
 * dispatch whose truck was still the literal "TBD" showed "Assigned" here while
 * the Transport Manager's own tables showed "Seen" — the same request, two
 * answers, for exactly the reason status-buckets.ts exists.
 */
function partnerStatusClass(status: PartnerUiStatus) {
  switch (status) {
    case "Pending":
      // Amber needs dark text — white on #FC0 was barely legible.
      return "bg-[#FC0] text-[#1B2432]";
    case "Returned":
      // Red outline, not a fill: the request is not dead (Declined) — it is
      // waiting on the partner's correction, the only state that needs THEM
      // to act. Shula: they must see it was returned and read the reason.
      return "border border-[#ED351D] bg-[#FDECEA] text-[#B42318]";
    case "Seen":
      return "bg-[#F99E1F] text-white";
    case "Assigned":
      return "bg-[#30B0C7] text-white";
    case "Scheduled":
      return "bg-[#34C759] text-white";
    case "Declined":
      return "bg-[#ED351D] text-white";
    case "In transit":
      return "bg-[#CB30E0] text-white";
    case "Completed":
      return "bg-[#007AFF] text-white";
    case "Deleted":
      return "border border-[#C4CAD2] bg-[#F1F2F4] text-[#5C6470]";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function formatTripDate(value: string | undefined) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function isPartnerTrip(trip: Trip, companyName: string | undefined) {
  // Live API: `customer` = partner company; `customerConsignee` = form consignee.
  // The server already scopes GET /trips to this partner's company, so any trip
  // returned IS theirs — never hide rows just because the local profile is stale
  // (that was blanking the whole dashboard for existing sessions).
  if (trip.customer === "Customer Portal") return true;
  if (!companyName) return true;
  const a = companyName.trim().toLowerCase();
  const b = (trip.customer || "").trim().toLowerCase();
  return Boolean(!b || a === b || b.includes(a) || a.includes(b));
}

function PartnerPortalDashboard() {
  const navigate = useNavigate();
  const currentUser = authService.getCurrentUser();
  const [requests, setRequests] = useState<Trip[]>([]);
  const [loading, setLoading] = useState(true);
  const [sortModalOpen, setSortModalOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState<string | null>(null);
  // The server is the last word on a withdrawal (a truck may have been assigned
  // while this page sat open) — its refusal is shown here instead of vanishing
  // into an unhandled rejection.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [rowMenuOpen, setRowMenuOpen] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [sortKey, setSortKey] = useState<
    "id" | "date" | "consignee" | "product" | "truck" | "status"
  >("date");
  const [sortOrder, setSortOrder] = useState<"Ascending" | "Descending">("Descending");
  const [draftSortKey, setDraftSortKey] = useState<
    "id" | "date" | "consignee" | "product" | "truck" | "status"
  >("date");
  const [draftSortOrder, setDraftSortOrder] = useState<"Ascending" | "Descending">("Descending");
  const [filtersApplied, setFiltersApplied] = useState(false);

  const refresh = async () => {
    const allTrips = await tripService.list();
    setRequests(allTrips.filter((t) => isPartnerTrip(t, currentUser?.partnerCompanyName)));
  };

  useEffect(() => {
    void refresh()
      .catch(() => setRequests([]))
      .finally(() => setLoading(false));
  }, []);

  // Near real-time: approval / assignment / tracking progress appears on the
  // partner dashboard within seconds (10s poll + focus / tab-visible refresh).
  useAutoRefresh(() => {
    void refresh().catch(() => {});
  });

  const filteredRequests = useMemo(() => {
    let result = requests;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      result = result.filter(
        (r) =>
          (r.customerConsignee && r.customerConsignee.toLowerCase().includes(q)) ||
          displayRequestId(r).toLowerCase().includes(q) ||
          (r.id && r.id.toLowerCase().includes(q)) ||
          (r.dropoff && r.dropoff.toLowerCase().includes(q)) ||
          (r.cargo && r.cargo.toLowerCase().includes(q)),
      );
    }
    // The partner's own default: what is happening NOW leads. In transit on
    // top, then scheduled, then what still waits on someone, then closed work —
    // so a partner with a full day of orders never scrolls past pages of
    // Seen/Completed rows to find the truck on the road. A picked sort key from
    // the filter modal overrides it; plain Date Desc keeps the priority order.
    if (sortKey === "date" && sortOrder === "Descending") {
      return [...result].sort((a, b) =>
        partnerPortalOrder(
          { status: toPartnerUiStatus(a), at: a.createdAt },
          { status: toPartnerUiStatus(b), at: b.createdAt },
        ),
      );
    }
    const dir = sortOrder === "Descending" ? -1 : 1;
    return [...result].sort((a, b) => {
      const statusA = toPartnerUiStatus(a);
      const statusB = toPartnerUiStatus(b);
      let cmp = 0;
      switch (sortKey) {
        case "id":
          cmp = displayRequestId(a).localeCompare(displayRequestId(b));
          break;
        case "date":
          cmp = String(a.scheduledDate || "").localeCompare(String(b.scheduledDate || ""));
          break;
        case "consignee":
          cmp = (a.customerConsignee || "").localeCompare(b.customerConsignee || "");
          break;
        case "product":
          cmp = (a.cargo || "").localeCompare(b.cargo || "");
          break;
        case "truck":
          cmp = displayRequestedTruckType(a).localeCompare(displayRequestedTruckType(b));
          break;
        case "status":
          cmp = statusA.localeCompare(statusB);
          break;
        default: {
          const _exhaustive: never = sortKey;
          return _exhaustive;
        }
      }
      return cmp * dir;
    });
  }, [requests, searchQuery, sortKey, sortOrder]);

  // The cards count the SAME WORD the rows print, one per card. They used to
  // count the staff buckets instead, so a partner whose only request was
  // "Assigned" saw a "Seen 1" card above a row that said Assigned — two answers
  // to one question, on the partner's own page.
  const uiStatuses = requests.map((t) => toPartnerUiStatus(t));
  const countOf = (word: PartnerUiStatus) => uiStatuses.filter((x) => x === word).length;
  const totalRequests = requests.length;
  const inTransit = countOf("In transit");
  const pending = countOf("Pending");
  const returned = countOf("Returned");
  const seen = countOf("Seen");
  const assigned = countOf("Assigned");
  const scheduled = countOf("Scheduled");
  const declined = countOf("Declined");
  const completed = countOf("Completed");

  const handleDelete = async () => {
    if (!deleteModalOpen) return;
    try {
      await tripService.delete(deleteModalOpen);
    } catch (err) {
      setDeleteError(
        err instanceof Error ? err.message : "Could not cancel this request. Please try again.",
      );
      return;
    }
    setDeleteError(null);
    setDeleteModalOpen(null);
    await refresh();
  };

  const openDetails = (trip: Trip, edit = false) => {
    try {
      sessionStorage.setItem(`fleetopsx_partner_trip_${trip.id}`, JSON.stringify(trip));
      // "Open it in the form" travels with the row, not only in the URL: the
      // router hands `?edit=1` back in a shape the ticket route cannot rely on,
      // and the action silently landed on a read-only page with the form shut.
      if (edit) sessionStorage.setItem(`fleetopsx_partner_edit_${trip.id}`, "1");
    } catch {
      /* ignore quota */
    }
    navigate({
      to: "/workspace/customer-portal/$requestId",
      params: { requestId: trip.id },
      search: { edit: edit ? "1" : undefined },
    });
  };

  /**
   * A request the partner may still change: it has not been acted on by anyone
   * yet, OR the Transport Manager sent it back for correction (which returns it
   * to Requested with a note). Mirrors the server's own edit rule.
   */
  /**
   * The Transport Manager's note, read the way the request's own status reads
   * it. A note on a DECLINED request is a decline reason — it used to render as
   * "Returned by the Transport Manager" under a Declined pill, which told the
   * partner their request was still fixable when it was dead.
   */
  const noteKind = (trip: Trip): "returned" | "declined" | "note" => {
    const word = toPartnerUiStatus(trip);
    return word === "Returned" ? "returned" : word === "Declined" ? "declined" : "note";
  };

  // The same rule the API enforces (including Scheduled — a scheduled request
  // is still the partner's to correct until the truck rolls). A declined
  // request is closed: it can be withdrawn (see isPartnerWithdrawable), not
  // edited.
  const isEditable = (status: string) => isPartnerEditableStatus(status);

  const openSortModal = () => {
    setDraftSortKey(sortKey);
    setDraftSortOrder(sortOrder);
    setSortModalOpen(true);
  };

  const saveSort = () => {
    setSortKey(draftSortKey);
    setSortOrder(draftSortOrder);
    setFiltersApplied(true);
    setSortModalOpen(false);
  };

  const clearSortKeyChip = () => {
    setSortKey("date");
    setDraftSortKey("date");
    if (sortOrder === "Descending") setFiltersApplied(false);
  };

  const clearSortOrderChip = () => {
    setSortOrder("Descending");
    setDraftSortOrder("Descending");
    if (sortKey === "date") setFiltersApplied(false);
  };

  const clearAllFilterChips = () => {
    setSortKey("date");
    setSortOrder("Descending");
    setDraftSortKey("date");
    setDraftSortOrder("Descending");
    setFiltersApplied(false);
  };

  const sortOptions = [
    { key: "id" as const, label: "ID No." },
    { key: "date" as const, label: "Date" },
    { key: "consignee" as const, label: "Consignee" },
    { key: "product" as const, label: "Product" },
    { key: "truck" as const, label: "Truck Type" },
    { key: "status" as const, label: "Status" },
  ];

  const orderOptions = [
    { key: "Ascending" as const, label: "Ascending" },
    { key: "Descending" as const, label: "Descending" },
  ];

  const activeSortLabel = sortOptions.find((o) => o.key === sortKey)?.label ?? "Date";

  /** Figma SearchAndFilter Variant2 (`124:3827`): sort-key = red, order = navy. */
  const FilterChip = ({
    label,
    onRemove,
    tone,
  }: {
    label: string;
    onRemove: () => void;
    tone: "sort" | "order";
  }) => (
    <span
      className={cn(
        "inline-flex h-8 items-center gap-3.5 rounded px-[7px] py-[5px]",
        tone === "sort" ? "bg-[#ED351D]" : "bg-[#1B2432]",
      )}
    >
      <span className="text-[12px] font-normal tracking-[0.4px] text-white">{label}</span>
      <button
        type="button"
        onClick={onRemove}
        className="grid size-3 place-items-center text-white/90 hover:text-white"
        aria-label={`Remove ${label}`}
      >
        <X className="size-3" strokeWidth={2.5} />
      </button>
    </span>
  );

  /** Figma Filter-Order (`124:3478`): white row; only checkbox fills red when selected. */
  const CheckRow = ({
    selected,
    label,
    onSelect,
  }: {
    selected: boolean;
    label: string;
    onSelect: () => void;
  }) => (
    <button
      type="button"
      onClick={onSelect}
      className="flex h-9 w-fit items-center gap-2.5 rounded bg-white px-2.5 py-[7px] text-left"
    >
      <span
        className={cn(
          "grid size-4 shrink-0 place-items-center rounded border border-[#E2E5E9] shadow-[0px_4px_5px_rgba(0,0,0,0.05)]",
          selected ? "bg-[#ED351D]" : "bg-transparent",
        )}
      >
        {selected ? <Check className="size-2.5 text-white" strokeWidth={3} /> : null}
      </span>
      <span className="text-[14px] font-medium tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
        {label}
      </span>
    </button>
  );

  const statCards = [
    { label: "Total Requests", value: totalRequests },
    {
      label: "In transit",
      value: inTransit,
      hint: inTransit > 0 ? "Look out for your delivery" : undefined,
    },
    { label: "Pending", value: pending },
    { label: "Returned", value: returned },
    { label: "Seen", value: seen },
    { label: "Assigned", value: assigned },
    { label: "Scheduled", value: scheduled },
    { label: "Declined", value: declined },
    { label: "Completed", value: completed },
  ] as const;

  return (
    <PartnerPortalShell>
      <main className="box-border flex w-full max-w-none flex-1 flex-col gap-5 p-4 md:gap-[30px] md:p-[30px]">
        {/* Stat cards — responsive grid fills content width from lg (sidebar) up */}
        <div className="grid w-full grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4 lg:gap-[14px] 2xl:grid-cols-8">
          {statCards.map((card) => (
            <div
              key={card.label}
              className="flex min-h-[100px] w-full flex-col rounded-[10px] bg-white p-[15px] shadow-[0px_4px_4px_rgba(12,12,13,0.05),0px_16px_16px_rgba(12,12,13,0.1)] lg:min-h-[116px]"
            >
              <p className="text-[13px] font-medium tracking-[0.4px] text-[#5C6470] sm:text-[14px]">
                {card.label}
              </p>
              <p className="mt-2 font-space-grotesk text-[28px] font-bold leading-none text-[#1B2432] sm:mt-2.5 sm:text-[36px] sm:leading-9">
                {card.value}
              </p>
              {"hint" in card && card.hint ? (
                <p className="mt-auto pt-2 text-[10px] font-medium text-[#34C759]">{card.hint}</p>
              ) : null}
            </div>
          ))}
        </div>

        <div className="flex w-full flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex min-w-0 flex-col gap-[5px]">
            <h2 className="text-[18px] font-semibold tracking-[0.4px] text-[#1B2432] sm:text-[24px] sm:font-medium sm:leading-8">
              Recent Requests
            </h2>
            <p className="text-[10px] uppercase tracking-[0.4px] text-[rgba(92,100,112,0.6)] sm:text-[11.4px]">
              Track your transport requests and their current statuses
            </p>
          </div>
          <Link
            to="/workspace/customer-portal/request"
            className="flex h-10 w-full shrink-0 items-center justify-center rounded bg-[#ED351D] hover:bg-[#d62e19] px-3 text-[14px] font-medium tracking-[0.4px] text-white sm:w-[235px]"
          >
            + New Request
          </Link>
        </div>

        <div className="flex w-full flex-col items-start gap-2.5">
          <div className="flex w-full items-center justify-start gap-3 sm:gap-5">
            <div className="flex h-10 w-full max-w-[540px] items-center gap-2.5 rounded border border-[rgba(92,100,112,0.6)] px-3 shadow-[0px_4px_10px_rgba(0,0,0,0.05)]">
              <Search className="size-5 shrink-0 text-[#5C6470] sm:size-[22px]" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search"
                className="w-full min-w-0 bg-transparent text-[14px] tracking-[0.4px] text-[#1B2432] outline-none placeholder:text-[#5C6470]"
              />
            </div>
            <button
              type="button"
              onClick={openSortModal}
              className="grid size-10 shrink-0 place-items-center rounded bg-[#ED351D]"
              aria-label="Filter requests"
            >
              <ListFilter className="size-5 text-white" />
            </button>
          </div>
          {filtersApplied ? (
            <div className="flex flex-wrap items-center gap-2">
              <FilterChip label={activeSortLabel} onRemove={clearSortKeyChip} tone="sort" />
              <FilterChip label={sortOrder} onRemove={clearSortOrderChip} tone="order" />
              <button
                type="button"
                onClick={clearAllFilterChips}
                className="text-[12px] font-medium tracking-[0.4px] text-[#ED351D] hover:underline"
              >
                Clear all
              </button>
            </div>
          ) : null}
        </div>

        {loading ? (
          <FigmaLoadingState label="Loading requests…" />
        ) : filteredRequests.length === 0 ? (
          <div className="rounded-[10px] border border-[#E2E5E9] bg-white p-6">
            <FigmaEmptyState
              title={searchQuery ? "No matching requests" : "No transport requests yet"}
              body="Submit a new transport request and follow its progress here."
            />
          </div>
        ) : (
          <>
            {/* Mobile cards — Figma 294:8644 (with the design's per-card action menu) */}
            <div className="flex flex-col gap-3 lg:hidden">
              {filteredRequests.map((r) => {
                const uiStatus = toPartnerUiStatus(r);
                return (
                  <div
                    key={r.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => openDetails(r)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") openDetails(r);
                    }}
                    className="cursor-pointer rounded-[10px] border border-[#E2E5E9] bg-white p-4 text-left shadow-[0px_4px_10px_rgba(0,0,0,0.05)]"
                  >
                    <div className="mb-2 flex items-start justify-between gap-2">
                      <span className="text-[11px] font-medium text-[#8E95A1]">
                        {formatTripDate(r.scheduledDate)}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <span
                          className={cn(
                            "inline-flex h-[22px] items-center rounded px-3 text-[10px] font-medium",
                            partnerStatusClass(uiStatus),
                          )}
                        >
                          {uiStatus}
                        </span>
                        {/* The Transport Manager sent this one back — the partner
                            corrects it and resends instead of re-raising it. */}
                        {r.partnerNote ? (
                          <span
                            title={`Transport Manager: ${r.partnerNote}`}
                            className="inline-flex h-[22px] items-center rounded bg-[#FDECEA] px-2 text-[10px] font-semibold uppercase tracking-[0.4px] text-[#B42318]"
                          >
                            Action
                          </span>
                        ) : null}
                        {/* Per-card CTA menu (Details / Delete) — same as the design. */}
                        <span onClick={(e) => e.stopPropagation()}>
                          <RowActionMenu
                            open={rowMenuOpen === r.id}
                            onOpenChange={(o) => setRowMenuOpen(o ? r.id : null)}
                            label="Request options"
                            width={170}
                            items={[
                              { label: "Details", onSelect: () => openDetails(r) },
                              // Returned by the TM for correction (or never acted on
                              // yet) — open the editable form.
                              ...(isEditable(r.status)
                                ? [
                                    {
                                      label: r.partnerNote ? "Correct & Resend" : "Edit Request",
                                      onSelect: () => openDetails(r, true),
                                    },
                                  ]
                                : []),
                              // Withdrawable until a truck or driver is on it.
                              ...(isPartnerWithdrawable(r)
                                ? [
                                    {
                                      label: "Cancel Request",
                                      onSelect: () => {
                                        setDeleteError(null);
                                        setDeleteModalOpen(r.id);
                                      },
                                      danger: true,
                                    },
                                  ]
                                : []),
                            ]}
                          />
                        </span>
                      </div>
                    </div>
                    <p className="mb-3 text-[16px] font-semibold text-[#1B2432]">
                      {r.customerConsignee || "—"}
                    </p>
                    {/** Shula: the partner must SEE the request was returned and
                        read the reason — a tooltip chip nobody hovers is how
                        this flow ended up invisible. */}
                    {r.partnerNote ? (
                      <div className="mb-3 rounded-[8px] border border-[#F5B5AA] bg-[#FDECEA] p-3">
                        <p className="text-[10px] font-bold uppercase tracking-[0.4px] text-[#B42318]">
                          {noteKind(r) === "declined"
                            ? "Declined by the Transport Manager"
                            : noteKind(r) === "returned"
                              ? "Returned by the Transport Manager"
                              : "Note from the Transport Manager"}
                        </p>
                        <p className="mt-0.5 line-clamp-2 text-[12.5px] text-[#7A271A]">
                          {r.partnerNote}
                        </p>
                      </div>
                    ) : null}
                    <dl className="grid gap-2 text-[13px]">
                      <div className="grid grid-cols-[100px_1fr] gap-2">
                        <dt className="font-medium text-[#5C6470]">Product</dt>
                        <dd className="font-medium text-[#1B2432]">{r.cargo || "—"}</dd>
                      </div>
                      <div className="grid grid-cols-[100px_1fr] gap-2">
                        <dt className="font-medium text-[#5C6470]">Truck Type</dt>
                        <dd className="font-medium text-[#1B2432]">
                          {displayRequestedTruckType(r) || "—"}
                        </dd>
                      </div>
                      <div className="grid grid-cols-[100px_1fr] gap-2">
                        <dt className="font-medium text-[#5C6470]">Destination</dt>
                        <dd className="font-medium leading-snug text-[#1B2432]">
                          {r.dropoff || "—"}
                        </dd>
                      </div>
                      {/* The ID closes the card, exactly like the table. */}
                      <div className="grid grid-cols-[100px_1fr] gap-2">
                        <dt className="font-medium text-[#5C6470]">ID No:</dt>
                        <dd className="font-semibold text-[#ED351D]">{displayRequestId(r)}</dd>
                      </div>
                    </dl>
                  </div>
                );
              })}
            </div>

            {/* Desktop table — Figma 294:5225 */}
            <div className="hidden w-full rounded-[10px] border border-[#E2E5E9] bg-white px-4 py-5 shadow-[0px_4px_4px_rgba(12,12,13,0.05),0px_16px_32px_rgba(12,12,13,0.1)] lg:block lg:px-5 lg:py-6">
              <div className="w-full overflow-x-auto">
                <table className="w-full min-w-[920px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-[#E2E5E9] text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                      <th className="whitespace-nowrap py-2.5 pr-3 font-semibold">Date</th>
                      <th className="whitespace-nowrap py-2.5 pr-3 font-semibold">Consignee</th>
                      <th className="whitespace-nowrap py-2.5 pr-3 font-semibold">Product</th>
                      <th className="whitespace-nowrap py-2.5 pr-3 font-semibold">Truck Type</th>
                      <th className="whitespace-nowrap py-2.5 pr-3 font-semibold">Destination</th>
                      {/* The ID closes the row — the reference the partner quotes
                          once the request they were looking for is found. */}
                      <th className="whitespace-nowrap py-2.5 pr-3 font-semibold">ID No.</th>
                      <th className="whitespace-nowrap py-2.5 font-semibold">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRequests.map((r) => {
                      const uiStatus = toPartnerUiStatus(r);
                      return (
                        <tr
                          key={r.id}
                          className="cursor-pointer border-b border-[#E2E5E9] last:border-0 hover:bg-[#F8F9FA]"
                          onClick={() => openDetails(r)}
                        >
                          <td className="whitespace-nowrap py-2.5 pr-3 text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                            {formatTripDate(r.scheduledDate)}
                          </td>
                          <td className="max-w-[220px] truncate py-2.5 pr-3 text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                            {r.customerConsignee || "—"}
                          </td>
                          <td className="max-w-[160px] truncate py-2.5 pr-3 text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                            {r.cargo || "—"}
                          </td>
                          <td className="max-w-[140px] truncate py-2.5 pr-3 text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                            {displayRequestedTruckType(r) || "—"}
                          </td>
                          <td className="max-w-[200px] truncate py-2.5 pr-3 text-[14px] capitalize tracking-[0.4px] text-[#5C6470]">
                            {r.dropoff || "—"}
                          </td>
                          <td className="whitespace-nowrap py-2.5 pr-3 text-[14px] font-semibold tracking-[0.4px] text-[#5C6470]">
                            {displayRequestId(r)}
                          </td>
                          <td className="py-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className={cn(
                                  "inline-flex h-[22px] min-w-[68px] items-center justify-center rounded px-3 text-[10px] font-medium",
                                  partnerStatusClass(uiStatus),
                                )}
                              >
                                {uiStatus}
                              </span>
                              {r.partnerNote ? (
                                <span
                                  title={`Transport Manager: ${r.partnerNote}`}
                                  className="inline-flex h-[22px] items-center rounded bg-[#FDECEA] px-2 text-[10px] font-semibold uppercase tracking-[0.4px] text-[#B42318]"
                                >
                                  {noteKind(r) === "declined"
                                    ? "Reason"
                                    : noteKind(r) === "returned"
                                      ? "Action"
                                      : "Note"}
                                </span>
                              ) : null}
                              <RowActionMenu
                                open={rowMenuOpen === r.id}
                                onOpenChange={(o) => setRowMenuOpen(o ? r.id : null)}
                                label="Request options"
                                width={170}
                                items={[
                                  { label: "Details", onSelect: () => openDetails(r) },
                                  // Returned by the TM for correction (or never acted
                                  // on yet) — open the editable form.
                                  ...(isEditable(r.status)
                                    ? [
                                        {
                                          label: r.partnerNote
                                            ? "Correct & Resend"
                                            : "Edit Request",
                                          onSelect: () => openDetails(r, true),
                                        },
                                      ]
                                    : []),
                                  ...(isPartnerWithdrawable(r)
                                    ? [
                                        {
                                          label: "Cancel Request",
                                          onSelect: () => {
                                            setDeleteError(null);
                                            setDeleteModalOpen(r.id);
                                          },
                                          danger: true,
                                        },
                                      ]
                                    : []),
                                ]}
                              />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </main>

      {sortModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="flex w-full max-w-[490px] flex-col items-end gap-[15px] rounded-[10px] bg-white p-5 shadow-[0px_1px_2px_rgba(0,0,0,0.3),0px_2px_6px_2px_rgba(0,0,0,0.15)]">
            <div className="w-full border-b border-[#E2E5E9]">
              <h3 className="h-8 text-[16px] font-semibold tracking-[0.4px] text-[#ED351D]">
                Sort By
              </h3>
            </div>
            <div className="flex w-full flex-col gap-1">
              {sortOptions.map((opt) => (
                <CheckRow
                  key={opt.key}
                  label={opt.label}
                  selected={draftSortKey === opt.key}
                  onSelect={() => setDraftSortKey(opt.key)}
                />
              ))}
            </div>
            <div className="w-full border-b border-[#E2E5E9]">
              <h3 className="h-8 text-[16px] font-semibold tracking-[0.4px] text-[#ED351D]">
                Order By
              </h3>
            </div>
            <div className="flex w-full flex-col gap-[5px]">
              {orderOptions.map((opt) => (
                <CheckRow
                  key={opt.key}
                  label={opt.label}
                  selected={draftSortOrder === opt.key}
                  onSelect={() => setDraftSortOrder(opt.key)}
                />
              ))}
            </div>
            <button
              type="button"
              onClick={saveSort}
              className="flex h-8 w-[119px] items-center justify-center rounded bg-[#ED351D] hover:bg-[#d62e19] px-3 text-[14px] font-medium tracking-[0.4px] text-white"
            >
              Save
            </button>
          </div>
        </div>
      )}

      {deleteModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="flex w-full max-w-[320px] flex-col items-center rounded-lg bg-white p-8 text-center shadow-[0px_1px_2px_rgba(0,0,0,0.3),0px_2px_6px_2px_rgba(0,0,0,0.15)]">
            <div className="mb-4 grid size-[60px] place-items-center rounded-lg border-2 border-[#ED351D]">
              <span className="text-[24px] font-semibold text-[#ED351D]">!</span>
            </div>
            <div className="mb-8 flex max-w-[240px] flex-col items-center gap-2">
              <p className="text-[14px] font-medium text-[#5C6470]">
                Cancel this request? It leaves your list, and the Transport Manager sees it was
                withdrawn by you.
              </p>
              {deleteError ? (
                <p className="text-[12px] font-medium text-[#B42318]">{deleteError}</p>
              ) : null}
            </div>
            <div className="flex w-full justify-center gap-4">
              <button
                type="button"
                onClick={() => {
                  setDeleteModalOpen(null);
                  setDeleteError(null);
                }}
                className="h-10 flex-1 text-[14px] font-medium text-[#ED351D]"
              >
                Keep it
              </button>
              <button
                type="button"
                onClick={() => void handleDelete()}
                className="h-10 flex-1 rounded bg-[#ED351D] hover:bg-[#d62e19] text-[14px] font-medium text-white"
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}
    </PartnerPortalShell>
  );
}
