import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Download,
  MapPin,
  Pencil,
  Share2,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { ExportMenu } from "@/components/fleetopsx/export-menu";
import { PartnerLiveMap } from "@/components/fleetopsx/partner-live-map";
import { PartnerPortalShell } from "@/components/fleetopsx/partner-portal-shell";
import { TripChatPanel } from "@/components/fleetopsx/trip-chat";
import { chatService, CHAT_POLL_MS, type ChatThread } from "@/lib/fleetopsx/chat";
import {
  listCheckpoints,
  normalizeLeg,
  stageDots,
  tripLoadingSites,
  type LocationCheckpoint,
  type TrackingLeg,
} from "@/lib/fleetopsx/tracking-ops";
import {
  loadingSiteChoiceGroups,
  ADD_LOADING_SITE_LABEL,
  isAddingLoadingSite,
  isOtherLoadingSite,
  loadingSiteDraftFor,
  PARTNER_TRUCK_TYPE_OPTIONS,
  resolvePartnerLoadingSite,
  type PartnerLoadingSiteDraft,
} from "@/lib/fleetopsx/partner-request-options";
import { displayRequestId } from "@/lib/fleetopsx/request-id";
import {
  displayCapFromTrip,
  displayPlateFromTrip,
  displayRequestedTruckType,
  humanCode,
  looksLikeUuid,
} from "@/lib/fleetopsx/display-ids";
import { driverService, partnerSiteService, tripService } from "@/lib/fleetopsx/services";
import { expectedReturnAt, formatTripDuration } from "@/lib/fleetopsx/trip-duration";
import {
  downloadTicketJpeg,
  shareTicketJpeg,
  type TicketImageInput,
} from "@/lib/fleetopsx/ticket-image";
import type { Driver, Trip } from "@/lib/fleetopsx/types";
import {
  isPartnerEditableStatus,
  isPartnerWithdrawable,
  toPartnerUiStatus,
  type PartnerUiStatus,
} from "@/lib/fleetopsx/status-buckets";
import { csvCell } from "@/lib/fleetopsx/csv";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/workspace/customer-portal/_auth/$requestId")({
  /**
   * `?edit=1` opens the request straight in the Modify form. The dashboard's
   * "Correct & Resend" action uses it, so a partner who was sent back for
   * correction lands on the editable form instead of reading a read-only page
   * and having to notice the Modify button.
   */
  validateSearch: (search: Record<string, unknown>) => ({
    // Loose on purpose: the router hands `?edit=1` back as the NUMBER 1, so a
    // `=== "1"` test dropped the flag and stripped the query — the "Correct &
    // Resend" action then opened a read-only ticket with the form closed.
    edit: String(search.edit ?? "") === "1" ? ("1" as const) : undefined,
  }),
  component: PartnerRequestDetailsPage,
});

function sitesToDrafts(sites: string[], saved: string[]): PartnerLoadingSiteDraft[] {
  if (sites.length === 0) {
    return [{ id: crypto.randomUUID(), type: "", customValue: "" }];
  }
  return sites.map((site) => loadingSiteDraftFor(site, saved, () => crypto.randomUUID()));
}

/**
 * The partner's word for the request is the SHARED mapper (status-buckets.ts).
 * This page carried its own copy that had no "Assigned" rung, so a trucked-up
 * dispatch read "Seen" here while the partner's own list called it "Assigned".
 */
function partnerStatusClass(status: PartnerUiStatus) {
  switch (status) {
    case "Pending":
      // Amber needs dark text — white on #FC0 was barely legible.
      return "bg-[#FC0] text-[#1B2432]";
    case "Returned":
      // Red outline, not a fill: not dead (Declined) — waiting on the partner.
      return "border border-[#ED351D] bg-[#FDECEA] text-[#B42318]";
    case "Seen":
      return "bg-[#F99E1F] text-white";
    // A truck is committed — the same word the partner's list shows, and the
    // same colour the list gives it.
    case "Assigned":
      return "bg-[#30B0C7] text-white";
    case "Scheduled":
      return "bg-[#0ACF83] text-white";
    case "Declined":
      return "bg-[#ED351D] text-white";
    case "In transit":
      return "bg-[#CB30E0] text-white";
    case "Completed":
      return "bg-[#34C759] text-white";
    case "Deleted":
      // Withdrawn by the partner before approval.
      return "border border-[#C4CAD2] bg-[#F1F2F4] text-[#5C6470]";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/** "seen" = the TM's first approval: acknowledged (orange), not yet approved. */
type PartnerTimelineStep = {
  label: string;
  state: "done" | "current" | "seen" | "pending";
  at?: string;
  /** Tracking stage whose logged locations render as sub-dots under this step. */
  stage?: TrackingLeg;
};

/** "15 Sept 2026 • 06:15" — every step shows its own date AND time. */
function stampLabel(value?: string | null): string | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${date} • ${time}`;
}

/** Partner Request Timeline — Declined stops at Request Declined (not the full dispatch path). */
function partnerRequestTimeline(trip: Trip): PartnerTimelineStep[] {
  const submittedAt = stampLabel(trip.createdAt) ?? stampLabel(trip.scheduledDate);
  const seenAt = stampLabel(trip.approvedAt);
  const assignedAt = stampLabel(trip.assignedAt);
  const approvedAt = stampLabel(trip.dispatchedAt);

  if (trip.status === "Stopped") {
    // The decline stamp is the decline moment (last write). Falling back to the
    // dispatch/seen stamps advertised an approval date on a declined request.
    return [
      { label: "Request Submitted", state: "done", at: submittedAt },
      {
        label: "Request Declined",
        state: "current",
        at: stampLabel(trip.updatedAt) ?? stampLabel(trip.dispatchedAt) ?? seenAt,
      },
    ];
  }

  if (trip.status === "Requested" || trip.status === "Draft") {
    return [
      { label: "Request Submitted", state: "current", at: submittedAt },
      { label: "Request Seen", state: "pending" },
      { label: "Dispatch Created", state: "pending" },
      { label: "Driver Assigned", state: "pending" },
      { label: "Loading", state: "pending", stage: "Loading" },
      { label: "In Transit", state: "pending", stage: "In Transit" },
      { label: "At Destination", state: "pending", stage: "At Destination" },
      { label: "Offloaded", state: "pending", stage: "Offloaded" },
      { label: "Returned", state: "pending" },
    ];
  }

  const hasDriver =
    Boolean(trip.driverId) ||
    Boolean(trip.driverName && trip.driverName !== "Unassigned" && trip.driverName.trim() !== "");

  // Two-step approval: the TM's first approval only marks the request "Seen"
  // (orange). "Scheduled" (green) happens after final approval, when the trip
  // is on the dispatch board.
  // The run is over — including the Transport Manager's two field endings, which
  // close a dispatch exactly like Completed. Before this, a partner whose trip
  // was ended "Returned to Customer" saw a green Completed pill over a timeline
  // still waiting at Loading.
  const closed =
    trip.status === "Completed" ||
    trip.status === "Returned to Customer" ||
    trip.status === "Returned to Fleet Ops";

  const dispatched =
    closed ||
    ["Scheduled", "Loaded", "En Route", "Delayed", "Offloading", "Returning"].includes(trip.status);

  const loading = trip.status === "Loaded" ? "current" : dispatched ? "done" : "pending";
  const inTransit =
    trip.status === "En Route" || trip.status === "Delayed"
      ? "current"
      : closed || ["Offloading", "Returning"].includes(trip.status)
        ? "done"
        : "pending";
  const atDestination =
    trip.status === "Offloading"
      ? "current"
      : closed || trip.status === "Returning"
        ? "done"
        : "pending";
  // RETURN IS THE GATE'S WORD (21 Oct 2026): the partner timeline used to show
  // "Returned" as current whenever Tracking flipped the truck to Returning —
  // which read as the truck home while it was still on the road. From here the
  // road ends at Offloaded; "Returned" is done only when the dispatch is
  // Completed — closed by Security's gate with the truck physically in the yard.
  const offloaded = closed ? "done" : trip.status === "Offloading" ? "current" : "pending";
  const returned = closed ? "done" : "pending";

  const steps: PartnerTimelineStep[] = [
    { label: "Request Submitted", state: "done", at: submittedAt },
    dispatched
      ? { label: "Request Scheduled", state: "done", at: approvedAt ?? seenAt }
      : { label: "Request Seen", state: seenAt ? "seen" : "current", at: seenAt },
    {
      label: "Dispatch Created",
      state: hasDriver || dispatched ? "done" : "current",
      at: hasDriver || dispatched ? (assignedAt ?? approvedAt) : undefined,
    },
    {
      label: "Driver Assigned",
      state: dispatched ? "done" : hasDriver ? "current" : "pending",
      at: hasDriver ? (assignedAt ?? approvedAt) : undefined,
    },
    { label: "Loading", state: loading, stage: "Loading" },
    { label: "In Transit", state: inTransit, stage: "In Transit" },
    { label: "At Destination", state: atDestination, stage: "At Destination" },
    { label: "Offloaded", state: offloaded, stage: "Offloaded" },
    { label: "Returned", state: returned },
  ];
  return steps;
}

function ReadonlyField({ label, value }: { label: string; value?: string | null }) {
  return (
    <div className="flex w-full min-w-0 flex-col gap-1.5">
      <span className="text-[14px] font-medium leading-[14px] tracking-[0.4px] text-[#141A1F]">
        {label}
      </span>
      <div className="flex min-h-10 w-full items-center rounded border border-[#E2E5E9] bg-[rgba(226,229,233,0.5)] px-3 text-[14px] tracking-[0.4px] text-[#5C6470] shadow-[0px_4px_10px_rgba(0,0,0,0.05)]">
        {value?.trim() ? value : "—"}
      </div>
    </div>
  );
}

/** Figma 356:9825 — each detail section ends with a ghost Cancel + solid red Delete Request. */
function SectionActions({ onDelete }: { onDelete: () => void }) {
  return (
    <div className="flex w-full items-center justify-end gap-[30px] border-t border-[#E2E5E9] pt-4">
      <button
        type="button"
        onClick={() => window.history.back()}
        className="flex h-10 w-[149px] items-center justify-center rounded px-3 text-[14px] font-medium tracking-[0.4px] text-[#ED351D]"
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={onDelete}
        className="flex h-10 w-[132px] items-center justify-center rounded bg-[#ED351D] hover:bg-[#d62e19] px-3 text-[14px] font-medium tracking-[0.4px] text-white"
      >
        Cancel Request
      </button>
    </div>
  );
}

function PartnerRequestDetailsPage() {
  const { requestId } = Route.useParams();
  const navigate = useNavigate();
  const [trip, setTrip] = useState<Trip | null>(null);
  const [driverPhone, setDriverPhone] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [modifyOpen, setModifyOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draftCustomer, setDraftCustomer] = useState("");
  const [draftProduct, setDraftProduct] = useState("");
  const [draftTruckType, setDraftTruckType] = useState("");
  const [draftDestination, setDraftDestination] = useState("");
  // Optional street address at the destination.
  const [draftAddress, setDraftAddress] = useState("");
  const [draftSites, setDraftSites] = useState<PartnerLoadingSiteDraft[]>([
    { id: "initial", type: "", customValue: "" },
  ]);
  // This partner company's own sites — the only ones offered here.
  const [savedSites, setSavedSites] = useState<string[]>([]);

  useEffect(() => {
    void partnerSiteService
      .list()
      .then(setSavedSites)
      .catch(() => setSavedSites([]));
  }, []);
  const [truckDropdownOpen, setTruckDropdownOpen] = useState(false);
  const [siteDropdownIndex, setSiteDropdownIndex] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    try {
      const raw = sessionStorage.getItem(`fleetopsx_partner_trip_${requestId}`);
      if (raw) {
        const cached = JSON.parse(raw) as Trip;
        if (cached?.id === requestId) {
          setTrip(cached);
          setLoading(false);
        }
      }
    } catch {
      /* ignore */
    }

    const load = async () => {
      try {
        const t = await tripService.get(requestId);
        if (!cancelled) {
          setTrip(t);
          if (t) {
            try {
              sessionStorage.setItem(`fleetopsx_partner_trip_${t.id}`, JSON.stringify(t));
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* keep cached trip if any */
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    const timeout = window.setTimeout(() => {
      if (!cancelled) setLoading(false);
    }, 6000);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [requestId]);

  // Driver phone: resolve by ID when present, else by NAME from the directory
  // (FO assignment stores driverName only — the phone always lives on the
  // driver row, so matching by name recovers it end-to-end).
  useEffect(() => {
    let cancelled = false;
    const assignedName =
      trip?.driverName && trip.driverName !== "Unassigned" ? trip.driverName.trim() : "";
    if (!trip?.driverId && !assignedName) {
      setDriverPhone("");
      return;
    }
    void driverService
      .list()
      .then((drivers: Driver[]) => {
        if (cancelled) return;
        const found = trip?.driverId
          ? drivers.find((d) => d.id === trip.driverId)
          : drivers.find((d) => d.name.trim().toLowerCase() === assignedName.toLowerCase());
        setDriverPhone(found?.phone?.trim() || "");
      })
      .catch(() => {
        if (!cancelled) setDriverPhone("");
      });
    return () => {
      cancelled = true;
    };
  }, [trip?.driverId, trip?.driverName]);

  // Tracking Ops checkpoints — polled so Tracking's manual logs appear here live.
  const [checkpoints, setCheckpoints] = useState<LocationCheckpoint[]>([]);
  useEffect(() => {
    if (!trip?.id) return;
    let cancelled = false;
    const load = () => {
      void listCheckpoints(trip.id)
        .then((rows) => {
          if (!cancelled) setCheckpoints(rows);
        })
        .catch(() => {});
    };
    load();
    const id = window.setInterval(load, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [trip?.id]);

  // EVERY conversation this partner holds on THIS dispatch — one thread per
  // member of staff (P2P, 17 Nov 2026: a dispatch is no longer one room that
  // every seat types into). The page used to keep only the thread with the
  // newest word, which silently hid every other thread a colleague had opened.
  // All of them are kept now, the newest opens first, and the partner can pick
  // any of the others from the list above the panel.
  const [chatThreads, setChatThreads] = useState<ChatThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  // The poll must not reset the partner's choice on every tick, so the current
  // selection is read from a ref rather than from the effect's closure.
  const activeThreadRef = useRef<string | null>(null);
  useEffect(() => {
    activeThreadRef.current = activeThreadId;
  }, [activeThreadId]);

  const markThreadRead = (thread: ChatThread) => {
    if (!thread.unread) return;
    void chatService.markRead(thread.id).catch(() => {});
    setChatThreads((prev) => prev.map((t) => (t.id === thread.id ? { ...t, unread: 0 } : t)));
    window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
  };

  useEffect(() => {
    if (!trip?.id) return;
    let cancelled = false;
    const load = () => {
      void chatService
        .list()
        .then((threads) => {
          if (cancelled) return;
          const mine = threads
            .filter((t) => t.tripId === trip.id)
            .sort((a, b) => String(b.lastAt ?? "").localeCompare(String(a.lastAt ?? "")))
            .map((t) => ({ ...t, trip, name: t.name }));
          setChatThreads(mine);
          const keep = activeThreadRef.current;
          const active = mine.find((t) => t.id === keep) ?? mine[0] ?? null;
          setActiveThreadId(active?.id ?? null);
          // Reading is per person and per thread: only the one on screen clears.
          if (active?.unread) {
            void chatService.markRead(active.id).catch(() => {});
            window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
          }
        })
        .catch(() => {});
    };
    load();
    const id = window.setInterval(load, CHAT_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [trip?.id]);

  const chatThread = useMemo(
    () => chatThreads.find((t) => t.id === activeThreadId) ?? chatThreads[0] ?? null,
    [chatThreads, activeThreadId],
  );

  // Loading sites the request was raised with — the Loading step breaks down
  // per site for multiple-loading requests, not just as free-form checkpoints.
  const loadingSites = useMemo(() => (trip ? tripLoadingSites(trip) : []), [trip]);

  /**
   * WHAT THE LOCATION PICKER OFFERS.
   *
   * The yards this request already names come FIRST, so a correction can always
   * see — and keep or move — the location the request was raised with, even
   * when that yard is not one of the company's saved sites. The picker used to
   * list only the named ports and the saved sites, so a partner editing a
   * request raised against a one-off yard could not find that yard again.
   */
  const sitePickerGroups = useMemo(() => {
    const named = new Set(
      loadingSiteChoiceGroups(savedSites)
        .flatMap((g) => g.options)
        .map((s) => s.trim().toLowerCase()),
    );
    const onRequest = loadingSites.filter((s) => s.trim() && !named.has(s.trim().toLowerCase()));
    return [
      ...(onRequest.length ? [{ heading: "On this request", options: onRequest }] : []),
      ...loadingSiteChoiceGroups(savedSites),
      { heading: "Add a new site", options: [ADD_LOADING_SITE_LABEL] },
    ];
  }, [loadingSites, savedSites]);

  /**
   * Timeline = what the Tracking team has actually logged, with the trip status
   * ladder filling in the gaps. A stage with a checkpoint is no longer "ahead of
   * us", even when the status hasn't advanced yet — that mismatch is why logged
   * stages used to render as empty circles.
   */
  const timeline = useMemo(() => {
    if (!trip) return [];
    const base = partnerRequestTimeline(trip);
    const loggedAt = new Map<TrackingLeg, number>();
    for (const cp of checkpoints) {
      const stage = normalizeLeg(cp.leg);
      const t = new Date(cp.at).getTime();
      if (!Number.isNaN(t) && t > (loggedAt.get(stage) ?? -Infinity)) loggedAt.set(stage, t);
    }
    if (loggedAt.size === 0) return base;

    const settled = trip.status === "Completed";
    const latest = [...loggedAt.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    return base.map((step) => {
      if (!step.stage) return step;
      const logged = loggedAt.has(step.stage);
      if (!logged) return step;
      if (settled) return { ...step, state: "done" as const };
      if (step.stage === latest && step.state === "pending")
        return { ...step, state: "current" as const };
      if (step.state === "pending") return { ...step, state: "done" as const };
      return step;
    });
  }, [trip, checkpoints]);
  const uiStatus = trip ? toPartnerUiStatus(trip) : "Pending";
  const truckParts = (trip?.truckReg || "")
    .split(" / ")
    .map((p) => p.trim())
    .filter(Boolean);
  // Head = PLATE only (truckReg is "PLATE / TAILCODE" — never show the tail code
  // in the head row). Tail = its type, with its code as the serial.
  const truckHead =
    truckParts[0] && truckParts[0] !== "TBD" && !looksLikeUuid(truckParts[0])
      ? truckParts[0]
      : trip
        ? displayPlateFromTrip(trip) || "—"
        : "—";
  // Cap and plate are one husband-and-wife unit — show them side by side.
  const capPlate =
    [trip ? displayCapFromTrip(trip) : "", truckHead].filter(Boolean).join(" · ") || truckHead;
  const truckTail = trip?.tailType || truckParts[1] || "—";
  /** What the partner asked for — distinct from the tail that was fitted. */
  const requestedTruckType = trip ? displayRequestedTruckType(trip) : "";
  const serial = humanCode(trip?.tailNumber) || "—";
  const hasAssignment = Boolean(
    trip &&
    (trip.driverId ||
      (trip.driverName && trip.driverName !== "Unassigned") ||
      trip.truckReg ||
      trip.headId),
  );
  // Live map shows as soon as a truck/driver is assigned — not only once moving.
  // A dispatch the Transport Manager sent back is being reworked — the rejected
  // truck/driver must not be presented to the partner as their assignment.
  const sentBackForCorrection = Boolean(trip?.sendBackReason);
  const showLiveMap =
    !sentBackForCorrection &&
    (uiStatus === "In transit" || uiStatus === "Completed" || hasAssignment);
  const canConfirmArrival = trip
    ? ["En Route", "Loaded", "Scheduled", "Delayed"].includes(trip.status)
    : false;
  // Withdrawable until a truck or driver is on the request — one shared rule
  // with the dashboard and the server, so this page cannot offer a button the
  // API refuses (it used to be stricter than the dashboard and hid Cancel on a
  // Seen request that the server would still have accepted).
  const canDelete = trip ? isPartnerWithdrawable(trip) : false;
  /**
   * A partner owns the request UNTIL THE TRUCK IS ON THE ROAD.
   *
   * This offered Modify only while the request was Requested/Awaiting Approval,
   * so the moment the Transport Manager approved or scheduled it the customer
   * lost the ability to correct a location or a destination — even though the
   * server already accepted those edits and reopened the request for approval.
   * Everything up to (not including) transit is still theirs to correct.
   */
  const canModify = isPartnerEditableStatus(trip?.status);

  const openModifyModal = () => {
    if (!trip) return;
    setDraftCustomer(trip.customerConsignee || "");
    setDraftProduct(trip.cargo || "");
    setDraftTruckType(displayRequestedTruckType(trip));
    setDraftDestination(trip.dropoff || "");
    setDraftAddress(trip.dropoffAddress || "");
    setDraftSites(sitesToDrafts(tripLoadingSites(trip), savedSites));
    setTruckDropdownOpen(false);
    setSiteDropdownIndex(null);
    setModifyOpen(true);
  };

  const closeModifyModal = () => {
    setModifyOpen(false);
    setTruckDropdownOpen(false);
    setSiteDropdownIndex(null);
  };

  // Landed here from "Correct & Resend" — open the editable form immediately,
  // but only once, and only while the request is genuinely still editable.
  const autoEditDone = useRef(false);
  const search = Route.useSearch();
  useEffect(() => {
    if (autoEditDone.current || !trip) return;
    let askedToEdit = search.edit === "1";
    // The dashboard also leaves the request in sessionStorage with an "open the
    // form" mark — that is the route the "Edit Request"/"Correct & Resend"
    // actions actually travel by.
    try {
      const key = `fleetopsx_partner_edit_${trip.id}`;
      if (sessionStorage.getItem(key) === "1") {
        askedToEdit = true;
        sessionStorage.removeItem(key);
      }
    } catch {
      /* ignore quota */
    }
    if (!askedToEdit) return;
    if (!isPartnerEditableStatus(trip.status)) return;
    autoEditDone.current = true;
    openModifyModal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.edit, trip]);

  const saveModify = async () => {
    if (!trip) return;
    const sites = draftSites.map(resolvePartnerLoadingSite).filter(Boolean);
    // "Others" is an escape hatch, never a location: a row picked as Others must
    // carry the yard it stands for before the request can be re-sent.
    if (draftSites.some((s) => isOtherLoadingSite(s.type) && !s.customValue.trim())) {
      toast.error("Write the loading yard under Others — where the truck actually loads.");
      return;
    }
    // An "Add your loading site" row must carry the yard it adds.
    if (draftSites.some((s) => isAddingLoadingSite(s.type) && !s.customValue.trim())) {
      toast.error("Write the name of the site you are adding.");
      return;
    }
    const unique = new Set(sites.map((s) => s.toLowerCase()));
    if (sites.length > 0 && unique.size !== sites.length) {
      toast.error("Each loading site can only be selected once");
      return;
    }
    if (sites.length === 0) {
      toast.error("Add at least one loading site");
      return;
    }
    if (!draftTruckType.trim()) {
      toast.error("Select a truck type");
      return;
    }
    setSaving(true);
    try {
      const updated = await tripService.updateTrip(trip.id, {
        customerConsignee: draftCustomer.trim(),
        cargo: draftProduct.trim(),
        // The REQUEST's truck type — never `tailType`, which belongs to the
        // tail Fleet Ops assigned (a partner edit must not touch that).
        requestedTruckType: draftTruckType.trim(),
        dropoff: draftDestination.trim(),
        dropoffAddress: draftAddress.trim(),
        pickup: sites[0] || trip.pickup,
        loadingSite: sites,
        // The correction answers the Transport Manager's note — clear it so the
        // "Action" flag does not outlive the fix.
        partnerNote: null,
      });
      setTrip(updated);
      try {
        sessionStorage.setItem(`fleetopsx_partner_trip_${updated.id}`, JSON.stringify(updated));
      } catch {
        /* ignore */
      }
      // Yards typed under "Add your loading site" join the company's own saved
      // list, so the correction teaches the company's next request the yard too.
      const addedNames = draftSites
        .filter((s) => isAddingLoadingSite(s.type) && s.customValue.trim())
        .map((s) => s.customValue.trim());
      const novel = addedNames.filter((n) => !savedSites.some((k) => k.toLowerCase() === n.toLowerCase()));
      if (novel.length) {
        await Promise.all(
          novel.map((n) =>
            partnerSiteService.add(n, trip.customer).catch(() => null),
          ),
        );
      }
      closeModifyModal();
      toast.success("Request updated");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update request");
    } finally {
      setSaving(false);
    }
  };

  /**
   * Everything the printed / shared ticket carries. Assembled in ONE place so
   * the image, and anything added later, cannot drift from what the page shows.
   */
  const buildTicketImageInput = (source: Trip): TicketImageInput => ({
    ticketId: displayRequestId(source),
    status: uiStatus === "In transit" ? "In Transit" : uiStatus,
    customerName: source.customerConsignee || "—",
    product: source.cargo || "—",
    truckType: displayRequestedTruckType(source) || "—",
    destination: source.dropoff || "—",
    destinationAddress: source.dropoffAddress || undefined,
    loadingSites: tripLoadingSites(source),
    driverName:
      source.driverName && source.driverName !== "Unassigned" ? source.driverName : undefined,
    driverPhone: driverPhone || undefined,
    truckHead: capPlate,
    truckTail: truckTail !== "—" ? truckTail : undefined,
    serial: serial !== "—" ? serial : undefined,
    tripDuration: formatTripDuration(source.estimatedDays) || undefined,
    expectedReturn: expectedReturnAt(source)
      ? stampLabel(expectedReturnAt(source)!.toISOString())
      : undefined,
    dispatchedDate: stampLabel(source.startTime) ?? stampLabel(source.dispatchedAt),
    timeline: timeline.map((step) => ({ label: step.label, date: step.at, state: step.state })),
  });

  const handleSaveImage = async () => {
    if (!trip) return;
    try {
      await downloadTicketJpeg(buildTicketImageInput(trip));
      toast.success("Ticket image saved — attach it to your WhatsApp message or email.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create the ticket image.");
    }
  };

  const handleShareImage = async () => {
    if (!trip) return;
    try {
      const outcome = await shareTicketJpeg(buildTicketImageInput(trip));
      toast.success(
        outcome === "shared"
          ? "Ticket shared."
          : "Ticket image downloaded — attach it in WhatsApp to send.",
      );
    } catch (err) {
      // A cancelled share sheet is not a failure worth shouting about.
      if (err instanceof Error && err.name === "AbortError") return;
      toast.error(err instanceof Error ? err.message : "Could not share the ticket.");
    }
  };

  const ticketExport = () => {
    if (!trip) return { csv: "", base: "ticket" };
    const rows = [
      ["Ticket", displayRequestId(trip)],
      ["Status", uiStatus],
      ["Customer Name", trip.customerConsignee || ""],
      ["Product", trip.cargo],
      ["Truck Type", requestedTruckType],
      ["Destination", trip.dropoff],
      ["Destination Address", trip.dropoffAddress || ""],
      ...loadingSites.map((site, i) => [`Loading Site ${i + 1}`, site]),
      ["Driver", trip.driverName || ""],
      ["Truck Head (Cap Number / Plate)", capPlate],
    ];
    const csv = rows.map((r) => r.map((c) => csvCell(c)).join(",")).join("\n");
    return { csv, base: displayRequestId(trip) };
  };

  const handleDelete = async () => {
    if (!trip) return;
    try {
      await tripService.delete(trip.id);
      toast.success("Request deleted");
      navigate({ to: "/workspace/customer-portal/dashboard" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete request");
    }
  };

  const handleConfirmArrival = async () => {
    if (!trip) return;
    setConfirming(true);
    try {
      const updated = await tripService.updateTrip(trip.id, { status: "Offloading" });
      setTrip(updated);
      toast.success("Arrival confirmed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to confirm arrival");
    } finally {
      setConfirming(false);
    }
  };

  const inputClass =
    "flex h-10 w-full items-center rounded border border-[#E2E5E9] bg-white px-3 text-[14px] tracking-[0.4px] text-[#1B2432] shadow-[0px_4px_10px_rgba(0,0,0,0.05)] outline-none focus:border-[#1B2432]";

  return (
    <PartnerPortalShell>
      {loading ? (
        <div className="p-8">
          <FigmaLoadingState label="Loading request…" />
        </div>
      ) : !trip ? (
        <div className="p-8">
          <FigmaEmptyState
            title="Request not found"
            body="We couldn't find this request. It may have been removed or the link is incorrect."
          />
          <Link
            to="/workspace/customer-portal/dashboard"
            className="mt-4 inline-flex text-[14px] font-medium text-[#ED351D]"
          >
            Back to Dashboard
          </Link>
        </div>
      ) : (
        <main className="box-border flex w-full min-w-0 max-w-none flex-col gap-5 p-4 md:gap-5 md:p-[30px]">
          <Link
            to="/workspace/customer-portal/dashboard"
            className="inline-flex items-center gap-2 text-[16px] tracking-[0.4px] text-[#5C6470]"
          >
            <ArrowLeft className="size-6" strokeWidth={1.75} />
            Back to Dashboard
          </Link>

          <div className="flex w-full flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">
              Ticket {displayRequestId(trip)}
            </h2>
            <div className="flex flex-wrap items-center gap-3 sm:gap-[30px]">
              {canModify ? (
                <button
                  type="button"
                  onClick={openModifyModal}
                  className="flex h-8 items-center gap-[5px] rounded bg-[#1B2432] px-[7px] py-[5px] text-[14px] font-medium tracking-[0.4px] text-white lg:bg-transparent lg:text-[#1B2432]"
                >
                  <Pencil className="size-[16px]" />
                  Modify
                </button>
              ) : null}
              <ExportMenu
                csv={() => ticketExport().csv}
                rows={trip ? 1 : 0}
                title={`Ticket ${trip ? displayRequestId(trip) : ""}`}
                fileNameBase={ticketExport().base}
              />
              {/* The partner raises a WP from this document — a JPEG is what
                  travels in WhatsApp, so the whole ticket is drawn as one. */}
              <button
                type="button"
                onClick={() => void handleSaveImage()}
                className="flex h-8 items-center gap-[5px] rounded bg-[#1B2432] px-[7px] py-[5px] text-[14px] font-medium tracking-[0.4px] text-white"
              >
                <Download className="size-[18px]" />
                Save as Image
              </button>
              <button
                type="button"
                onClick={() => void handleShareImage()}
                className="flex h-8 items-center gap-[5px] rounded bg-[#1B2432] px-[7px] py-[5px] text-[14px] font-medium tracking-[0.4px] text-white"
              >
                <Share2 className="size-[18px]" />
                Share
              </button>
              {canDelete ? (
                <button
                  type="button"
                  onClick={() => setDeleteOpen(true)}
                  className="grid size-8 place-items-center rounded"
                  aria-label="Cancel request"
                >
                  <Trash2 className="size-[22px] text-[#ED351D]" />
                </button>
              ) : null}
            </div>
          </div>

          {/* The Transport Manager returned this request for correction — say so
              up front, and say why, before the partner reads anything else. */}
          {trip.partnerNote ? (
            <div className="w-full rounded-[10px] border border-[#F5B5AA] bg-[#FDECEA] p-4">
              <p className="text-[12px] font-bold uppercase tracking-[0.4px] text-[#B42318]">
                Action required — returned by the Transport Manager
              </p>
              <p className="mt-1 text-[14px] text-[#7A271A]">{trip.partnerNote}</p>
              <p className="mt-1 text-[12px] text-[#7A271A]/80">
                Correct the details below and save — this stays the same request, nothing has to be
                raised again.
              </p>
            </div>
          ) : null}

          <div className="grid w-full min-w-0 gap-5 lg:grid-cols-2 lg:gap-[35px]">
            {/* Request Details — Figma 356:9825 */}
            <section className="w-full min-w-0 rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_4px_rgba(12,12,13,0.05),0px_16px_16px_rgba(12,12,13,0.1)]">
              <div className="mb-4 flex w-full items-center justify-between border-b border-[#E2E5E9] py-2">
                <h3 className="text-[20px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  Request Details
                </h3>
                <span
                  className={cn(
                    "inline-flex h-[22px] min-w-[77px] items-center justify-center rounded px-3 text-[12px]",
                    partnerStatusClass(uiStatus),
                  )}
                >
                  {uiStatus === "In transit" ? "In Transit" : uiStatus}
                </span>
              </div>
              <div className="flex flex-col gap-5">
                <ReadonlyField label="Customer Name" value={trip.customerConsignee} />
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 sm:gap-5">
                  <ReadonlyField label="Product" value={trip.cargo} />
                  <ReadonlyField label="Truck Type" value={requestedTruckType} />
                </div>
                <ReadonlyField label="Destination" value={trip.dropoff} />
                <ReadonlyField
                  label="Destination Address"
                  value={trip.dropoffAddress?.trim() ? trip.dropoffAddress : "Not provided yet"}
                />
                {/* One label, then each site in its own field (stacked) */}
                <div className="flex w-full min-w-0 flex-col gap-1.5">
                  <span className="text-[14px] font-medium leading-[14px] tracking-[0.4px] text-[#141A1F]">
                    Loading Site(s)
                  </span>
                  <div className="flex flex-col gap-1.5">
                    {(loadingSites.length > 0 ? loadingSites : ["—"]).map((site, index) => (
                      <div
                        key={`${site}-${index}`}
                        className="flex min-h-10 w-full items-center rounded border border-[#E2E5E9] bg-[rgba(226,229,233,0.5)] px-3 text-[14px] tracking-[0.4px] text-[#5C6470] shadow-[0px_4px_10px_rgba(0,0,0,0.05)]"
                      >
                        {site}
                      </div>
                    ))}
                  </div>
                </div>
                {canDelete ? <SectionActions onDelete={() => setDeleteOpen(true)} /> : null}
              </div>
            </section>

            {/* Real-Time Tracking — Figma `356:9890` / pending `356:9825` */}
            <section className="flex w-full min-w-0 flex-col overflow-hidden rounded-[10px] border border-white bg-white shadow-[0px_4px_4px_rgba(12,12,13,0.05),0px_16px_16px_rgba(12,12,13,0.1)]">
              <div className="border-b border-[#5C6470]/40 px-5 py-2.5">
                <h3 className="text-[18px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432]">
                  Real-Time Tracking
                </h3>
              </div>
              <div
                className={cn(
                  "relative flex min-h-[280px] flex-1 items-center justify-center sm:min-h-[419px]",
                  showLiveMap ? "bg-[#E8ECF0]" : "bg-white",
                )}
              >
                {showLiveMap ? (
                  <PartnerLiveMap trip={trip} checkpoints={checkpoints} />
                ) : (
                  <div className="relative z-[1] flex w-full max-w-[355px] flex-col items-center justify-center gap-[15px] px-6 text-center">
                    <p className="text-[14px] font-medium leading-[17.5px] tracking-[0.4px] text-[#5C6470]">
                      Awaiting Assignment
                    </p>
                    <p className="text-[10px] font-medium leading-normal text-[rgba(92,100,112,0.3)]">
                      Live tracking will begin once a truck has been assigned and the request is
                      approved.
                    </p>
                  </div>
                )}
              </div>
              <div className="h-12 shrink-0 border-t border-[#5C6470]/40 px-5" />
              {canDelete ? (
                <div className="flex w-full items-center justify-end gap-[30px] px-5 pb-5">
                  <SectionActions onDelete={() => setDeleteOpen(true)} />
                </div>
              ) : null}
            </section>

            {/* Assignment Details */}
            <section className="w-full min-w-0 rounded-[10px] border border-[#E2E5E9] bg-white px-5 py-[15px] shadow-[0px_4px_4px_rgba(12,12,13,0.05),0px_16px_16px_rgba(12,12,13,0.1)]">
              <div className="mb-4 w-full border-b border-[#E2E5E9] py-2">
                <h3 className="text-[20px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  Assignment Details
                </h3>
              </div>
              {trip.status === "Requested" ||
              trip.status === "Awaiting Approval" ||
              sentBackForCorrection ||
              trip.status === "Stopped" ||
              (!trip.driverId && (!trip.driverName || trip.driverName === "Unassigned")) ? (
                <div className="px-4 py-10 text-center text-[14px] font-normal italic tracking-[0.4px] text-[#5C6470]">
                  {sentBackForCorrection
                    ? "With Fleet Operations for correction — a new truck and driver will be assigned."
                    : trip.status === "Requested"
                      ? "Awaiting Transport Manager approval and assignment."
                      : "Scheduled — awaiting fleet assignment of driver and truck."}
                </div>
              ) : (
                <div className="flex flex-col gap-5">
                  <ReadonlyField
                    label="Driver Name"
                    value={
                      trip.driverName && trip.driverName !== "Unassigned" ? trip.driverName : "—"
                    }
                  />
                  <ReadonlyField label="Driver Phone Number" value={driverPhone || "—"} />
                  <ReadonlyField label="Truck Head (Cap Number / Plate)" value={capPlate} />
                  <ReadonlyField label="Truck Tail (Type)" value={truckTail} />
                  <ReadonlyField label="Serial Number" value={serial} />
                  {/* The TM's promise, handed back to the customer: how long the
                      truck was booked for and when the cargo is expected back. */}
                  {trip.estimatedDays ? (
                    <>
                      <ReadonlyField
                        label="Trip Duration"
                        value={formatTripDuration(trip.estimatedDays)}
                      />
                      <ReadonlyField
                        label="Expected Return"
                        value={
                          expectedReturnAt(trip)
                            ? stampLabel(expectedReturnAt(trip)!.toISOString()) || "—"
                            : "—"
                        }
                      />
                    </>
                  ) : null}
                </div>
              )}
              {canDelete ? <SectionActions onDelete={() => setDeleteOpen(true)} /> : null}
            </section>

            {/* Request Timeline */}
            <section className="w-full min-w-0 rounded-[10px] border border-[#E2E5E9] bg-white px-5 py-2.5 shadow-[0px_4px_4px_rgba(12,12,13,0.05),0px_16px_16px_rgba(12,12,13,0.1)] sm:px-[30px]">
              <div className="mb-5 w-full border-b border-[#E2E5E9] py-2">
                <h3 className="text-[20px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  Request Timeline
                </h3>
              </div>
              <div className="relative flex flex-col gap-5 pb-4">
                <div className="absolute bottom-6 left-[9px] top-2 w-px bg-[#E2E5E9]" />
                {timeline.map((step) => {
                  const done = step.state === "done";
                  const current = step.state === "current";
                  const seen = step.state === "seen";
                  // Green = completed / in progress, ORANGE = first approval only
                  // ("Seen"), red only on decline, grey for what's still ahead.
                  const dotClass =
                    uiStatus === "Declined" && current
                      ? "bg-[#ED351D]"
                      : seen
                        ? "bg-[#F99E1F]"
                        : done || (current && uiStatus !== "Declined")
                          ? "bg-[#0ACF83]"
                          : "bg-[#D1D5DB]";
                  const labelClass =
                    uiStatus === "Declined" && current
                      ? "text-[#ED351D]"
                      : seen
                        ? "text-[#F99E1F]"
                        : done || (current && uiStatus !== "Declined")
                          ? "text-[#1B2432]"
                          : "text-[#5C6470]";
                  const isDestination = step.label === "At Destination";
                  // Sub-dots for this step. Loading breaks down PER REQUESTED SITE
                  // (a multiple-loading request lists every site, outstanding ones
                  // included); other stages are the locations Tracking logged.
                  const dots = step.stage ? stageDots(step.stage, loadingSites, checkpoints) : [];
                  const loggedDots = dots.filter((d) => d.logged);
                  const latestDotKey = loggedDots[0]?.key;
                  const siteTotal = step.stage === "Loading" ? loadingSites.length : 0;
                  // Every step shows a timestamp: lifecycle stamps for the early
                  // steps, the newest logged checkpoint for each tracking stage.
                  const stepStamp = loggedDots[0] ? stampLabel(loggedDots[0].at) : step.at;
                  return (
                    <div key={step.label} className="relative flex items-start gap-[50px]">
                      <div
                        className={cn(
                          "relative z-[1] mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full",
                          dotClass,
                        )}
                      >
                        {done || current || seen ? (
                          <Check className="size-2.5 text-white" strokeWidth={3} />
                        ) : null}
                      </div>
                      <div className="flex min-w-0 flex-1 flex-col gap-[5px]">
                        <div className="flex flex-wrap items-center gap-3">
                          <p className={cn("text-[14px] font-normal tracking-[0.4px]", labelClass)}>
                            {step.label}
                          </p>
                          {isDestination && canConfirmArrival ? (
                            <button
                              type="button"
                              disabled={confirming}
                              onClick={() => void handleConfirmArrival()}
                              className="h-8 rounded bg-[#1B2432] px-3 text-[12px] font-medium text-white disabled:opacity-60"
                            >
                              {confirming ? "Confirming…" : "Confirm Arrival"}
                            </button>
                          ) : null}
                        </div>
                        {stepStamp ? (
                          <p className="text-[10px] font-normal text-[rgba(92,100,112,0.6)]">
                            {stepStamp}
                          </p>
                        ) : null}
                        {siteTotal > 0 ? (
                          <p className="text-[10px] font-medium text-[#5C6470]">
                            {loggedDots.length} of {siteTotal} site{siteTotal === 1 ? "" : "s"}{" "}
                            loaded
                          </p>
                        ) : null}
                        {dots.length > 0 && (
                          <div className="relative mt-1 flex flex-col gap-2 pl-1">
                            {dots.map((cp, i) => (
                              <div key={cp.key || i} className="flex items-center gap-2.5">
                                {cp.logged ? (
                                  <span
                                    className={cn(
                                      "size-2 shrink-0 rounded-full",
                                      i === 0 ? "bg-[#0ACF83]" : "bg-[#0ACF83]/45",
                                    )}
                                  />
                                ) : (
                                  <span
                                    className="size-2 shrink-0 rounded-full border border-[#C6CAD1] bg-transparent"
                                    title="Not logged yet"
                                  />
                                )}
                                <span
                                  className={cn(
                                    "text-[11px] font-medium tracking-[0.4px]",
                                    cp.logged ? "text-[#344256]" : "text-[#8E95A1]",
                                  )}
                                >
                                  {cp.label}
                                </span>
                                {!cp.logged ? (
                                  <span className="text-[10px] font-medium text-[#8E95A1]">
                                    awaiting log
                                  </span>
                                ) : null}
                                {cp.at ? (
                                  <span className="text-[10px] text-[rgba(92,100,112,0.6)]">
                                    {new Date(cp.at).toLocaleString("en-GB", {
                                      day: "numeric",
                                      month: "short",
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                ) : null}
                                {/* Same author the TM's board and history show,
                                    read from the checkpoint's own loggedBy. */}
                                {cp.logged && cp.by ? (
                                  <span className="text-[10px] text-[rgba(92,100,112,0.6)]">
                                    logged by {cp.by}
                                  </span>
                                ) : null}
                                {cp.logged && cp.key === latestDotKey ? (
                                  <span className="rounded bg-[#0ACF83]/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.4px] text-[#0ACF83]">
                                    Latest
                                  </span>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {canDelete ? <SectionActions onDelete={() => setDeleteOpen(true)} /> : null}
            </section>

            {/* Messages — the SAME operations thread the internal departments
                write in, not a separate customer-support inbox. */}
            {chatThread ? (
              <section className="flex w-full min-w-0 flex-col overflow-hidden rounded-[10px] border border-white bg-white shadow-[0px_4px_4px_rgba(12,12,13,0.05),0px_16px_16px_rgba(12,12,13,0.1)]">
                <div className="w-full border-b border-[#E2E5E9] px-5 py-2.5 sm:px-[30px]">
                  <h3 className="text-[20px] font-semibold tracking-[0.4px] text-[#1B2432]">
                    Messages
                  </h3>
                  <p className="text-[12px] tracking-[0.4px] text-[#5C6470]">
                    Talk to the Transport Manager, Fleet Operations and Tracking about this
                    dispatch.
                  </p>
                </div>
                {/*
                 * EVERY THREAD ON THIS DISPATCH (17 Nov 2026).
                 *
                 * A partner can be talking to several members of staff at once,
                 * each in their own thread; the page used to auto-open only the
                 * newest and leave the rest unreachable. The list names every
                 * thread, marks the unread ones, and opens the one clicked.
                 */}
                {chatThreads.length > 1 ? (
                  <div className="flex w-full flex-wrap items-center gap-2 border-b border-[#E2E5E9] px-5 py-2.5 sm:px-[30px]">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.5px] text-[#8E95A1]">
                      Conversations ({chatThreads.length})
                    </span>
                    {chatThreads.map((thread) => {
                      const open = thread.id === chatThread?.id;
                      return (
                        <button
                          key={thread.id}
                          type="button"
                          onClick={() => {
                            setActiveThreadId(thread.id);
                            markThreadRead(thread);
                          }}
                          aria-pressed={open}
                          title={thread.subtitle || thread.name}
                          className={
                            open
                              ? "flex items-center gap-1.5 rounded-full border border-[#1B2432] bg-[#1B2432] px-2.5 py-1 text-[12px] font-medium text-white"
                              : "flex items-center gap-1.5 rounded-full border border-[#E2E5E9] bg-white px-2.5 py-1 text-[12px] font-medium text-[#344256] hover:bg-[#F7F8FA]"
                          }
                        >
                          {thread.name || "Petroline"}
                          {thread.unread > 0 ? (
                            <span
                              className={`grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] font-semibold ${
                                open ? "bg-white text-[#1B2432]" : "bg-[#ED351D] text-white"
                              }`}
                            >
                              {thread.unread > 9 ? "9+" : thread.unread}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                <div className="p-5 sm:px-[30px]">
                  <TripChatPanel
                    thread={chatThread}
                    onThreadChange={(updated) =>
                      setChatThreads((prev) =>
                        prev.map((t) => (t.id === updated.id ? { ...updated, trip } : t)),
                      )
                    }
                    heightClass="h-[460px]"
                    placeholder="Ask about this dispatch…"
                  />
                </div>
              </section>
            ) : null}
          </div>
        </main>
      )}

      {/* Modify — center modal; Truck Type + Loading Sites are dropdowns (same lists as New Request) */}
      {modifyOpen && trip ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="flex max-h-[90vh] w-full max-w-[490px] flex-col gap-[15px] overflow-y-auto rounded-[10px] bg-white p-5 shadow-[0px_1px_2px_rgba(0,0,0,0.3),0px_2px_6px_2px_rgba(0,0,0,0.15)]">
            <div className="w-full border-b border-[#E2E5E9]">
              <h3 className="h-8 text-[16px] font-semibold tracking-[0.4px] text-[#ED351D]">
                Modify Request
              </h3>
            </div>

            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <span className="text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                  Customer Name
                </span>
                <input
                  value={draftCustomer}
                  onChange={(e) => setDraftCustomer(e.target.value)}
                  className={inputClass}
                />
              </div>

              {/* Figma Partner Request Details: Product + Truck Type share one row */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5">
                <div className="flex min-w-0 flex-col gap-1.5">
                  <span className="text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                    Product
                  </span>
                  <input
                    value={draftProduct}
                    onChange={(e) => setDraftProduct(e.target.value)}
                    className={inputClass}
                  />
                </div>

                <div
                  className={cn(
                    "relative flex min-w-0 flex-col gap-1.5",
                    truckDropdownOpen ? "z-40" : "z-10",
                  )}
                >
                  <span className="text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                    Truck Type
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setTruckDropdownOpen((o) => !o);
                      setSiteDropdownIndex(null);
                    }}
                    className={cn(inputClass, "justify-between")}
                  >
                    <span className={draftTruckType ? "text-[#1B2432]" : "text-[#5C6470]"}>
                      {draftTruckType || "Select"}
                    </span>
                    <ChevronDown className="size-4 shrink-0 text-[#5C6470]" />
                  </button>
                  {truckDropdownOpen ? (
                    <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-[220px] overflow-y-auto rounded border border-[#E2E5E9] bg-white shadow-[0px_4px_16px_rgba(0,0,0,0.1)]">
                      {PARTNER_TRUCK_TYPE_OPTIONS.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => {
                            setDraftTruckType(opt);
                            setTruckDropdownOpen(false);
                          }}
                          className={cn(
                            "w-full px-3 py-2.5 text-left text-[14px]",
                            draftTruckType === opt
                              ? "bg-[#ED351D] text-white"
                              : "text-[#1B2432] hover:bg-[#F1F2F4]",
                          )}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                  Destination
                </span>
                <input
                  value={draftDestination}
                  onChange={(e) => setDraftDestination(e.target.value)}
                  className={inputClass}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                  Destination Address <span className="text-[#5C6470]">(optional)</span>
                </span>
                <input
                  value={draftAddress}
                  onChange={(e) => setDraftAddress(e.target.value)}
                  placeholder="example: 12 Kute Road, off Airport Road"
                  className={inputClass}
                />
              </div>

              <div className="flex flex-col gap-3">
                <span className="text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
                  Select Loading Site
                </span>
                {draftSites.map((site, index) => (
                  <div
                    key={site.id}
                    className={cn(
                      "relative flex flex-col gap-2",
                      siteDropdownIndex === index ? "z-50" : "z-10",
                    )}
                  >
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => {
                          setSiteDropdownIndex(siteDropdownIndex === index ? null : index);
                          setTruckDropdownOpen(false);
                        }}
                        className={cn(inputClass, "flex-1 justify-between")}
                      >
                        <span className={site.type ? "text-[#1B2432]" : "text-[#5C6470]"}>
                          {site.type || "Select"}
                        </span>
                        <ChevronDown className="size-4 shrink-0 text-[#5C6470]" />
                      </button>
                      {draftSites.length > 1 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setDraftSites((prev) => prev.filter((_, i) => i !== index))
                          }
                          className="rounded p-2 hover:bg-black/5"
                          aria-label="Remove loading site"
                        >
                          <Trash2 className="size-5 text-[#ED351D]" />
                        </button>
                      ) : null}
                    </div>
                    {isOtherLoadingSite(site.type) || isAddingLoadingSite(site.type) ? (
                      <input
                        value={site.customValue}
                        onChange={(e) =>
                          setDraftSites((prev) =>
                            prev.map((s, i) =>
                              i === index ? { id: s.id, type: s.type, customValue: e.target.value } : s,
                            ),
                          )
                        }
                        placeholder={
                          isOtherLoadingSite(site.type)
                            ? "Write the yard — example: Metalberg.K"
                            : "Write the site to add — example: PAS Quay, Ijesha"
                        }
                        className={inputClass}
                      />
                    ) : null}
                    {siteDropdownIndex === index ? (
                      // Opens DOWNWARD, in the flow of the modal's own scroll
                      // area. It used to open upward (bottom-full) inside a
                      // max-h-[90vh] overflow-y-auto panel: a list rendered above
                      // the top of a scroll container cannot be scrolled to, so
                      // the partner tapped the field and got nothing — read as
                      // "I can edit but I cannot change the location".
                      <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-[260px] overflow-y-auto overscroll-contain rounded border border-[#E2E5E9] bg-white shadow-[0px_4px_16px_rgba(0,0,0,0.1)]">
                        {sitePickerGroups.map((group) => (
                          <div key={group.heading ?? "named"}>
                            {group.heading ? (
                              <p className="sticky top-0 bg-[#F1F2F4] px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">
                                {group.heading}
                              </p>
                            ) : null}
                            {group.options.map((opt) => {
                              const takenElsewhere =
                                !isAddingLoadingSite(opt) &&
                                draftSites.some((s, i) => i !== index && s.type === opt);
                              return (
                                <button
                                  key={opt}
                                  type="button"
                                  disabled={takenElsewhere}
                                  onClick={() => {
                                    if (takenElsewhere) return;
                                    setDraftSites((prev) =>
                                      prev.map((s, i) =>
                                        i === index ? { id: s.id, type: opt, customValue: "" } : s,
                                      ),
                                    );
                                    setSiteDropdownIndex(null);
                                  }}
                                  className={cn(
                                    "w-full px-3 py-2.5 text-left text-[14px]",
                                    takenElsewhere
                                      ? "cursor-not-allowed text-[#A8AEB7] opacity-50"
                                      : site.type === opt
                                        ? "bg-[#ED351D] text-white"
                                        : "text-[#1B2432] hover:bg-[#F1F2F4]",
                                  )}
                                >
                                  {opt}
                                  {takenElsewhere ? " (already selected)" : ""}
                                </button>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setDraftSites((prev) => [
                      ...prev,
                      { id: crypto.randomUUID(), type: "", customValue: "" },
                    ])
                  }
                  className="self-start text-[13px] font-medium tracking-[0.4px] text-[#ED351D]"
                >
                  + Add loading site
                </button>
              </div>
            </div>

            <div className="flex w-full items-center justify-between border-t border-[#E2E5E9] pt-3">
              <button
                type="button"
                onClick={closeModifyModal}
                disabled={saving}
                className="flex h-10 w-[149px] items-center justify-center rounded px-3 text-[14px] font-medium tracking-[0.4px] text-[#ED351D]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void saveModify()}
                disabled={saving}
                className="flex h-10 items-center justify-center rounded bg-[#ED351D] hover:bg-[#d62e19] px-3 text-[14px] font-medium tracking-[0.4px] text-white disabled:opacity-60"
              >
                {saving ? "Saving…" : "Save your changes"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {deleteOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="flex w-full max-w-[320px] flex-col items-center rounded-lg bg-white p-8 text-center shadow-[0px_1px_2px_rgba(0,0,0,0.3),0px_2px_6px_2px_rgba(0,0,0,0.15)]">
            <div className="mb-4 grid size-[60px] place-items-center rounded-lg border-2 border-[#ED351D]">
              <span className="text-[24px] font-semibold text-[#ED351D]">!</span>
            </div>
            <p className="mb-8 max-w-[220px] text-[14px] font-medium text-[#5C6470]">
              Cancel this request? It leaves your list, and the Transport Manager sees it was
              withdrawn by you.
            </p>
            <div className="flex w-full justify-center gap-4">
              <button
                type="button"
                onClick={() => setDeleteOpen(false)}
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
