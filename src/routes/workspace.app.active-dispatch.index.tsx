import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { PAGE_SIZE } from "@/lib/fleetopsx/pagination";
import { ArrowBigRight, Check, ChevronLeft, ChevronRight, ListFilter, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { ExportMenu } from "@/components/fleetopsx/export-menu";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import {
  displayCapFromTrip,
  displayDriverSalary,
  displayPlateFromTrip,
  enrichDriver,
} from "@/lib/fleetopsx/display-ids";
import { driverForTrip } from "@/lib/fleetopsx/driver-duty";
import { toInternalUiStatus } from "@/lib/fleetopsx/status-buckets";
import { formatMovementStamp, formatTableDate } from "@/lib/fleetopsx/display-dates";
import { dispatchSearchText, matchesQuery } from "@/lib/fleetopsx/search-match";
import {
  listCheckpoints,
  loadingSiteProgress,
  partnerOf,
  stageDots,
  tripLoadingSites,
  type LocationCheckpoint,
} from "@/lib/fleetopsx/tracking-ops";
import { authService, driverService, fleetService, tripService } from "@/lib/fleetopsx/services";
import { canLogLoading, canLogTracking } from "@/lib/fleetopsx/active-role";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";
import {
  dispatchDisplayId,
  getTrackingDelayStatus,
  isActiveDispatchTrip,
  sortLatestFirst,
  TRACKING_DELAY_COLOR,
  type TrackingDelayStatus,
} from "@/lib/fleetopsx/tracking-ops";
import { formatTripDuration, tripDelay } from "@/lib/fleetopsx/trip-duration";
import { csvCell, csvRow } from "@/lib/fleetopsx/csv";
import type { Driver, Trip } from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

function headCell(trip: Trip) {
  const cap = displayCapFromTrip(trip);
  const plate = displayPlateFromTrip(trip);
  if (cap && plate) return `${cap} (${plate})`;
  return cap || plate || "";
}

/**
 * The driver's staff number (P1003). The roster carries it in salaryNumber /
 * employeeId, and `displayDriverSalary` already knows both plus the roster
 * fallback — and refuses to print a raw uuid the way a bare field read would.
 */
function humanDriverId(driver: Driver) {
  return displayDriverSalary(driver);
}

/** Every cell this board can show. */
type BoardColumn =
  | "dispatched"
  | "head"
  | "body"
  | "driverId"
  | "driver"
  | "phone"
  | "partner"
  | "sites"
  | "loading"
  | "last"
  | "dropoff"
  | "status"
  | "action";

const BOARD_COLUMN_LABEL: Record<BoardColumn, string> = {
  dispatched: "Dispatched Date",
  head: "Truck Head",
  body: "Body Type",
  driverId: "Driver ID",
  driver: "Driver Name",
  phone: "Driver Phone Number",
  partner: "Partner",
  sites: "Loading Site",
  loading: "Loading",
  last: "Last Location",
  dropoff: "Drop-off Location",
  status: "Status",
  action: "Action",
};

/**
 * Three audiences share one board and each reads it differently, so the columns
 * follow the visitor instead of one table trying to serve all three:
 *
 *  - Tracking walks the journey (they log the checkpoints): the truck, whose it
 *    is, where it loads and where it is going. No body/driver-id clutter.
 *  - The Loading department marks each site collected, so it keeps the Loading
 *    progress column that is its own work.
 *  - Fleet Ops, the TM and Security follow the trucks: body, driver id, the
 *    partner and where each truck was last seen.
 */
function boardColumns(kind: "tracking" | "loading" | "truck"): BoardColumn[] {
  if (kind === "tracking") {
    // The body rides right beside the head: together they are how the truck is
    // named on the road — which cab pulled it and what body the load is in.
    return [
      "dispatched",
      "head",
      "body",
      "driver",
      "phone",
      "sites",
      "dropoff",
      "status",
      "action",
    ];
  }
  if (kind === "loading") {
    return [
      "dispatched",
      "head",
      "driver",
      "phone",
      "sites",
      "loading",
      "dropoff",
      "status",
      "action",
    ];
  }
  return [
    "dispatched",
    "head",
    "body",
    "driverId",
    "driver",
    "phone",
    "partner",
    "loading",
    "last",
    "status",
    "action",
  ];
}

/**
 * What the Dispatched Date cell says.
 *
 * The real fact is Security's gate stamp — the moment the truck was let out.
 * Until that exists the Transport Manager's estimated date is shown, marked
 * "Est." so a plan is never mistaken for a departure that happened.
 */
function dispatchedCell(
  trip: Trip,
  /** The earliest checkpoint on the truck — its first recorded movement. */
  firstMovementAt?: string | null,
): { text: string; estimated: boolean; progress: string } {
  // "Day 3 of 4" once the trip is running, the booking length before that — the
  // Transport Manager's promise, which is what delay is judged against.
  const delay = tripDelay(trip);
  const progress = delay ? delay.progressLabel : formatTripDuration(trip.estimatedDays);
  // 1. Security's gate stamp: the truck was physically let out of the yard.
  const stamp = formatMovementStamp(trip.startTime);
  if (stamp) return { text: stamp, estimated: false, progress };
  // 2. No gate stamp. In the field the departure is usually recorded by the
  //    tracking crew's FIRST checkpoint instead — the truck is plainly out, so
  //    date the dispatch from that moment rather than leaving the column blank
  //    on a truck that is already moving.
  const moved = formatMovementStamp(firstMovementAt);
  if (moved) return { text: moved, estimated: false, progress };
  // 3. Nothing has happened yet — show the Transport Manager's plan, marked
  //    "Est." so a plan is never mistaken for a departure that happened.
  const estimate = trip.estimatedDate ? formatTableDate(trip.estimatedDate) : "—";
  if (estimate && estimate !== "—") return { text: `Est. ${estimate}`, estimated: true, progress };
  return { text: "—", estimated: false, progress };
}

export const Route = createFileRoute("/workspace/app/active-dispatch/")({
  // Same audience as the dispatch detail page: TM and Fleet Ops track trucks
  // here alongside Tracking Ops, Security and Platform Admin.
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = [
      "Transport Manager",
      "Fleet Operations",
      "Security",
      "Tracking",
      // The LOADING rail's "Loading Board" opens this page, and the parent
      // route already admits loading — only the index left it out, so the
      // board's own guard bounced the desk back to Unauthorized.
      "Loading",
      "Loading Operations",
      "Platform Admin",
    ];
    if (!authService.getRoles().some((r: any) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  head: () => ({
    meta: [
      { title: "Tracking Operations | Live Tracking" },
      {
        name: "description",
        content:
          "Track every active dispatch — the journey, and each loading site as it is collected.",
      },
    ],
  }),
  component: ActiveDispatchPage,
});

// Rows per page — the shared portal setting (lib/fleetopsx/pagination).
const FILTERS = ["All", "On Schedule", "Slight delay", "Significant Delay"] as const;
type FilterTab = (typeof FILTERS)[number];

/** One LIVE MOVEMENT FEED card — the last real report for a moving truck. */
type RecentRow = {
  tripId: string;
  reference: string;
  truckReg: string;
  driverName: string;
  status: string;
  last: { location: string; leg: string; at: string } | null;
  ageMinutes: number | null;
};

const refreshRecent = async (): Promise<RecentRow[]> => {
  const token = localStorage.getItem("fleetopsx_token");
  const r = await fetch("/api/tracking/recent", {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!r.ok) throw new Error(`tracking feed ${r.status}`);
  return (await r.json()) as RecentRow[];
};

function ActiveDispatchPage() {
  const navigate = useNavigate();
  const [trips, setTrips] = useState<Trip[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  /** LIVE MOVEMENT FEED — last real report per truck on the road. */
  const [recent, setRecent] = useState<RecentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [partner, setPartner] = useState<string>("All partners");
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState<FilterTab>("All");
  const [page, setPage] = useState(0);
  // Every checkpoint the board's visible rows have, keyed by dispatch. The latest
  // one answers "where is that truck right now?", and the Loading ones answer the
  // loading department's own question — "how much of this load is collected, and
  // which sites are still outstanding?" — from the same fetch, so the two columns
  // can never disagree.
  const [checkpointsByTrip, setCheckpointsByTrip] = useState<Record<string, LocationCheckpoint[]>>(
    {},
  );
  const lastStopOf = (tripId: string) => checkpointsByTrip[tripId]?.[0] ?? null;
  // Checkpoints come back newest-first, so the LAST one is the first movement —
  // the closest thing to a departure stamp on a truck Security never logged out.
  const firstStopOf = (tripId: string) => {
    const list = checkpointsByTrip[tripId];
    return list && list.length > 0 ? list[list.length - 1] : null;
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [allTrips, allDrivers] = await Promise.all([
          tripService.list(),
          driverService.list(),
        ]);
        if (cancelled) return;
        setTrips(allTrips.filter(isActiveDispatchTrip).sort(sortLatestFirst));
        setDrivers(allDrivers);
        void refreshRecent()
          .then((rows) => {
            if (!cancelled) setRecent(rows);
          })
          .catch(() => {});
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to load active dispatches");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    // NEW-TRUCK-CAP: mirror the fleet so a cap reads `P0xx (PLATE)` even for a
    // truck added after the roster sheet — see displayCapFromTrip.
    void fleetService.listHeads().catch(() => []);
    return () => {
      cancelled = true;
    };
  }, []);

  // Near real-time: board tracks moving trucks — 10s poll (+ focus / visible).
  useAutoRefresh(() => {
    void (async () => {
      try {
        const [allTrips, allDrivers] = await Promise.all([
          tripService.list(),
          driverService.list(),
        ]);
        setTrips(allTrips.filter(isActiveDispatchTrip).sort(sortLatestFirst));
        setDrivers(allDrivers);
        void refreshRecent()
          .then((rows) => setRecent(rows))
          .catch(() => {});
      } catch {
        /* keep last good data */
      }
    })();
  });

  // The dispatch stores the driver's NAME as somebody typed it ("rabiu",
  // "Tijani", "MUSA") — an exact-name map left those rows with a blank staff
  // number and phone. The duty resolver matches id, exact name, partial name,
  // and (when several men share a name) the truck the dispatch is on, so every
  // row can show the driver's id and phone the roster holds.
  const driverMatchFor = useCallback(
    (trip: Trip) => {
      const match = driverForTrip(trip, drivers);
      return match ? enrichDriver(match.driver) : undefined;
    },
    [drivers],
  );

  /**
   * The driver's staff number — the id HR, payroll and the gate know him by.
   * Fleet Ops stores only the NAME on a dispatch, so the id comes from the
   * roster (name → staff number), never from the trip record.
   */
  const driverIdFor = (trip: Trip) => {
    const driver = driverMatchFor(trip);
    return driver ? humanDriverId(driver) : "";
  };

  // The page is shared by three kinds of visitor, and the wording has to match
  // what each of them can actually do here: Tracking logs the whole journey, the
  // Loading department marks collection (which is a checkpoint too — the same
  // record, so a site marked loaded here is loaded for everyone), and TM / Fleet
  // Ops / Security only ever read them.
  const roles = authService.getRoles();
  const logsJourney = canLogTracking(roles);
  const logsLoading = !logsJourney && canLogLoading(roles);
  // A viewer's button opens the truck's own record — it is the way in to what
  // that vehicle is doing, not a place to write a checkpoint.
  const locationActionLabel = logsJourney
    ? "Log Location"
    : logsLoading
      ? "Log Loading"
      : "View Truck";
  const boardKind: "tracking" | "loading" | "truck" = logsJourney
    ? "tracking"
    : logsLoading
      ? "loading"
      : "truck";
  const columns = boardColumns(boardKind);
  const visibleColumns = columns.filter((c) => c !== "action");
  const pageBlurb = logsJourney
    ? "Monitor active dispatches and manually log location checkpoints"
    : logsLoading
      ? "Track every active dispatch and mark each loading site as it is collected"
      : "Track every active dispatch and its location history";

  const phoneFor = (trip: Trip) => {
    const driver = driverMatchFor(trip);
    return driver?.phone?.trim() || "";
  };

  /** Every site on the request, as the partner listed them. */
  const sitesFor = (trip: Trip) => tripLoadingSites(trip).join(" · ");

  /** One cell of the board, addressed by column so the header can never drift
   *  out of step with the rows. */
  const renderCell = (trip: Trip, column: BoardColumn) => {
    const delay = getTrackingDelayStatus(trip);
    switch (column) {
      case "dispatched": {
        const cell = dispatchedCell(trip, firstStopOf(trip.id)?.at);
        return (
          <span className={cell.estimated ? "text-[#9A6700]" : undefined}>
            {cell.text}
            {cell.progress ? (
              <span className="block text-[11px] text-[#627084]">{cell.progress}</span>
            ) : null}
          </span>
        );
      }
      case "head":
        return headCell(trip);
      case "body":
        // The body the load actually rides in — the same word Fleet Ops' Dispatch
        // History prints for the same truck, and "—" while none is fitted yet.
        return trip.tailType || "—";
      case "driverId":
        return driverIdFor(trip) || "—";
      case "driver":
        return trip.driverName || "";
      case "phone":
        return phoneFor(trip);
      case "partner":
        return partnerOf(trip);
      case "sites":
        return sitesFor(trip) || "—";
      case "dropoff":
        return trip.dropoff || "";
      case "loading":
        return <LoadingProgressCell trip={trip} checkpoints={checkpointsByTrip[trip.id]} />;
      case "last":
        return <LastStopCell checkpoint={lastStopOf(trip.id)} />;
      case "status":
        return (
          <span
            className="inline-block size-3 rounded-full"
            style={{ backgroundColor: TRACKING_DELAY_COLOR[delay] }}
            title={delay}
          />
        );
      case "action":
        return (
          <button
            type="button"
            onClick={() =>
              navigate({
                to: "/workspace/app/active-dispatch/$dispatchId",
                params: { dispatchId: trip.id },
              })
            }
            className="inline-flex items-center gap-[5px] rounded bg-[#1B2432] px-2.5 py-1.5 text-[12px] font-medium text-white"
          >
            {locationActionLabel}
            <ArrowBigRight className="size-3.5" strokeWidth={1.5} />
          </button>
        );
    }
  };

  const partners = useMemo(() => {
    const seen = new Set<string>();
    for (const trip of trips) {
      const name = partnerOf(trip);
      if (name) seen.add(name);
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
  }, [trips]);



  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return trips.filter((trip) => {
      const delay = getTrackingDelayStatus(trip);
      if (filter !== "All" && delay !== filter) return false;
      // Partner filter — "show me Saba's trucks" without typing a search.
      if (partner !== "All partners" && partnerOf(trip) !== partner) return false;
      if (!q) return true;
      // What a dispatcher or loader actually types: the truck's cap code, its
      // plate, the driver, the loading site the truck is bound for. Spacing and
      // punctuation in the query are ignored, so "KSF 72 YF" finds "KSF72YF".
      const hay = [
        dispatchDisplayId(trip),
        dispatchSearchText(trip),
        displayCapFromTrip(trip),
        displayPlateFromTrip(trip),
        partnerOf(trip),
        tripLoadingSites(trip).join(" "),
        getTrackingDelayStatus(trip),
        phoneFor(trip),
        // The driver's staff number and the truck as it is written on the board,
        // so "P0860" and "P065 (GGE95YK)" both find the row.
        driverIdFor(trip),
        headCell(trip),
      ]
        .filter(Boolean)
        .join(" ");
      return matchesQuery(hay, q);
    });
  }, [trips, search, filter, partner, driverMatchFor]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageRows = filtered.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  const from = filtered.length === 0 ? 0 : page * PAGE_SIZE + 1;
  const to = Math.min(filtered.length, page * PAGE_SIZE + PAGE_SIZE);

  useEffect(() => {
    setPage(0);
  }, [search, filter, partner]);

  /**
   * The board's "Last Seen" column.
   *
   * The API only serves checkpoints one trip at a time (GET /tracking/:tripId —
   * there is no bulk route), so only the rows actually on screen are fetched.
   * Logging a checkpoint does not touch the trip row, so the 10s trips poll can
   * never reveal it: this refreshes on its own slower cadence, plus the moment the
   * tab is brought back into view.
   */
  const visibleIds = pageRows.map((trip) => trip.id).join(",");
  useEffect(() => {
    const ids = visibleIds ? visibleIds.split(",") : [];
    if (ids.length === 0) return;
    let cancelled = false;
    const load = async () => {
      const rows = await Promise.all(
        ids.map(async (id) => {
          const list = await listCheckpoints(id).catch(() => [] as LocationCheckpoint[]);
          return [id, list] as const;
        }),
      );
      if (cancelled) return;
      setCheckpointsByTrip((prev) => {
        const next = { ...prev };
        for (const [id, list] of rows) next[id] = list;
        return next;
      });
    };
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [visibleIds]);

  const exportCsv = async (): Promise<string> => {
    if (filtered.length === 0) return "";
    // The export covers every page, so fetch the checkpoints that were never on
    // screen — the file must not disagree with what the board shows.
    const stops = await Promise.all(
      filtered.map(async (trip) => {
        const known = checkpointsByTrip[trip.id];
        if (known !== undefined) return [trip.id, known] as const;
        const list = await listCheckpoints(trip.id).catch(() => [] as LocationCheckpoint[]);
        return [trip.id, list] as const;
      }),
    );
    const stopsById = new Map(stops);
    // Same columns as the visitor's table, so the file reconciles with the screen.
    const header = [
      ...visibleColumns.map((column) => BOARD_COLUMN_LABEL[column]),
      ...(visibleColumns.includes("last")
        ? ["Last Location Time", "Last Location Logged By"]
        : []),
    ];
    const lines = filtered.map((trip) => {
      const delay = getTrackingDelayStatus(trip);
      const list = stopsById.get(trip.id) ?? [];
      const stop = lastStopLabel(list[0] ?? null);
      const progress = loadingSiteProgress(tripLoadingSites(trip), list);
      return [
        ...visibleColumns.map((column) => {
          if (column === "loading") {
            return progress ? `${progress.logged} of ${progress.total} site(s) loaded` : "";
          }
          if (column === "last") return stop.place;
          if (column === "status") return delay;
          return cellText(
            trip,
            column,
            phoneFor,
            driverIdFor,
            partnerOf,
            sitesFor,
            firstStopOf(trip.id)?.at ?? null,
          );
        }),
        // Only an authored checkpoint fills this; a row with no checkpoint, or one
        // written before authors were stamped, stays blank exactly like the cell.
        ...(visibleColumns.includes("last")
          ? [stop.when, stop.by ? `by ${stop.by}` : ""]
          : []),
      ]
        .map((v) => csvCell(v))
        .join(",");
    });
    return [csvRow(header), ...lines].join("\n");
  };

  if (loading) {
    return (
      <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 md:gap-[30px] md:p-[30px]">
        <FigmaLoadingState label="Loading active dispatches…" />
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:gap-[30px] md:p-[30px] md:pb-[30px]">
      <div className="flex flex-col gap-1 md:hidden">
        <h2 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#141A1F]">
          Tracking Operations
        </h2>
        <p className="text-[12px] text-[#5C6470]">{pageBlurb}</p>
      </div>

      <div className="hidden items-center justify-between md:flex">
        <div className="flex flex-col gap-[5px]">
          <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">Tracking Operations</h2>
          <p className="text-[11.4px] uppercase tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
            {pageBlurb}
          </p>
        </div>
      </div>

      <p className="hidden text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-[#1B2432] md:block">
        {logsJourney
          ? "MANUALLY LOG LOCATION CHECKPOINTS"
          : logsLoading
            ? "MARK EACH LOADING SITE AS IT IS COLLECTED"
            : "VIEW TRUCKS AND THEIR LOCATION HISTORY"}
      </p>

      <ExportMenu
        csv={exportCsv}
        rows={filtered.length}
        title="Tracking Operations"
        fileNameBase="tracking-operations"
        mobile
      />

      <div className="flex flex-col gap-[15px] border-b border-[#E2E5E9] pb-[5px] md:hidden">
        <div className="flex items-center gap-5">
          <div className="flex h-9 flex-1 items-center gap-2.5 rounded border border-[rgba(92,100,112,0.6)] px-3 shadow-[0px_4px_10px_rgba(0,0,0,0.05)]">
            <Search className="size-[22px] shrink-0 text-[#5C6470]" strokeWidth={1.5} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search dispatch, truck (plate or cap), driver…"
              className="w-full bg-transparent text-[14px] tracking-[0.4px] text-[#1B2432] outline-none placeholder:text-[#5C6470]"
            />
          </div>
          <button
            type="button"
            onClick={() => setFilterOpen((v) => !v)}
            className="grid size-9 place-items-center rounded bg-[#ED351D] hover:bg-[#d62e19]"
          >
            <ListFilter className="size-5 text-white" strokeWidth={1.5} />
          </button>
        </div>
        {filterOpen && (
          <div className="flex flex-wrap gap-2">
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => {
                  setFilter(f);
                  setFilterOpen(false);
                }}
                className={cn(
                  "rounded px-3 py-1 text-[12px]",
                  filter === f ? "bg-[#1B2432] text-white" : "bg-[#E2E5E9]/50 text-[#141A1F]",
                )}
              >
                {f}
              </button>
            ))}
          </div>
        )}
        {partners.length > 1 ? (
          <select
            value={partner}
            onChange={(e) => setPartner(e.target.value)}
            aria-label="Filter by partner"
            className="h-9 w-full cursor-pointer rounded border border-[rgba(92,100,112,0.6)] bg-white px-3 text-[13px] font-medium text-[#1B2432] outline-none"
          >
            {["All partners", ...partners].map((name) => (
              <option key={name} value={name} className="bg-white text-[#1B2432]">
                {name}
              </option>
            ))}
          </select>
        ) : null}
        <StatusLegend mobile />
      </div>

      {/* LIVE MOVEMENT FEED — the last REAL report for every truck on the road:
          where the tracking crew last placed it and how long ago. A card turns
          red when a truck has gone silent past three hours — the dispatcher's
          first question answered before the table is even read. */}
      {!loading ? (
        recent.length ? (
          <div className="flex gap-3 overflow-x-auto pb-1">
            {recent.map((row) => {
              const stale = row.ageMinutes === null || row.ageMinutes > 180;
              return (
                <button
                  key={row.tripId}
                  type="button"
                  onClick={() => {
                    setSearch(row.reference);
                    setPage(0);
                  }}
                  className={cn(
                    "min-w-[236px] shrink-0 rounded-[10px] border bg-white p-4 text-left shadow-[0px_1px_4px_rgba(12,12,13,0.1)] transition-transform hover:-translate-y-0.5",
                    stale ? "border-[#ED351D]" : "border-[#E2E5E9]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-semibold tracking-[0.4px] text-[#5C6470]">{row.reference}</span>
                    <span
                      className={cn(
                        "rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.4px]",
                        stale ? "bg-[#FDECEA] text-[#C0392B]" : "bg-[#E7F6EC] text-[#137A3D]",
                      )}
                    >
                      {row.ageMinutes === null ? "no report" : stale ? `silent ${Math.floor(row.ageMinutes / 60)}h` : `${row.ageMinutes} min ago`}
                    </span>
                  </div>
                  <div className="mt-2 truncate text-[16px] font-bold text-[#1B2432]">
                    {row.last ? row.last.location : "No report yet"}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-[#5C6470]">
                    {row.truckReg || "—"}
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="truncate text-[12px] font-medium text-[#344256]">{row.driverName || "—"}</span>
                    <span className="shrink-0 text-[10px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">{toInternalUiStatus({ status: row.status })}</span>
                  </div>
                </button>
              );
            })}
          </div>
        ) : null
      ) : null}

      <div className="hidden overflow-hidden rounded-[10px] bg-white p-5 shadow-[0px_1px_4px_rgba(12,12,13,0.1)] md:block">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-5">
            <div className="flex h-9 w-[320px] items-center gap-2.5 rounded border border-[rgba(92,100,112,0.6)] px-3 shadow-[0px_4px_10px_rgba(0,0,0,0.05)]">
              <Search className="size-[22px] shrink-0 text-[#5C6470]" strokeWidth={1.5} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search dispatch, truck (plate or cap), driver…"
                className="w-full bg-transparent text-[14px] tracking-[0.4px] text-[#1B2432] outline-none placeholder:text-[#5C6470]"
              />
            </div>
            {partners.length > 1 ? (
              <select
                value={partner}
                onChange={(e) => setPartner(e.target.value)}
                aria-label="Filter by partner"
                className="h-9 cursor-pointer rounded border border-[rgba(92,100,112,0.6)] bg-white px-3 text-[13px] font-medium text-[#1B2432] shadow-[0px_4px_10px_rgba(0,0,0,0.05)] outline-none"
              >
                {["All partners", ...partners].map((name) => (
                  <option key={name} value={name} className="bg-white text-[#1B2432]">
                    {name}
                  </option>
                ))}
              </select>
            ) : null}
            <div className="relative">
              <button
                type="button"
                onClick={() => setFilterOpen((v) => !v)}
                className="grid size-9 place-items-center rounded bg-[#ED351D] hover:bg-[#d62e19]"
              >
                <ListFilter className="size-5 text-white" strokeWidth={1.5} />
              </button>
              {filterOpen && (
                <div className="absolute left-0 top-11 z-20 min-w-[180px] rounded border border-[#E2E5E9] bg-white p-2 shadow-lg">
                  {FILTERS.map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => {
                        setFilter(f);
                        setFilterOpen(false);
                      }}
                      className={cn(
                        "block w-full rounded px-3 py-2 text-left text-[13px]",
                        filter === f ? "bg-[#1B2432] text-white" : "hover:bg-[#F1F2F4]",
                      )}
                    >
                      {f}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <StatusLegend />
        </div>

        {filtered.length === 0 ? (
          <FigmaEmptyState
            title="No active dispatches"
            body="Trips currently on the road will appear here."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              {" "}
              <table className="w-full min-w-[900px] border-collapse">
                <thead>
                  <tr className="border-b border-[#E2E5E9] text-left text-[12px] font-medium uppercase tracking-[0.4px] text-[#5C6470]">
                    {columns.map((column) => (
                      <th key={column} className="px-3 py-3">
                        {BOARD_COLUMN_LABEL[column]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((trip) => {
                    return (
                      <tr
                        key={trip.id}
                        className="border-b border-[#E2E5E9] text-[14px] text-[#1B2432]"
                      >
                        {columns.map((column) => (
                          <td
                            key={column}
                            className={cn(
                              "px-3 py-4",
                              column === "dispatched" &&
                                "whitespace-nowrap font-semibold tracking-[0.4px]",
                              column === "driverId" && "font-semibold tracking-[0.4px]",
                              column === "sites" && "max-w-[220px] truncate",
                            )}
                            title={column === "sites" ? sitesFor(trip) || undefined : undefined}
                          >
                            {renderCell(trip, column)}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mt-5 flex items-center justify-between">
              <div className="flex items-center gap-3 text-[14px] text-[#5C6470]">
                <span>
                  {from} - {to} of {filtered.length}
                </span>
                <button
                  type="button"
                  disabled={page <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="grid size-8 place-items-center rounded border border-[#E2E5E9] disabled:opacity-40"
                >
                  <ChevronLeft className="size-4" />
                </button>
                <button
                  type="button"
                  disabled={page >= pageCount - 1}
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  className="grid size-8 place-items-center rounded border border-[#E2E5E9] disabled:opacity-40"
                >
                  <ChevronRight className="size-4" />
                </button>
              </div>
              <ExportMenu
                csv={exportCsv}
                rows={filtered.length}
                title="Tracking Operations"
                fileNameBase="tracking-operations"
              />
            </div>
          </>
        )}
      </div>

      {/* Mobile cards */}
      <div className="flex flex-col gap-2.5 md:hidden">
        {filtered.length === 0 ? (
          <FigmaEmptyState
            title="No active dispatches"
            body="Trips currently on the road will appear here."
          />
        ) : (
          pageRows.map((trip) => {
            const delay = getTrackingDelayStatus(trip);
            return (
              <div
                key={trip.id}
                className="flex w-full flex-col gap-2 rounded-md border border-[#E2E5E9] bg-white px-3.5 py-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span
                      className="size-[10px] rounded-full"
                      style={{ backgroundColor: TRACKING_DELAY_COLOR[delay] }}
                    />
                    <span
                      className={cn(
                        "text-[14px] font-semibold tracking-[0.4px] text-[#303D50]",
                        dispatchedCell(trip, firstStopOf(trip.id)?.at).estimated &&
                          "text-[#9A6700]",
                      )}
                    >
                      {dispatchedCell(trip, firstStopOf(trip.id)?.at).text}
                    </span>
                  </div>
                  <Link
                    to="/workspace/app/active-dispatch/$dispatchId"
                    params={{ dispatchId: trip.id }}
                    className="inline-flex items-center gap-[5px] rounded bg-[#1B2432] px-2.5 py-1 text-[10px] font-medium text-white"
                  >
                    {locationActionLabel}
                    <ArrowBigRight className="size-3.5" strokeWidth={1.5} />
                  </Link>
                </div>
                {/* Same columns as the table, minus the date (already the card's
                    headline), the status dot and the action button. */}
                {visibleColumns
                  .filter((column) => column !== "dispatched" && column !== "status")
                  .map((column) => {
                    if (column === "loading") {
                      return (
                        <MetaRow
                          key={column}
                          label={`${BOARD_COLUMN_LABEL[column]}:`}
                          value={loadingProgressLabel(trip, checkpointsByTrip[trip.id])}
                          accent={isLoadingComplete(trip, checkpointsByTrip[trip.id])}
                        />
                      );
                    }
                    if (column === "last") {
                      return (
                        <MetaRow
                          key={column}
                          label="Last Seen:"
                          value={lastStopRowLabel(lastStopOf(trip.id))}
                          accent={Boolean(lastStopOf(trip.id))}
                        />
                      );
                    }
                    return (
                      <MetaRow
                        key={column}
                        label={`${BOARD_COLUMN_LABEL[column]}:`}
                        value={String(
                          cellText(
                            trip,
                            column,
                            phoneFor,
                            driverIdFor,
                            partnerOf,
                            sitesFor,
                            firstStopOf(trip.id)?.at ?? null,
                          ),
                        )}
                        accent={column === "head"}
                      />
                    );
                  })}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

/**
 * The last place a truck was logged, split for a table cell: the place on its
 * own line and a compact time underneath. Today's checkpoints drop the date
 * ("09:12"), older ones keep a short day ("18 Sept 09:12") — so a stale entry is
 * visible as stale rather than looking like it just happened.
 */
function lastStopLabel(checkpoint?: LocationCheckpoint | null): {
  place: string;
  when: string;
  by: string;
} {
  const place = (checkpoint?.location || "").trim();
  const by = (checkpoint?.loggedBy || "").trim();
  if (!place) return { place: "—", when: "", by };
  const at = checkpoint?.at ? new Date(checkpoint.at) : null;
  if (!at || Number.isNaN(at.getTime())) return { place, when: "", by };
  const pad = (n: number) => String(n).padStart(2, "0");
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = at.toDateString() === new Date().toDateString();
  const day = at.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return { place, when: sameDay ? clock : `${day} ${clock}`, by };
}

/**
 * The plain-text twin of one board cell — used by the mobile card (which shows
 * labelled rows) and by the CSV, so neither can disagree with the table about
 * what a column holds.
 */
function cellText(
  trip: Trip,
  column: BoardColumn,
  phoneFor: (t: Trip) => string,
  driverIdFor: (t: Trip) => string,
  partnerOf: (t: Trip) => string,
  sitesFor: (t: Trip) => string,
  firstMovementAt?: string | null,
): string {
  switch (column) {
    case "dispatched": {
      const cell = dispatchedCell(trip, firstMovementAt);
      return cell.progress ? `${cell.text} (${cell.progress})` : cell.text;
    }
    case "head":
      return headCell(trip);
    case "body":
      return trip.tailType || "—";
    case "driverId":
      return driverIdFor(trip) || "—";
    case "driver":
      return trip.driverName || "—";
    case "phone":
      return phoneFor(trip) || "—";
    case "partner":
      return partnerOf(trip) || "—";
    case "sites":
      return sitesFor(trip) || "—";
    case "dropoff":
      return trip.dropoff || "—";
    default:
      return "";
  }
}

/** The same value on one line, for the mobile card. */
function lastStopRowLabel(checkpoint?: LocationCheckpoint | null): string {
  const { place, when, by } = lastStopLabel(checkpoint);
  if (place === "—") return "No checkpoint logged yet";
  return [place, when, by ? `by ${by}` : ""].filter(Boolean).join(" · ");
}

/** "2 of 3 sites" for a multi-loading request, or null when there is nothing to count. */
function loadingProgressOf(trip: Trip, checkpoints?: LocationCheckpoint[]) {
  const sites = tripLoadingSites(trip);
  if (sites.length === 0) return null;
  return loadingSiteProgress(sites, checkpoints ?? []);
}

function isLoadingComplete(trip: Trip, checkpoints?: LocationCheckpoint[]) {
  const progress = loadingProgressOf(trip, checkpoints);
  return Boolean(progress && progress.total > 0 && progress.logged === progress.total);
}

function loadingProgressLabel(trip: Trip, checkpoints?: LocationCheckpoint[]) {
  const progress = loadingProgressOf(trip, checkpoints);
  return progress ? `${progress.logged} of ${progress.total} site(s)` : "—";
}

/**
 * "Loading" cell — how much of the load is collected.
 *
 * The Loading department's whole job in one column: which sites are done and how
 * many are left, so a loader can see at a glance whether the next truck is theirs
 * and what is still outstanding. It reads the SAME checkpoints the Last Location
 * column reads, so a site marked loaded by Tracking and one marked loaded by
 * Loading are counted identically — one record, one number.
 */
function LoadingProgressCell({
  trip,
  checkpoints,
}: {
  trip: Trip;
  checkpoints?: LocationCheckpoint[];
}) {
  const sites = tripLoadingSites(trip);
  if (sites.length === 0) return <span className="text-[#5C6470]">—</span>;
  const list = checkpoints ?? [];
  const progress = loadingSiteProgress(sites, list);
  if (!progress) return <span className="text-[#5C6470]">—</span>;
  // stageDots leads with one dot per requested site, in request order, so the
  // outstanding ones are simply the un-logged entries at the head of that list.
  const outstanding = stageDots("Loading", sites, list)
    .slice(0, sites.length)
    .filter((dot) => !dot.logged)
    .map((dot) => dot.label);
  const done = progress.logged === progress.total;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[12px] font-medium tracking-[0.4px]",
        done ? "bg-[#0ACF83]/15 text-[#0B7A4E]" : "bg-[#FC0]/20 text-[#1B2432]",
      )}
      title={
        done
          ? `All ${progress.total} site(s) loaded`
          : `Loaded: ${progress.logged} of ${progress.total} — still outstanding: ${outstanding.join(", ")}`
      }
    >
      {done ? <Check className="size-3.5" strokeWidth={2.5} /> : null}
      {progress.logged}/{progress.total}
    </span>
  );
}

/**
 * "Last Location" cell — place over time, and WHO logged it (owner word,
 * 30 Nov 2026: "This last location, can you add logged by"). The author is the
 * one Tracking/partner-loader checkpoint writer already stores (loggedBy), so
 * the board names the person from the record rather than guessing a desk. An
 * older checkpoint written before authors were stamped shows its time alone —
 * no invented name.
 */
function LastStopCell({ checkpoint }: { checkpoint?: LocationCheckpoint | null }) {
  const { place, when, by } = lastStopLabel(checkpoint);
  if (place === "—") {
    return <span className="text-[13px] text-[#5C6470]">—</span>;
  }
  return (
    <span
      className="flex flex-col leading-tight"
      title={
        checkpoint
          ? `${checkpoint.leg}${when ? ` · ${when}` : ""}${by ? ` · logged by ${by}` : " · author not recorded"}`
          : undefined
      }
    >
      <span className="font-medium">{place}</span>
      {when || by ? (
        <span className="text-[11.4px] text-[#5C6470]">
          {when}
          {when && by ? " · " : ""}
          {by ? `by ${by}` : ""}
        </span>
      ) : null}
    </span>
  );
}

function MetaRow({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="flex gap-2 text-[12px]">
      <span className="w-20 shrink-0 font-medium text-[#5C6470]">{label}</span>
      <span
        className={cn("min-w-0 flex-1", accent ? "font-semibold text-[#ED351D]" : "text-[#344256]")}
      >
        {value}
      </span>
    </div>
  );
}

function StatusLegend({ mobile = false }: { mobile?: boolean }) {
  const items: { label: TrackingDelayStatus; color: string }[] = [
    { label: "On Schedule", color: TRACKING_DELAY_COLOR["On Schedule"] },
    { label: "Slight delay", color: TRACKING_DELAY_COLOR["Slight delay"] },
    { label: "Significant Delay", color: TRACKING_DELAY_COLOR["Significant Delay"] },
  ];
  return (
    <div className={cn("flex flex-wrap items-center gap-2.5", !mobile && "gap-5")}>
      {items.map((item) => (
        <div key={item.label} className="flex items-center gap-[9px]">
          <span
            className="size-[10px] rounded-full md:size-3"
            style={{ backgroundColor: item.color }}
          />
          <span
            className={cn(
              "font-medium tracking-[0.4px]",
              mobile ? "text-[12px]" : "text-[14px] text-[#5C6470]",
              mobile && item.label === "On Schedule" && "text-[#0ACF83]",
              mobile && item.label === "Slight delay" && "text-[#F99E1F]",
              mobile && item.label === "Significant Delay" && "text-[#FF7262]",
            )}
          >
            {item.label}
          </span>
        </div>
      ))}
    </div>
  );
}
