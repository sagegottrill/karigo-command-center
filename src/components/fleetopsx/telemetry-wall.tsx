import type { ReactNode } from "react";
import { CalendarDays, ClipboardList, Clock, Fuel, Package, Users, Wrench } from "lucide-react";
import type { WallStats } from "@/lib/fleetopsx/wall-stats";
import type { StoreOverview } from "@/lib/fleetopsx/store-overview";
import type { PeriodKind } from "@/lib/fleetopsx/period";
import { formatMoney } from "@/lib/fleetopsx/lubricant";

/**
 * THE EXECUTIVE TELEMETRY WALL.
 *
 * The MD's screen, not the Transport Manager's. It is drawn on a fixed 1600×900
 * canvas — the 16:9 shape of the boardroom display — and the route scales that
 * canvas to whatever the television actually is, so the layout never reflows
 * into a phone shape on a wall-mounted screen. No sidebar, no scrolling, no
 * dialogs: every figure the meeting asked for is visible in one frame, and the
 * only interaction is the Day / Month window.
 *
 * The numbers are the TM board's numbers (see lib/fleetopsx/wall-stats.ts): the
 * wall is a second LAYOUT of one truth, never a second calculation of it.
 */

const INK = "#1B2432";
const MUTED = "#8E95A1";
const LINE = "#E4E6EA";
const CARD = "#FFFFFF";
const PURPLE = "#7C4DFF";
const GREEN = "#22B573";
const RED = "#ED351D";
const AMBER = "#F5A623";
const BLUE = "#2F80ED";
const CYAN = "#30B0C7";

/** Every figure on the board that has rows behind it, for the TM's drill. */
export type DrillKey =
  | "requests"
  | "pending"
  | "seen"
  | "scheduled"
  | "inTransit"
  | "completed"
  | "declined"
  | "returned"
  | "cost-direct"
  | "cost-indirect"
  | "cost-total"
  | "diesel-today"
  | "diesel-month"
  | "fleet"
  | "staff";

type Props = {
  stats: WallStats | null;
  /**
   * THE TRANSPORT MANAGER'S COPY OF THE SAME BOARD (owner word, 20 Nov 2026).
   *
   * The Director reads this wall as glass: nothing on it is clickable. The TM
   * asked for the same screen and for every card to still DO something, so the
   * cards hand their key back here and his page opens the rows behind the
   * figure. No handler — the wall's own case — and the cards stay inert.
   */
  onDrill?: (key: DrillKey) => void;
  /** Tank at its blend + shelf at its average — the asset side of Total Cost. */
  assets?: {
    tankValue: number;
    storeValue: number;
    total: number;
    unpricedLines: number;
  } | null;
  /**
   * THE STORE ON THE BOARD (owner word, 22 Nov 2026): valuation at WAC, the
   * month's disbursed value, the low/stockout counts and the requests still
   * waiting — the card that took the Workforce Utilization pie's place.
   */
  store?: StoreOverview | null;
  /** Present only on the TM's board: the card opens the full store dashboard. */
  onOpenStore?: () => void;
  clock: Date | null;
  periodKind: PeriodKind;
  onSelectPeriod: (kind: PeriodKind) => void;
  /**
   * CUSTOM MEANS CUSTOM (owner word, 17 Nov 2026).
   *
   * The Custom button used to switch the board onto a hard-coded "last seven
   * days" and there was no field anywhere to change it — the meeting asked for
   * 1–15 September and the wall decided for itself. The band now carries the two
   * dates and the window follows whatever is typed.
   */
  customFrom: string;
  customTo: string;
  onSelectCustom: (from: string, to: string) => void;
  loading: boolean;
  error?: string | null;
  /**
   * How fresh the board is. A wall left running for days can lose its link or
   * its session; it says so on the glass instead of silently showing yesterday's
   * numbers as if they were today's.
   */
  connection?: {
    state: "live" | "reconnecting" | "signed-out";
    updatedAt: Date | null;
  };
};

const money = (value: number) => formatMoney(Math.round(Number(value ?? 0)));const litres = (value: number) =>
  `${Math.round(Number(value ?? 0)).toLocaleString("en-NG")} L`;
const longDate = (d: Date | null) =>
  d
    ? d.toLocaleDateString("en-GB", { weekday: "long", day: "2-digit", month: "long", year: "numeric" })
    : "—";
const shortTime = (d: Date | null) =>
  d ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "—";

function Card({
  title,
  icon,
  children,
  accent = "#DFE3E8",
  className = "",
  onClick,
}: {
  title?: string;
  icon?: ReactNode;
  children: ReactNode;
  accent?: string;
  className?: string;
  /** Present only on the TM's board — the wall passes nothing and stays glass. */
  onClick?: () => void;
}) {
  return (
    <div
      className={`flex flex-col rounded-[10px] border bg-white ${className} ${
        onClick ? "cursor-pointer transition-colors hover:border-[#BFC6D2]" : ""
      }`}
      style={{ borderColor: LINE }}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      {title ? (
        <div className="flex items-center gap-2 border-b px-3 py-2" style={{ borderColor: LINE }}>
          <span
            className="flex size-5 items-center justify-center rounded-[5px]"
            style={{ backgroundColor: `${accent}22`, color: accent === "#DFE3E8" ? MUTED : accent }}
          >
            {icon}
          </span>
          <span
            className="text-[10px] font-semibold tracking-[0.09em] uppercase"
            style={{ color: MUTED }}
          >
            {title}
          </span>
        </div>
      ) : null}
      <div className="flex-1 px-2.5 py-1.5">{children}</div>
    </div>
  );
}

function Dot({ color }: { color: string }) {
  return <span className="inline-block size-2 rounded-full" style={{ backgroundColor: color }} />;
}

/** Donut built from a conic gradient — no chart library on a TV wall. */
function Donut({
  slices,
  centerTop,
  centerBottom,
  size = 92,
}: {
  slices: { value: number; color: string }[];
  /** Optional: a ring can speak for itself, with an empty white centre. */
  centerTop?: string;
  centerBottom?: string;
  size?: number;
}) {
  const total = slices.reduce((sum, s) => sum + Math.max(0, s.value), 0);
  let at = 0;
  const stops: string[] = [];
  for (const slice of slices) {
    const share = total > 0 ? (Math.max(0, slice.value) / total) * 100 : 0;
    stops.push(`${slice.color} ${at}% ${at + share}%`);
    at += share;
  }
  const background =
    total > 0 ? `conic-gradient(${stops.join(", ")})` : `conic-gradient(#EDEFF2 0% 100%)`;
  return (
    <div
      className="relative grid place-items-center rounded-full"
      style={{ width: size, height: size, background }}
    >
      <div
        className="grid place-items-center rounded-full bg-white text-center"
        style={{ width: size * 0.62, height: size * 0.62 }}
      >
        <div className="-mt-0.5">
          {centerTop ? (
            <div className="text-[13px] font-bold leading-none" style={{ color: INK }}>
              {centerTop}
            </div>
          ) : null}
          {centerBottom ? (
            <div className="mt-0.5 text-[8px] font-medium" style={{ color: MUTED }}>
              {centerBottom}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function StatRow({
  label,
  value,
  color = INK,
  bold,
  onClick,
}: {
  label: string;
  value: ReactNode;
  color?: string;
  bold?: boolean;
  onClick?: () => void;
}) {
  return (
    <div
      className={`flex items-baseline justify-between py-[1.5px] ${
        onClick ? "cursor-pointer rounded-sm hover:bg-[#F5F6F8]" : ""
      }`}
      onClick={onClick}
    >
      <span className="text-[11px] font-semibold" style={{ color: MUTED }}>
        {label}
      </span>
      <span
        className={`text-[11px] tabular-nums ${bold ? "font-bold" : "font-semibold"}`}
        style={{ color }}
      >
        {value}
      </span>
    </div>
  );
}

/** The trajectory strip: two bar series and the diesel line over the window. */
function Trajectory({ points }: { points: WallStats["points"] }) {
  const width = 880;
  // Short enough that the strip beneath it (committed vs poured) sits INSIDE
  // the card's 196px box instead of spilling into the gap below it.
  const height = 116;
  const padding = { left: 30, right: 12, top: 12, bottom: 20 };
  const plotW = width - padding.left - padding.right;
  const plotH = height - padding.top - padding.bottom;
  const maxBar = Math.max(1, ...points.map((p) => Math.max(p.dispatched, p.requested)));
  const maxDiesel = Math.max(1, ...points.map((p) => p.diesel));
  const step = plotW / Math.max(1, points.length);
  const barW = Math.max(6, Math.min(16, step * 0.32));
  const yOfDiesel = (v: number) => padding.top + plotH - (v / maxDiesel) * plotH;
  const line = points
    .map((p, i) => `${padding.left + step * i + step / 2},${yOfDiesel(p.diesel)}`)
    .join(" ");

  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
      {[0, 0.5, 1].map((f) => (
        <line
          key={f}
          x1={padding.left}
          x2={width - padding.right}
          y1={padding.top + plotH * f}
          y2={padding.top + plotH * f}
          stroke="#F0F1F3"
          strokeWidth={1}
        />
      ))}
      {points.map((p, i) => {
        const x = padding.left + step * i + step / 2;
        const dH = (p.dispatched / maxBar) * plotH;
        const rH = (p.requested / maxBar) * plotH;
        return (
          <g key={p.label}>
            <rect
              x={x - barW - 2}
              y={padding.top + plotH - dH}
              width={barW}
              height={Math.max(1, dH)}
              fill={INK}
              rx={1.5}
            />
            <rect
              x={x + 2}
              y={padding.top + plotH - rH}
              width={barW}
              height={Math.max(1, rH)}
              fill={RED}
              rx={1.5}
            />
            <text
              x={x}
              y={height - 5}
              textAnchor="middle"
              fontSize={9}
              fill={MUTED}
              fontFamily="inherit"
            >
              {p.label}
            </text>
          </g>
        );
      })}
      <polyline points={line} fill="none" stroke={AMBER} strokeWidth={1.8} />
      {points.map((p, i) => (
        <circle
          key={`${p.label}-dot`}
          cx={padding.left + step * i + step / 2}
          cy={yOfDiesel(p.diesel)}
          r={2.6}
          fill="#fff"
          stroke={AMBER}
          strokeWidth={1.6}
        />
      ))}
    </svg>
  );
}

function ConversionBar({
  label,
  value,
  max,
  color,
}: {
  label: string;
  value: number;
  max: number;
  color: string;
}) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className="flex items-center gap-2">
      <span className="w-[66px] text-[9px]" style={{ color: MUTED }}>
        {label}
      </span>
      <span className="relative h-[6px] flex-1 overflow-hidden rounded-full bg-[#EEEFF2]">
        <span
          className="absolute inset-y-0 left-0 rounded-full"
          style={{ width: `${pct}%`, backgroundColor: color }}
        />
      </span>
      <span className="w-5 text-right text-[9px] font-semibold tabular-nums" style={{ color: INK }}>
        {value}
      </span>
    </div>
  );
}

export function TelemetryWall({
  stats,
  onDrill,
  assets,
  store,
  onOpenStore,
  clock,
  periodKind,
  onSelectPeriod,
  customFrom,
  customTo,
  onSelectCustom,
  loading,
  error,
  connection,
}: Props) {
  if (!stats) {
    return (
      <div className="grid h-[900px] w-[1600px] place-items-center bg-[#F1F2F4]">
        <div className="max-w-[520px] text-center">
          {error ? null : (
            <div className="mx-auto mb-3 size-8 animate-spin rounded-full border-2 border-[#D5D9DF] border-t-[#1B2432]" />
          )}
          <p className="text-[13px] font-medium" style={{ color: MUTED }}>
            {error || (loading ? "Reading the live operation…" : "No data for this window")}
          </p>
        </div>
      </div>
    );
  }

  const { fleet, staff, activity, diesel, live, requests, cost, pipeline } = stats;
  /*
   * TILL DATE — THE WHOLE DESK, NOT THIS MORNING (owner word, 20 Nov 2026).
   *
   * Every number on the Partner Requests column and in the band is the life of
   * the board: 955 raised, 784 completed, 25 seen. The window buttons still
   * drive the trajectory chart and the money below, but they no longer make the
   * request figures mean "today", so no row carries a window word any more —
   * a reader adding the rows up now gets the figure above them.
   */
  const transitTotal = Math.max(1, live.inTransit);
  const statusColor: Record<string, string> = {
    Loaded: BLUE,
    "En Route": PURPLE,
    Offloading: CYAN,
    Returning: GREEN,
    Delayed: AMBER,
  };
  return (
    <div className="flex h-full min-h-[900px] w-full flex-col bg-[#F1F2F4] px-4 pb-2.5 pt-2">
      {/* ------------------------------------------------------------ header */}
      <header className="flex h-[48px] shrink-0 items-center justify-between rounded-[10px] border border-[#E4E6EA] bg-white px-4">
        <div className="flex items-center gap-3">
          <img
            src="/figma/petroline-logo.png"
            alt="Petroline"
            className="h-8 w-[96px] shrink-0 object-contain"
          />
          <span className="text-[19px] font-semibold tracking-[-0.01em]" style={{ color: INK }}>
            Live Operations Dashboard
          </span>
          <span
            className="ml-1 flex items-center gap-1.5 rounded-full border px-2 py-[3px] text-[10px] font-medium"
            style={{ borderColor: LINE, color: MUTED }}
          >
            <Dot color={GREEN} />
            Widescreen Executive Telemetry Wall
          </span>
        </div>
        <div className="flex items-center gap-0 text-[12px]">
          <span className="px-3 font-semibold" style={{ color: INK }}>
            {fleet.heads.toLocaleString("en-NG")} Fleet Unit
          </span>
          <span className="h-4 w-px" style={{ backgroundColor: LINE }} />
          <span className="px-3 font-semibold" style={{ color: INK }}>
            {staff.total.toLocaleString("en-NG")} Drivers
          </span>
          <span className="h-4 w-px" style={{ backgroundColor: LINE }} />
          <span className="px-3 font-semibold" style={{ color: PURPLE }}>
            {live.inTransit.toLocaleString("en-NG")} In Transit
          </span>
        </div>
      </header>

      {/* ------------------------------------- band + trajectory (row two) */}
      <div className="mt-2.5 flex h-[196px] shrink-0 gap-3">
        <section
          className="flex w-[648px] flex-col justify-between rounded-[10px] px-4 py-3 text-white"
          style={{ backgroundColor: "#101828" }}
        >
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-[20px] font-semibold">Live Operations Dashboard</h2>
              <img
                src="/figma/petroline-logo.png"
                alt=""
                className="ml-1 h-4 w-12 shrink-0 object-contain opacity-70"
              />
            </div>
            <div className="mt-2 flex items-center gap-3 text-[12px]" style={{ color: "#C3C9D4" }}>
              <span className="flex items-center gap-1.5">
                <CalendarDays size={13} /> {longDate(clock)}
              </span>
              <span className="flex items-center gap-1.5">
                <Clock size={13} /> {shortTime(clock)}
              </span>
              {connection?.state === "signed-out" ? (
                <span className="flex items-center gap-1.5" style={{ color: "#FF9A8A" }}>
                  <Dot color={RED} /> Session ended{connection.updatedAt ? ` · showing ${shortTime(connection.updatedAt)}` : ""}
                </span>
              ) : connection?.state === "reconnecting" ? (
                <span className="flex items-center gap-1.5" style={{ color: "#FFD79A" }}>
                  <Dot color={AMBER} /> Reconnecting{connection.updatedAt ? ` · showing ${shortTime(connection.updatedAt)}` : ""}
                </span>
              ) : (
                <span className="flex items-center gap-1.5" style={{ color: "#8CE0B4" }}>
                  <Dot color={GREEN} /> Live
                  {connection?.updatedAt ? ` · ${shortTime(connection.updatedAt)}` : ""}
                </span>
              )}
            </div>
          </div>

          <div className="mt-2 space-y-1 text-[12.5px]">
            <div className="flex items-center justify-between border-b pb-1" style={{ borderColor: "#222C3C" }}>
              <span className="flex items-center gap-2" style={{ color: "#C3C9D4" }}>
                <ClipboardList size={13} /> Till date:
              </span>
              <span className="font-semibold text-white">
                {activity.requests} Raised <span style={{ color: "#5A6474" }}>•</span>{" "}
                {activity.dispatched} Dispatched
              </span>
            </div>
            <div
              className={`flex items-center justify-between ${onDrill ? "cursor-pointer" : ""}`}
              style={{ color: "#C3C9D4" }}
              onClick={onDrill ? () => onDrill("diesel-today") : undefined}
            >
              <span className="flex items-center gap-2">
                <Fuel size={13} /> Diesel Today:
              </span>
              <span className="font-semibold text-white">
                {litres(diesel.dayLitres)} ({money(diesel.dayCost)})
              </span>
            </div>
            <div
              className={`flex items-center justify-between ${onDrill ? "cursor-pointer" : ""}`}
              style={{ color: "#C3C9D4" }}
              onClick={onDrill ? () => onDrill("diesel-month") : undefined}
            >
              <span className="flex items-center gap-2">
                <Fuel size={13} /> Diesel this Month:
              </span>
              <span className="font-semibold text-white">
                {litres(diesel.monthLitres)} ({money(diesel.monthCost)})
              </span>
            </div>
          </div>

          <div className="mt-3 flex items-center gap-1.5">
            {(["day", "month", "custom"] as PeriodKind[]).map((kind) => (
              <button
                key={kind}
                type="button"
                onClick={() => onSelectPeriod(kind)}
                className="rounded-[6px] px-3 py-1 text-[11px] font-semibold capitalize transition-colors"
                style={
                  periodKind === kind
                    ? { backgroundColor: "#FFFFFF", color: INK }
                    : { backgroundColor: "#1F2937", color: "#C3C9D4" }
                }
              >
                {kind}
              </button>
            ))}
            {periodKind === "custom" ? (
              <span className="ml-1 flex items-center gap-1.5">
                <input
                  type="date"
                  value={customFrom}
                  max={customTo || undefined}
                  onChange={(e) => onSelectCustom(e.target.value, customTo)}
                  aria-label="Window start"
                  className="rounded-[6px] border-0 bg-[#1F2937] px-2 py-1 text-[11px] font-semibold text-white outline-none"
                />
                <span className="text-[10px]" style={{ color: "#7C8798" }}>to</span>
                <input
                  type="date"
                  value={customTo}
                  min={customFrom || undefined}
                  onChange={(e) => onSelectCustom(customFrom, e.target.value)}
                  aria-label="Window end"
                  className="rounded-[6px] border-0 bg-[#1F2937] px-2 py-1 text-[11px] font-semibold text-white outline-none"
                />
              </span>
            ) : null}
            <span className="ml-2 text-[10px]" style={{ color: "#7C8798" }}>
              Window for every figure below
            </span>
          </div>
        </section>

        <section
          className="flex flex-1 flex-col rounded-[10px] border bg-white px-4 pb-1 pt-3"
          style={{ borderColor: LINE }}
        >
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: INK }}>
              <span style={{ color: AMBER }}>↗</span> Dispatch and Diesel Trajectory
            </h3>
            <div className="flex items-center gap-4 text-[10px]" style={{ color: MUTED }}>
              <span className="flex items-center gap-1.5">
                <Dot color={INK} /> Dispatched
              </span>
              <span className="flex items-center gap-1.5">
                <Dot color={RED} /> Requested
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-[2px] w-4" style={{ backgroundColor: AMBER }} /> Diesel (Litres)
              </span>
            </div>
          </div>
          <div className="mt-1 flex-1">
            <Trajectory points={stats.points} />
          </div>
          <div className="mt-1 border-t pt-2" style={{ borderColor: LINE }}>
            <div className="flex items-center gap-2 text-[10px]" style={{ color: MUTED }}>
              <span style={{ color: AMBER }}>↯</span>
              <span className="font-semibold" style={{ color: INK }}>
                Fleet Transit ({live.inTransit} Active)
              </span>
              <span className="relative ml-2 h-[8px] flex-1 overflow-hidden rounded-full bg-[#EEEFF2]">
                {live.inTransitByStatus.map((row, i) => {
                  const share = (row.count / transitTotal) * 100;
                  const offset = live.inTransitByStatus
                    .slice(0, i)
                    .reduce((sum, r) => sum + (r.count / transitTotal) * 100, 0);
                  return (
                    <span
                      key={row.status}
                      className="absolute inset-y-0"
                      style={{
                        left: `${offset}%`,
                        width: `${share}%`,
                        backgroundColor: statusColor[row.status] ?? MUTED,
                      }}
                    />
                  );
                })}
              </span>
              <span className="ml-2 flex items-center gap-3">
                {live.inTransitByStatus.map((row) => (
                  <span key={row.status} className="flex items-center gap-1">
                    <Dot color={statusColor[row.status] ?? MUTED} /> {row.count} {row.status}
                  </span>
                ))}
              </span>
            </div>
          </div>
        </section>
      </div>

      {/* ------------------------------------------------- four columns */}
      {/* No fixed height: the four columns are as tall as what they hold, so a
          busier day makes the board taller instead of clipping the last row.
          The wall measures this and scales the whole thing to the screen. */}
      {/* The four desks share whatever width the screen gives the board, in the
          same proportions the 1600-wide design used. */}
      <div className="mt-2.5 grid flex-1 grid-cols-[1.055fr_1.007fr_1.001fr_1.055fr] gap-2.5">
        {/* ------------------------------------------------ partner requests */}
        <div className="flex min-h-0 flex-col gap-3">
          <Card
            title="Partner Requests"
            icon={<ClipboardList size={11} />}
            className="min-h-0"
            onClick={onDrill ? () => onDrill("requests") : undefined}
          >
            <div className="flex items-baseline gap-2">
              <span className="text-[26px] font-bold leading-none" style={{ color: INK }}>
                {requests.total}
              </span>
              {/* Owner word, 20 Nov 2026: the small labels on the wall read too
                  faint on a TV — every one of them is a notch larger and
                  heavier, so the figure and its meaning carry the same weight. */}
              <span className="text-[11px] font-semibold" style={{ color: MUTED }}>
                Raised till date
              </span>
            </div>
            <div className="mt-2 border-t pt-1" style={{ borderColor: LINE }}>
              {/* These rows are NOT a split of the number above: they are the
                  desk as it stands now (owner's read, 17 Nov 2026). The
                  "Desk as it stands now · live" strip that used to sit here was
                  taken out on the owner's word, 20 Nov 2026 — the card's own
                  heading already says the figures are live. */}
              <StatRow
                label="Pending:"
                value={requests.pending}
                onClick={onDrill ? () => onDrill("pending") : undefined}
              />
              <StatRow
                label="Seen:"
                value={requests.seen}
                onClick={onDrill ? () => onDrill("seen") : undefined}
              />
              <StatRow
                label="Scheduled:"
                value={requests.scheduled}
                onClick={onDrill ? () => onDrill("scheduled") : undefined}
              />
              <StatRow
                label="In transit:"
                value={requests.inTransit}
                onClick={onDrill ? () => onDrill("inTransit") : undefined}
              />
              {/* Events too: till date, like the figure above them. Declined
                  is gone from the card (owner word, 20 Nov 2026) — the desk
                  reads the work it is carrying, not the requests it refused. */}
              <StatRow
                label="Completed till date:"
                value={requests.completed}
                onClick={onDrill ? () => onDrill("completed") : undefined}
              />
              {requests.returned > 0 ? (
                <StatRow
                  label="Sent back:"
                  value={requests.returned}
                  color={AMBER}
                  onClick={onDrill ? () => onDrill("returned") : undefined}
                />
              ) : null}
            </div>
          </Card>

          <Card
            title="In Transit"
            icon={<ClipboardList size={11} />}
            accent={PURPLE}
            onClick={onDrill ? () => onDrill("inTransit") : undefined}
          >
            <div className="flex items-baseline gap-2">
              <span className="text-[26px] font-bold leading-none" style={{ color: INK }}>
                {live.inTransit}
              </span>
              <span className="text-[10px]" style={{ color: MUTED }}>
                On the road now
              </span>
            </div>
            <div className="mt-1.5 border-t pt-1" style={{ borderColor: LINE }}>
              {live.inTransitByStatus.map((row) => (
                <StatRow
                  key={row.status}
                  label={`${row.status}:`}
                  value={row.count}
                  onClick={onDrill ? () => onDrill("inTransit") : undefined}
                />
              ))}
            </div>
          </Card>

          <div className="grid grid-cols-2 gap-3">
            <Card
              accent={GREEN}
              onClick={onDrill ? () => onDrill("scheduled") : undefined}
            >
              <div className="text-[26px] font-bold leading-none" style={{ color: INK }}>
                {live.scheduled}
              </div>
              <div className="mt-1 text-[9px]" style={{ color: MUTED }}>
                On the dispatch board
              </div>
            </Card>
            <Card
              accent={BLUE}
              onClick={onDrill ? () => onDrill("completed") : undefined}
            >
              <div className="text-[26px] font-bold leading-none" style={{ color: INK }}>
                {activity.completed}
              </div>
              {/* Till date: every dispatch the yard has ever closed (784 on
                  20 Nov 2026), not the handful that finished this morning. */}
              <div className="mt-1 text-[9px]" style={{ color: MUTED }}>
                Dispatches finished
              </div>
            </Card>
          </div>

          <Card title="Request Pipeline Conversion" className="min-h-0 flex-1">
            <div className="space-y-[7px] pt-1">
              <ConversionBar label="Received" value={pipeline.received} max={Math.max(1, pipeline.received)} color={INK} />
              <ConversionBar
                label="In Transit"
                value={pipeline.inTransit}
                max={Math.max(1, pipeline.received)}
                color={PURPLE}
              />
              <ConversionBar
                label="Completed"
                value={pipeline.completed}
                max={Math.max(1, pipeline.received)}
                color={GREEN}
              />
              <ConversionBar
                label="Scheduled"
                value={pipeline.scheduled}
                max={Math.max(1, pipeline.received)}
                color={BLUE}
              />
            </div>
          </Card>
        </div>

        {/* ------------------------------------------------------ cost board */}
        <div className="flex min-h-0 flex-col gap-3">
          <div
            className={`rounded-[10px] border bg-white px-3 py-2.5 ${
              onDrill ? "cursor-pointer transition-colors hover:border-[#BFC6D2]" : ""
            }`}
            style={{ borderColor: LINE }}
            // Total cost opens BOTH sides (owner report, 25 Nov 2026): it used
            // to open the Direct drawer, whose rows could never add up to a
            // figure that also carries Indirect.
            onClick={onDrill ? () => onDrill("cost-total") : undefined}
          >
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-[0.08em]" style={{ color: MUTED }}>
                  Total Cost
                </div>
                <div className="mt-1 text-[24px] font-bold leading-none" style={{ color: INK }}>
                  {money(cost.total)}
                </div>
                <div className="mt-1 text-[9px]" style={{ color: MUTED }}>
                  Direct + Indirect
                </div>
                {/*
                  THE ASSET SIDE (18 Nov 2026). Fuel and parts are the largest
                  working capital this business carries, and neither number had
                  ever been on the wall — the MD read what the operation spent
                  without seeing what it is holding.
                */}
                {assets && assets.total > 0 ? (
                  <div
                    className="mt-1 truncate text-[9px] font-semibold"
                    style={{ color: MUTED }}
                    title={`Tank ${money(assets.tankValue)} · shelf ${money(assets.storeValue)}`}
                  >
                    Fuel &amp; parts held {money(assets.total)} · tank {money(assets.tankValue)} · shelf{" "}
                    {money(assets.storeValue)}
                  </div>
                ) : null}
              </div>
              <span
                className="grid size-7 place-items-center rounded-[6px]"
                style={{ backgroundColor: "#E8F8EF", color: GREEN }}
              >
                <ClipboardList size={13} />
              </span>
            </div>
          </div>

          <Card
            title="Direct Cost"
            accent={PURPLE}
            className="min-h-0"
            onClick={onDrill ? () => onDrill("cost-direct") : undefined}
          >
            <div className="flex items-center gap-3">
              <div className="flex-1">
                <div className="text-[20px] font-bold leading-none" style={{ color: INK }}>
                  {money(cost.direct)}
                </div>
                <div className="mt-2 space-y-1 border-t pt-1" style={{ borderColor: LINE }}>
                  <StatRow label="Road:" value={money(cost.road)} />
                  <StatRow label="Diesel:" value={money(cost.diesel)} />
                  <StatRow label="Gas:" value={money(cost.gas)} />
                </div>
              </div>
              {/* The ring shows the split at a glance; the figure in its middle
                  was already written beside it, so the centre stays empty. */}
              <div className="flex flex-col items-center gap-1.5">
                <Donut
                  size={84}
                  slices={[
                    { value: cost.road, color: BLUE },
                    { value: cost.diesel, color: AMBER },
                    { value: cost.gas, color: GREEN },
                  ]}
                />
                <div className="flex items-center gap-2 text-[8px]" style={{ color: MUTED }}>
                  <span className="flex items-center gap-1">
                    <Dot color={BLUE} /> Road
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={AMBER} /> Diesel
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={GREEN} /> Gas
                  </span>
                </div>
              </div>
            </div>
          </Card>

          <Card
            title="Indirect Cost"
            accent={BLUE}
            className="min-h-0 flex-1"
            onClick={onDrill ? () => onDrill("cost-indirect") : undefined}
          >
            <div className="flex items-start gap-3">
              <div className="flex-1">
                <div className="text-[20px] font-bold leading-none" style={{ color: INK }}>
                  {money(cost.indirect)}
                </div>
                <div className="mt-2 space-y-[3px] border-t pt-1" style={{ borderColor: LINE }}>
                  <StatRow label="External Labour:" value={money(cost.labour)} />
                  <StatRow label="Spares:" value={money(cost.spares)} />
                  <StatRow label="Tyres:" value={money(cost.tyres)} />
                  <StatRow label="Lubricant:" value={money(cost.lubricant)} />
                  <StatRow label="Battery:" value={money(cost.battery)} />
                  <StatRow label="Rim:" value={money(cost.rim)} />
                  {/*
                    OTHER IS THE EXPENSE LEDGER (18 Nov 2026). Insurance, police
                    claims and medical never reached this board — the row could
                    only ever read ₦0 while Accounts counted them — so Indirect
                    and Total Cost were store-and-workshop figures wearing the
                    whole operation's label.
                  */}
                  <StatRow label="Other:" value={money(cost.other)} />
                </div>
              </div>
              <div className="flex flex-col items-center gap-1.5 pt-1">
                <Donut
                  size={80}
                  slices={[
                    { value: cost.labour, color: BLUE },
                    { value: cost.spares, color: AMBER },
                    { value: cost.tyres, color: RED },
                    { value: cost.lubricant, color: GREEN },
                    { value: cost.battery, color: PURPLE },
                    { value: cost.rim, color: CYAN },
                    { value: cost.other, color: MUTED },
                  ]}
                  /* The total is already the card's headline — printing it
                     again inside the ring read as a second, competing figure
                     (owner word, 20 Nov 2026). The ring shows the split only. */
                />
                <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[8px]" style={{ color: MUTED }}>
                  <span className="flex items-center gap-1">
                    <Dot color={BLUE} /> Labour
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={AMBER} /> Spares
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={RED} /> Tyres
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={GREEN} /> Lubricant
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={PURPLE} /> Battery
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={CYAN} /> Rim
                  </span>
                  <span className="flex items-center gap-1">
                    <Dot color={MUTED} /> Other
                  </span>
                </div>
              </div>
            </div>
          </Card>
        </div>

        {/* ---------------------------------------------------- fleet registry */}
        <div className="flex min-h-0 flex-col gap-3">
          <Card
            title="Fleet Registry"
            icon={<Wrench size={11} />}
            className="min-h-0"
            onClick={onDrill ? () => onDrill("fleet") : undefined}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="text-[10px]" style={{ color: MUTED }}>
                  Total Number
                </div>
                {/* A truck IS a head (owner word, 17 Nov 2026): the registry total
                    counts heads only, so it agrees with the fleet count in the
                    header. Tails are stock beneath a head and are shown apart. */}
                <div className="text-[24px] font-bold leading-none" style={{ color: INK }}>
                  {fleet.heads}
                </div>
                <div className="text-[9px]" style={{ color: MUTED }}>
                  Truck Heads
                </div>
              </div>
              {/* The big number IS the heads count, so the block beside it names
                  only what the number does not: the tails under those heads. */}
              <div className="text-right">
                <div className="text-[9px]" style={{ color: MUTED }}>
                  Tails
                </div>
                <div className="text-[15px] font-bold" style={{ color: INK }}>
                  {fleet.tails}
                </div>
              </div>
            </div>
          </Card>

          <div className="grid grid-cols-2 gap-3">
            <Card accent={GREEN}>
              <div className="text-[9px] uppercase tracking-[0.06em]" style={{ color: MUTED }}>
                Available
              </div>
              <div className="text-[22px] font-bold leading-none" style={{ color: GREEN }}>
                {fleet.available.heads + fleet.available.tails}
              </div>
              <div className="text-[8px]" style={{ color: MUTED }}>
                Ready/Passed Check-up
              </div>
              <div className="mt-1.5 flex justify-between border-t pt-1 text-[9px]" style={{ borderColor: LINE, color: MUTED }}>
                <span>
                  Heads: <b style={{ color: INK }}>{fleet.available.heads}</b>
                </span>
                <span>
                  Tails: <b style={{ color: INK }}>{fleet.available.tails}</b>
                </span>
              </div>
            </Card>
            <Card accent={BLUE}>
              <div className="text-[9px] uppercase tracking-[0.06em]" style={{ color: MUTED }}>
                Under Check-up
              </div>
              <div className="text-[22px] font-bold leading-none" style={{ color: INK }}>
                {fleet.checkUp.heads + fleet.checkUp.tails}
              </div>
              <div className="text-[8px]" style={{ color: MUTED }}>
                In Engineering
              </div>
              <div className="mt-1.5 flex justify-between border-t pt-1 text-[9px]" style={{ borderColor: LINE, color: MUTED }}>
                <span>
                  Heads: <b style={{ color: INK }}>{fleet.checkUp.heads}</b>
                </span>
                <span>
                  Tails: <b style={{ color: INK }}>{fleet.checkUp.tails}</b>
                </span>
              </div>
            </Card>
            <Card accent={AMBER}>
              <div className="text-[9px] uppercase tracking-[0.06em]" style={{ color: MUTED }}>
                Under Maintenance
              </div>
              <div className="text-[22px] font-bold leading-none" style={{ color: INK }}>
                {fleet.maintenance.heads + fleet.maintenance.tails}
              </div>
              <div className="text-[8px]" style={{ color: MUTED }}>
                Under Repair
              </div>
              <div className="mt-1.5 flex justify-between border-t pt-1 text-[9px]" style={{ borderColor: LINE, color: MUTED }}>
                <span>
                  Heads: <b style={{ color: INK }}>{fleet.maintenance.heads}</b>
                </span>
                <span>
                  Tails: <b style={{ color: INK }}>{fleet.maintenance.tails}</b>
                </span>
              </div>
            </Card>
            <Card accent={RED}>
              <div className="text-[9px] uppercase tracking-[0.06em]" style={{ color: MUTED }}>
                Accident
              </div>
              <div className="text-[22px] font-bold leading-none" style={{ color: INK }}>
                {fleet.accident.heads + fleet.accident.tails}
              </div>
              <div className="text-[8px]" style={{ color: MUTED }}>
                Out of Order
              </div>
              <div className="mt-1.5 flex justify-between border-t pt-1 text-[9px]" style={{ borderColor: LINE, color: MUTED }}>
                <span>
                  Heads: <b style={{ color: INK }}>{fleet.accident.heads}</b>
                </span>
                <span>
                  Tails: <b style={{ color: INK }}>{fleet.accident.tails}</b>
                </span>
              </div>
            </Card>
          </div>

          <Card title="Heads vs Tails Fleet Chart" className="min-h-0 flex-1">
            <div className="grid h-full grid-cols-5 gap-2 pb-1">
              {[
                { label: "Total", heads: fleet.heads, tails: fleet.tails, color: BLUE },
                { label: "Available", heads: fleet.available.heads, tails: fleet.available.tails, color: GREEN },
                { label: "Check-up", heads: fleet.checkUp.heads, tails: fleet.checkUp.tails, color: PURPLE },
                { label: "Maintenance", heads: fleet.maintenance.heads, tails: fleet.maintenance.tails, color: AMBER },
                { label: "Accident", heads: fleet.accident.heads, tails: fleet.accident.tails, color: RED },
              ].map((group) => {
                const max = Math.max(1, group.heads, group.tails);
                return (
                  <div key={group.label} className="flex flex-col items-center justify-end gap-1">
                    {/* THE BARS GROW INTO THE CARD (20 Nov 2026). A fixed
                        58px block left two-thirds of this panel blank on a
                        tall screen; the group now takes whatever height the
                        card gives it, still relative to the tallest pair. */}
                    <div className="flex min-h-[58px] w-full flex-1 items-end justify-center gap-1">
                      <span
                        className="w-[10px] rounded-t-[2px]"
                        style={{ height: `${(group.heads / max) * 100}%`, backgroundColor: INK, minHeight: 2 }}
                      />
                      <span
                        className="w-[10px] rounded-t-[2px]"
                        style={{ height: `${(group.tails / max) * 100}%`, backgroundColor: RED, minHeight: 2 }}
                      />
                    </div>
                    <span className="text-[8px]" style={{ color: MUTED }}>
                      {group.label}
                    </span>
                    <span className="text-[8px] font-semibold tabular-nums" style={{ color: group.color }}>
                      {group.heads}/{group.tails}
                    </span>
                  </div>
                );
              })}
            </div>
          </Card>
        </div>

        {/* ------------------------------------------------------ staff roster */}
        <div className="flex min-h-0 flex-col gap-3">
          <Card
            title="Staff Registry (Driver Roster)"
            icon={<Users size={11} />}
            onClick={onDrill ? () => onDrill("staff") : undefined}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="text-[9px]" style={{ color: MUTED }}>
                  Total Number
                </div>
                <div className="text-[24px] font-bold leading-none" style={{ color: INK }}>
                  {staff.total}
                </div>
                <div className="text-[9px]" style={{ color: MUTED }}>
                  Employed Drivers
                </div>
                <div className="mt-1 text-[8px]" style={{ color: AMBER }}>
                  {staff.verifiedPct}% HR VERIFIED
                </div>
                <div className="text-[8px]" style={{ color: MUTED }}>
                  {staff.licenceMissing} with no licence date
                </div>
              </div>
              <div className="rounded-[6px] border px-2 py-1.5 text-right" style={{ borderColor: "#E8F8EF" }}>
                <div className="text-[8px]" style={{ color: MUTED }}>
                  AVAILABLE DRIVERS
                </div>
                <div className="text-[18px] font-bold leading-none" style={{ color: GREEN }}>
                  {staff.available}
                </div>
                <div className="text-[7px]" style={{ color: GREEN }}>
                  INSTANT ASSIGNMENT
                </div>
              </div>
            </div>
          </Card>

          <div className="grid grid-cols-2 gap-3">
            <Card accent={BLUE}>
              <div className="text-[9px]" style={{ color: MUTED }}>
                ON ACTIVE TRIPS
              </div>
              <div className="text-[22px] font-bold leading-none" style={{ color: INK }}>
                {staff.onTrip}
              </div>
              <div className="text-[8px]" style={{ color: MUTED }}>
                In Transit
              </div>
              <div className="mt-1 text-[7px]" style={{ color: BLUE }}>
                LIVE TRACKING
              </div>
            </Card>
            <Card accent={AMBER}>
              <div className="text-[9px]" style={{ color: MUTED }}>
                DRIVERS ON LEAVE
              </div>
              <div className="text-[22px] font-bold leading-none" style={{ color: INK }}>
                {staff.onLeave}
              </div>
              <div className="text-[8px]" style={{ color: MUTED }}>
                Off Duty
              </div>
              <div className="mt-1 text-[7px]" style={{ color: AMBER }}>
                HR SCHEDULED
              </div>
            </Card>
          </div>

          {/*
            STORE & INVENTORY (owner word, 22 Nov 2026).

            This space held the Workforce Utilization donut. The owner struck
            it: the roster above already says who is on a trip, ready or on
            leave, so the ring repeated the three numbers as a picture. The
            board's one missing desk was the store, so the card now carries the
            shelf's value at WAC, the month's disbursements against last month,
            the low/stockout counts, the requests still waiting and the three
            biggest categories. On the TM's board it opens the full Store &
            Inventory dashboard; the Director's wall stays glass.
          */}
          <Card
            title="Store & Inventory"
            icon={<Package size={11} />}
            accent={GREEN}
            className="min-h-0 flex-1"
            onClick={onOpenStore}
          >
            <div className="flex h-full flex-col">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-[8.5px]" style={{ color: MUTED }}>
                    Inventory Value (WAC)
                  </div>
                  <div className="text-[19px] font-bold leading-none" style={{ color: INK }}>
                    {store?.moneyAvailable ? money(store.valuation) : "—"}
                  </div>
                  <div className="mt-0.5 text-[8px]" style={{ color: MUTED }}>
                    {store
                      ? store.moneyAvailable
                        ? `${store.lines.toLocaleString("en-NG")} lines · ${store.units.toLocaleString("en-NG")} units`
                        : "money not available to this session"
                      : "reading the shelf"}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[8.5px]" style={{ color: MUTED }}>
                    This Month
                  </div>
                  <div className="text-[14px] font-bold leading-none" style={{ color: INK }}>
                    {store?.moneyAvailable ? money(store.monthValue) : "—"}
                  </div>
                  <div
                    className="mt-0.5 text-[8px] font-semibold"
                    style={{
                      color:
                        !store || !store.moneyAvailable || store.deltaPct == null
                          ? MUTED
                          : store.deltaPct > 0
                            ? RED
                            : GREEN,
                    }}
                  >
                    {!store
                      ? "no month to compare"
                      : !store.moneyAvailable
                        ? "not available"
                        : store.deltaPct == null
                          ? "no month to compare"
                          : `${store.deltaPct >= 0 ? "+" : ""}${store.deltaPct.toFixed(1)}% vs last`}
                  </div>
                </div>
              </div>

              <div className="mt-1.5 grid grid-cols-3 gap-1.5 border-t pt-1.5" style={{ borderColor: LINE }}>
                {[
                  { label: "LOW STOCK", value: store?.low, color: AMBER },
                  { label: "OUT OF STOCK", value: store?.out, color: RED },
                  { label: "PENDING REQS", value: store?.pending, color: BLUE },
                ].map((tile) => (
                  <div key={tile.label}>
                    <div className="text-[7.5px] leading-[10px]" style={{ color: MUTED }}>
                      {tile.label}
                    </div>
                    <div
                      className="text-[15px] font-bold leading-tight tabular-nums"
                      style={{ color: tile.value ? tile.color : INK }}
                    >
                      {tile.value ?? "—"}
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-1.5 space-y-1 border-t pt-1.5" style={{ borderColor: LINE }}>
                {/* A cost-blind session gets the counts, never a row of ₦0. */}
                {store && !store.moneyAvailable ? (
                  <div className="text-[8px]" style={{ color: MUTED }}>
                    Money is not available to this session.
                  </div>
                ) : null}
                {(store?.moneyAvailable ? store.categories : []).map((row, index) => (
                  <div key={row.name} className="flex items-center gap-1.5 text-[8px]">
                    <span className="w-[72px] truncate" style={{ color: MUTED }}>
                      {row.name}
                    </span>
                    <div className="h-[4px] flex-1 rounded-full" style={{ backgroundColor: "#EFF2F5" }}>
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.max(2, row.share)}%`,
                          backgroundColor: [BLUE, AMBER, CYAN][index % 3],
                        }}
                      />
                    </div>
                    <span
                      className="w-[54px] shrink-0 text-right font-semibold tabular-nums"
                      style={{ color: INK }}
                    >
                      {money(row.value)}
                    </span>
                  </div>
                ))}
                {store && store.moneyAvailable && store.categories.length === 0 ? (
                  <div className="text-[8px]" style={{ color: MUTED }}>
                    Nothing on the shelf.
                  </div>
                ) : null}
              </div>

              {onOpenStore ? (
                <div className="mt-auto pt-1 text-right text-[8px] font-semibold" style={{ color: BLUE }}>
                  Open Store &amp; Inventory →
                </div>
              ) : null}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
