import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TelemetryWall } from "@/components/fleetopsx/telemetry-wall";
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
import { authService } from "@/lib/fleetopsx/services";
import { getActiveRoleHome } from "@/lib/fleetopsx/role-home";
import { ApiError, getToken, withSoftAuth } from "@/lib/fleetopsx/apiClient";
import { periodRange, type PeriodKind } from "@/lib/fleetopsx/period";
import { buildWallStats, type WallInput } from "@/lib/fleetopsx/wall-stats";
import { buildStoreOverview } from "@/lib/fleetopsx/store-overview";
import type { InventoryItem, InventoryRequisition } from "@/lib/fleetopsx/types";

/**
 * THE WALL — /workspace/wall
 *
 * The MD's television, on its own address so it never has to be a mode of the
 * working portal. It carries no sidebar, no header chrome and no scrolling: a
 * fixed 16:9 canvas scaled to whatever the screen actually is, which is the one
 * thing a normal responsive page cannot promise on a boardroom display.
 *
 * It is a READ-ONLY seat. The Fleet Director can open the wall and nothing
 * else; the write desks keep their own boards.
 */
const WALL_ROLES = ["Fleet Director", "Transport Manager", "Platform Admin"];

/** What the company is holding — one read, for the seats that read cost. */
type WallAssets = {
  tanks: { fuelType: string; quantity: number; wac: number; value: number; unit: string }[];
  tankValue: number;
  storeValue: number;
  storeLines: number;
  unpricedLines: number;
  total: number;
};

export const Route = createFileRoute("/workspace/wall")({
  head: () => ({ meta: [{ title: "Live Operations Wall | FleetOpsX" }] }),
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const user = authService.getCurrentUser();
    const hasToken = !!getToken();
    if (!user || !hasToken) throw redirect({ to: "/workspace/login" });
    if (user.passwordResetRequired) throw redirect({ to: "/workspace/forgot-password" });
    const roles = authService.getRoles();
    if (!roles.some((r: string) => WALL_ROLES.includes(r))) {
      throw redirect({ to: getActiveRoleHome(roles) });
    }
  },
  component: WallPage,
});

/** How often a healthy wall re-reads the board. */
const POLL_MS = 30_000;
/** A read that has not answered in this long is treated as a dropped link. */
const REQUEST_TIMEOUT_MS = 20_000;
/** 5s, 10s, 20s, then every 30s — a flapping link is not hammered. */
const BACKOFF_MS = [5_000, 10_000, 20_000, POLL_MS];
/** A wall whose sign-in is not a wall seat re-checks slowly: it cannot fix itself. */
const SEAT_RETRY_MS = 60_000;

/**
 * THE SEAT THE TOKEN CARRIES — which is what the API actually goes by.
 *
 * The stored profile is not evidence: a browser shares its token between tabs,
 * so a second sign-in elsewhere in the same browser leaves this screen still
 * showing its board while every request now rides another desk's token. The API
 * then (correctly) refuses `/wall/assets` and strips every price from the shelf
 * — and the wall printed `₦0` indirect cost and "money not available to this
 * session" as if the company held nothing (25 Nov 2026). The claims on the
 * token are the only honest answer to "who is this screen".
 */
function tokenSeatRoles(): string[] {
  const token = getToken();
  const payload = token?.split(".")[1];
  if (!payload) return [];
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    const raw = claims?.roles;
    const roles: string[] = (Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [])
      .map((role: unknown) => String(role ?? "").trim())
      .filter(Boolean);
    const single = String(claims?.role ?? "").trim();
    return single && !roles.includes(single) ? [...roles, single] : roles;
  } catch {
    return [];
  }
}

const isWallSeat = (roles: string[]) => roles.some((role) => WALL_ROLES.includes(role));

const waitTimeout = <T,>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const id = window.setTimeout(() => reject(new Error("The live operation did not answer in time.")), ms);
    work.then(
      (value) => {
        window.clearTimeout(id);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(id);
        reject(err);
      },
    );
  });

const isoDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * The 1600-wide canvas, scaled to fit whatever the screen actually is.
 *
 * The board is no longer a fixed 900 tall: its four columns size to their own
 * content, so a busy day grows the canvas instead of squeezing the last row out
 * of sight. Height is therefore read off the rendered board and the scale
 * divides by THAT — a laptop, a 16:9 television and an ultrawide all show every
 * card whole, with no cropping and no scrolling.
 */
/** The board's design box: 1600 across, 900 tall (16:9, the boardroom display). */
const DESIGN_WIDTH = 1600;
const DESIGN_HEIGHT = 900;

/**
 * FILL THE SCREEN, NOT A CENTRED CARD (owner word, 17 Nov 2026).
 *
 * The wall used to be a fixed 1600-wide canvas scaled down to fit the window,
 * which is right on a 16:9 television and wrong everywhere else: on a wider
 * window — a maximised browser on a wide monitor, a wall controller's desktop —
 * the scale was decided by the height and the leftover width became two navy
 * bars. The board looked like a screenshot pinned to the middle of the screen.
 *
 * The canvas now takes the whole window. Its height stays the design's 900 so
 * the rows keep their proportions, and when the window is wider than 16:9 the
 * canvas takes that extra width (the wall's columns share it). A window that is
 * narrower than 16:9 still scales down whole, so nothing is ever cropped.
 */
function useWallFit() {
  const boardRef = useRef<HTMLDivElement | null>(null);
  const [fitState, setFitState] = useState({ scale: 1, height: DESIGN_HEIGHT, width: DESIGN_WIDTH });
  const fit = useCallback(() => {
    // Measure the BOARD, not the frame around it: the frame's height is what we
    // are about to set, and reading it back would pin the canvas at its own
    // value for ever.
    const board = boardRef.current?.firstElementChild as HTMLElement | null | undefined;
    const natural = Math.max(DESIGN_HEIGHT, Math.ceil(board?.offsetHeight ?? DESIGN_HEIGHT));
    const w = window.innerWidth || document.documentElement.clientWidth;
    const h = window.innerHeight || document.documentElement.clientHeight;
    const scale = Math.min(w / DESIGN_WIDTH, h / natural);
    // Everything the window has to spare goes into width, never into margins.
    const width = Math.max(DESIGN_WIDTH, Math.round(w / scale));
    setFitState((prev) =>
      prev.scale === scale && prev.height === natural && prev.width === width
        ? prev
        : { scale, height: natural, width },
    );
  }, []);

  useEffect(() => {
    // The television is whatever size the box says it is; a browser window can
    // also be dragged. ResizeObserver catches both (preview panes and some TV
    // browsers do not always emit `resize`).
    fit();
    const raf = window.requestAnimationFrame(fit);
    window.addEventListener("resize", fit);
    window.addEventListener("orientationchange", fit);
    const observer = new ResizeObserver(fit);
    observer.observe(document.documentElement);
    // The board's own height changes when the data does (an extra request
    // bucket, a longer roster). The frame's height is ours to set, so the thing
    // worth watching is the board inside it — observing the frame would only
    // ever report the number we just wrote.
    const inner = boardRef.current?.firstElementChild;
    if (inner) observer.observe(inner);
    if (boardRef.current) observer.observe(boardRef.current);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", fit);
      window.removeEventListener("orientationchange", fit);
      observer.disconnect();
    };
  }, [fit]);
  return { ...fitState, boardRef };
}

function WallPage() {
  const navigate = useNavigate();
  const { scale, height: boardHeight, width: boardWidth, boardRef } = useWallFit();
  const [input, setInput] = useState<WallInput | null>(null);
  const [assets, setAssets] = useState<WallAssets | null>(null);
  // The store card's own reads — the shelf and the queue still waiting on a desk.
  const [storeItems, setStoreItems] = useState<InventoryItem[]>([]);
  const [storeRequests, setStoreRequests] = useState<InventoryRequisition[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [periodKind, setPeriodKind] = useState<PeriodKind>("day");
  // The custom window is the operator's to set — it opens on the last seven
  // days, then follows whatever the two date fields say.
  const [customFrom, setCustomFrom] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 6);
    return isoDay(d);
  });
  const [customTo, setCustomTo] = useState<string>(() => isoDay(new Date()));
  const [clock, setClock] = useState<Date | null>(null);
  const [link, setLink] = useState<"live" | "reconnecting" | "signed-out">("live");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const alive = useRef(true);
  /** The last board that was read cleanly — a dropped link never blanks the wall. */
  const latest = useRef<WallInput | null>(null);
  const busy = useRef(false);
  /** When a wrong-seat session last asked the server to re-sign — never per poll. */
  const healedAt = useRef(0);
  const failures = useRef(0);
  const timer = useRef<number | null>(null);
  const runRef = useRef<() => void>(() => {});

  // A wall that has been on for days must not drift out of the board's window.
  useEffect(() => {
    const tick = () => setClock(new Date());
    tick();
    const id = window.setInterval(tick, 60_000);
    return () => window.clearInterval(id);
  }, []);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  // One read scheduled by hand rather than an interval: an interval fires while
  // the previous read is still open, and a suspended tab wakes up to a pile of
  // them. The next read is booked when this one finishes, however long it took.
  const schedule = useCallback((delay: number) => {
    clearTimer();
    timer.current = window.setTimeout(() => runRef.current(), delay);
  }, [clearTimer]);

  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    clearTimer();

    // A television with no link has nothing to ask. Wait for `online` instead of
    // spending the backoff on doomed requests.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setLink("reconnecting");
      busy.current = false;
      schedule(15_000);
      return;
    }

    const previous = latest.current;
    let rejected = false;

    /** One list failing must not take the board with it, nor zero its section. */
    const read = async <T,>(call: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await waitTimeout(Promise.resolve(call()), REQUEST_TIMEOUT_MS);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) rejected = true;
        return fallback;
      }
    };

    let delay = POLL_MS;
    try {
      /*
       * THE BOARD IS ONLY AS HONEST AS THE SEAT READING IT (25 Nov 2026).
       *
       * A token minted before a role changed is healed by re-signing from the
       * account as it stands — one call, at most once a minute. A token that
       * belongs to another desk cannot be argued with: the wall stays on its
       * last read, says the session ended, and offers the sign-in button, rather
       * than printing a cost-blind operation as if it were the company's.
       */
      let seat = tokenSeatRoles();
      if (!isWallSeat(seat)) {
        if (!healedAt.current || Date.now() - healedAt.current > SEAT_RETRY_MS) {
          healedAt.current = Date.now();
          const healed = await authService.refreshSession().catch(() => null);
          const fresh = (healed as { user?: { roles?: unknown } } | null)?.user?.roles;
          seat = Array.isArray(fresh) ? fresh.map((role) => String(role)) : tokenSeatRoles();
        }
        if (!alive.current) return;
        if (!isWallSeat(seat)) {
          delay = SEAT_RETRY_MS;
          setLink("signed-out");
          setError(
            seat.length
              ? `This screen is signed in as ${seat.join(", ")} — not a wall seat. Sign in with the Fleet Director account to read the board.`
              : "This wall's sign-in is not a wall seat. Sign in with the Fleet Director account to reconnect it.",
          );
          return;
        }
      }

      // A rejected token must not bounce this screen to a login form nobody is
      // standing at: it is thrown to us and shown as "signed out" instead.
      let assetsDenied = false;
      const readAssets = () =>
        wallAssets().catch((err) => {
          // The API refuses this read when the token is not a wall seat, even if
          // the browser still believes it is — the one signal that the session
          // changed under us.
          if (err instanceof ApiError && err.status === 403) assetsDenied = true;
          throw err;
        });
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
      ] = await withSoftAuth(() =>
        Promise.all([
          read(() => dashboardService.getOverview(), null),
          read(() => fleetService.listTails(), previous?.tails ?? []),
          read(() => lubricantService.disbursals(), previous?.disbursals ?? []),
          read(() => engineeringService.listWorkOrders(), previous?.workOrders ?? []),
          read(() => inventoryService.movements(), previous?.movements ?? []),
          read(() => liveListFuelRequests("?status=Dispensed&limit=500"), null),
          read(() => accountService.list(), previous?.expenses ?? []),
          read(readAssets, assets),
          read(() => inventoryService.list(), [] as InventoryItem[]),
          read(() => inventoryService.requisitions(), [] as InventoryRequisition[]),
        ]),
      );
      if (!alive.current) return;

      // `getOverview` answers `{}` when its own request fails, which is truthy.
      // A read that really happened always carries the three lists (possibly
      // empty); anything else is a dropped link and must not blank the board.
      const loaded =
        !!overview &&
        Array.isArray((overview as any).trips) &&
        Array.isArray((overview as any).trucks) &&
        Array.isArray((overview as any).drivers);

      if (loaded) {
        const next: WallInput = {
          trips: (overview.trips ?? []) as WallInput["trips"],
          heads: (overview.trucks ?? []) as WallInput["heads"],
          drivers: (overview.drivers ?? []) as WallInput["drivers"],
          tails: (tails ?? previous?.tails ?? []) as WallInput["tails"],
          disbursals: (disbursals ?? previous?.disbursals ?? []) as WallInput["disbursals"],
          workOrders: (workOrders ?? previous?.workOrders ?? []) as WallInput["workOrders"],
          movements: (movements ?? previous?.movements ?? []) as WallInput["movements"],
          pours: ((pours as any)?.requests ?? previous?.pours ?? []) as WallInput["pours"],
          expenses: (expenses ?? previous?.expenses ?? []) as WallInput["expenses"],
        };
        latest.current = next;
        setInput(next);
        setAssets((holdings as WallAssets | null) ?? null);
        setStoreItems((storeRows ?? []) as InventoryItem[]);
        setStoreRequests((storeReqs ?? []) as InventoryRequisition[]);
        setUpdatedAt(new Date());
        setLink(assetsDenied ? "signed-out" : "live");
        setError(
          assetsDenied
            ? "This screen's sign-in cannot read the company's money. Sign in with the Fleet Director account to reconnect the board."
            : null,
        );
        failures.current = 0;
      } else {
        failures.current += 1;
        delay = BACKOFF_MS[Math.min(failures.current - 1, BACKOFF_MS.length - 1)] ?? POLL_MS;
        setLink(rejected ? "signed-out" : "reconnecting");
        // With figures already on the board they stay, frozen and labelled with
        // the time they were read; the full-screen message is only for a wall
        // that has never had anything to show.
        if (!latest.current) {
          setError(
            rejected
              ? "This wall's sign-in has expired. Open /workspace/login to reconnect it."
              : "Waiting for the live operation — reconnecting automatically.",
          );
        }
      }
    } finally {
      busy.current = false;
      if (alive.current) schedule(delay);
    }
  }, [clearTimer, schedule]);

  useEffect(() => {
    alive.current = true;
    runRef.current = () => void load();
    /*
     * A WALL IS LEFT ON FOR DAYS, SO ITS SESSION MUST BE RE-SIGNED (21 Nov 2026).
     *
     * The portal re-signs the stored token on boot (workspace.app.tsx) because a
     * role corrected on the server leaves an old token scoped to what it used to
     * be. This screen is its own route, with no portal layout around it, so a
     * television kept signed in never refreshed: the Fleet Director's seat held
     * a token from before that role existed, and the API — correctly — handed it
     * the store ledger with every value stripped. Direct cost still read true
     * (it is not cost-gated); every indirect row read ₦0. Sign in again with the
     * roles the account holds now, then read the board.
     */
    void authService
      .refreshSession()
      .catch(() => {})
      .finally(() => {
        if (alive.current) void load();
      });

    // The link came back: read immediately, whether or not the browser thinks
    // the page is in the foreground — a television is always "on screen".
    const onOnline = () => {
      setClock(new Date());
      failures.current = 0;
      void load();
    };
    // The screen or the window came back: read now instead of waiting out the poll.
    const wake = () => {
      if (document.visibilityState === "hidden") return;
      onOnline();
    };
    const onOffline = () => setLink("reconnecting");
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("focus", wake);
    window.addEventListener("pageshow", wake);
    document.addEventListener("visibilitychange", wake);

    return () => {
      alive.current = false;
      clearTimer();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pageshow", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [load, clearTimer]);

  const stats = useMemo(() => {
    if (!input) return null;
    const now = clock ?? new Date();
    const range = periodRange(periodKind, now, customFrom, customTo);
    return buildWallStats(input, range, now);
  }, [input, clock, periodKind, customFrom, customTo]);

  const store = useMemo(() => {
    if (!input) return null;
    return buildStoreOverview(storeItems, input.movements, storeRequests, clock ?? new Date());
  }, [input, storeItems, storeRequests, clock]);

  // A Fleet Director's only page is this one; anyone else can step back to work.
  const roles = authService.getRoles();
  const canLeave = roles.some((r: string) => r !== "Fleet Director");

  /** The store dashboard, in its own tab — the wall never navigates away. */
  const openStore = () => {
    window.open("/workspace/app/store/inventory", "_blank", "noopener,noreferrer");
  };

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#0B1220]">
      <div
        ref={boardRef}
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          width: boardWidth,
          height: boardHeight,
          transform: `translate(-50%, -50%) scale(${scale})`,
          transformOrigin: "center center",
        }}
      >
        {/*
          THE DIRECTOR'S DOOR TO THE STORE (22 Nov 2026). The wall is this
          seat's only page and it carries no sidebar, so the Store & Inventory
          card opens the full dashboard in its own tab — the television keeps
          showing the board behind it.
        */}
        <TelemetryWall
          stats={stats}
          assets={assets}
          store={store}
          onOpenStore={() => openStore()}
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
          error={error}
          connection={{ state: link, updatedAt }}
        />
      </div>
      {link === "signed-out" ? (
        <button
          type="button"
          onClick={() =>
            window.location.assign("/workspace/login?next=%2Fworkspace%2Fwall")
          }
          className="fixed bottom-4 left-4 rounded-full bg-[#ED351D] px-4 py-2 text-[12px] font-semibold text-white shadow-lg transition hover:brightness-110"
        >
          Sign in again
        </button>
      ) : null}
      {/* SIGN OUT ON THE GLASS — a Fleet Director's only page is this one, so
          without a button here that seat can only sign out by clearing cookies. */}
      <div className="fixed bottom-4 right-4 flex items-center gap-2">
        {/* The seat's store door, on the chrome and never inside the 1600×900
            canvas — the fixed widescreen layout is untouched. */}
        <button
          type="button"
          onClick={openStore}
          className="rounded-full bg-[#1B2432]/80 px-3 py-1.5 text-[11px] font-semibold text-white/90 backdrop-blur transition hover:bg-[#2F6BD8] hover:text-white"
        >
          Store &amp; Inventory ↗
        </button>
        {canLeave ? (
          <button
            type="button"
            onClick={() => navigate({ to: getActiveRoleHome(roles) })}
            className="rounded-full bg-[#1B2432]/80 px-3 py-1.5 text-[11px] font-medium text-white/80 backdrop-blur transition hover:bg-[#1B2432] hover:text-white"
          >
            Back to portal
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            authService.logout();
            window.location.assign("/workspace/login");
          }}
          className="rounded-full bg-[#1B2432]/80 px-3 py-1.5 text-[11px] font-semibold text-white/90 backdrop-blur transition hover:bg-[#ED351D] hover:text-white"
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
