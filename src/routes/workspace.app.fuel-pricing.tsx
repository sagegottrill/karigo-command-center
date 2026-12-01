import { REQUEST_AUTHORIZE_ROLES } from "@/lib/fleetopsx/engineering-helpers";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Fuel, History, TrendingUp, Truck } from "lucide-react";
import {
  authService,
  fuelPriceService,
  lubricantService,
  type FuelPrice,
  type FuelPriceChange,
} from "@/lib/fleetopsx/services";
import type { LubricantRestock } from "@/lib/fleetopsx/lubricant";

export const Route = createFileRoute("/workspace/app/fuel-pricing")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = REQUEST_AUTHORIZE_ROLES;
    if (!authService.getRoles().some((r: any) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  head: () => ({
    meta: [
      { title: "Fuel Pricing | FleetOpsX" },
      {
        name: "description",
        content:
          "Transport Manager sets the price per litre — the tank rate is re-worked on every delivery, and every price change is kept.",
      },
    ],
  }),
  component: FuelPricingPage,
});

const money = (n: number) => `₦${Math.round(n).toLocaleString()}`;
const units = (fuelType: string) => (fuelType === "Gas" ? "KG" : "L");

/** "20 Nov 2026, 14:32" — the Lagos day the change landed on. */
function when(iso: string) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  return d.toLocaleString("en-NG", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function FuelPricingPage() {
  const [rows, setRows] = useState<FuelPrice[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [history, setHistory] = useState<FuelPriceChange[]>([]);
  const [restocks, setRestocks] = useState<LubricantRestock[]>([]);
  const [fuelFilter, setFuelFilter] = useState<"All" | "Diesel" | "Gas">("All");

  const refresh = useCallback(async () => {
    try {
      const [next, historyRows, deliveries] = await Promise.all([
        fuelPriceService.list(),
        // The two history panels are extra detail: a failure there must not
        // blank the price cards the Transport Manager came here to change.
        fuelPriceService.history().catch(() => [] as FuelPriceChange[]),
        lubricantService.restocks().catch(() => [] as LubricantRestock[]),
      ]);
      setRows(next);
      setHistory(historyRows);
      setRestocks(deliveries);
      setDrafts((d) => {
        const merged = { ...d };
        for (const r of next) if (merged[r.fuelType] == null) merged[r.fuelType] = String(r.pricePerLitre);
        return merged;
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load fuel prices.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onRefresh = () => void refresh();
    window.addEventListener("fleetopsx:badges-refresh", onRefresh);
    return () => window.removeEventListener("fleetopsx:badges-refresh", onRefresh);
  }, [refresh]);

  const save = async (fuelType: "Diesel" | "Gas") => {
    const value = Number(drafts[fuelType]);
    if (!Number.isFinite(value) || value <= 0) {
      toast.error(`${fuelType} price must be a positive number (₦ per litre).`);
      return;
    }
    setSaving(fuelType);
    try {
      await fuelPriceService.update(fuelType, value);
      toast.success(
        `${fuelType} price updated to ₦${value.toLocaleString()} per litre. Fleet Operations costs re-price automatically.`,
      );
      window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update fuel price.");
    } finally {
      setSaving(null);
    }
  };

  const shownHistory = history.filter((h) => fuelFilter === "All" || h.fuelType === fuelFilter);
  const shownDeliveries = restocks
    .filter((r) => fuelFilter === "All" || r.fuelType === fuelFilter)
    .slice(0, 100);

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:gap-[30px] md:p-[30px] md:pb-[30px]">
      <div className="flex flex-col gap-[5px]">
        <h2 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#141A1F] md:text-[24px] md:font-medium md:leading-8 md:text-[#1B2432]">
          Fuel Pricing
        </h2>
        <p className="text-[12px] text-[#5C6470] md:text-[11.4px] md:uppercase md:tracking-[0.4px] md:text-[rgba(92,100,112,0.6)]">
          set the price per litre — fleet operations only enters quantity, cost is automatic
        </p>
      </div>

      {loading ? (
        <div className="rounded-[10px] border border-[#E2E5E9] bg-white p-8 text-center text-[14px] text-[#5C6470]">
          Loading fuel prices…
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {(["Diesel", "Gas"] as const).map((t) => {
            const row = rows.find((r) => r.fuelType === t);
            return (
              <div
                key={t}
                className="w-full rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]"
              >
                <div className="mb-4 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <span className="grid size-10 place-items-center rounded-lg bg-[#1B2432]">
                      <Fuel className="size-5 text-white" strokeWidth={1.5} />
                    </span>
                    <div className="flex flex-col">
                      <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">{t}</span>
                      <span className="text-[11px] tracking-[0.4px] text-[#627084]">
                        {row?.updatedBy ? `set by ${row.updatedBy}` : "not set yet"}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 text-[#ED351D]">
                    <TrendingUp className="size-4" strokeWidth={1.75} />
                    <span className="text-[14px] font-bold tabular-nums">
                      {row ? `₦${row.pricePerLitre.toLocaleString()}` : "—"}
                    </span>
                  </div>
                </div>

                <label className="flex flex-col gap-1.5">
                  <span className="text-[13px] font-medium text-[#141A1F]">New price per litre (₦)</span>
                  <div className="flex items-center gap-2.5">
                    <div className="relative flex-1">
                      <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[14px] text-[#5C6470]">₦</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={drafts[t] ?? ""}
                        onChange={(e) => setDrafts((d) => ({ ...d, [t]: e.target.value }))}
                        placeholder={row ? String(row.pricePerLitre) : "e.g. 1800"}
                        className="h-11 w-full rounded border border-[#E2E5E9] bg-white pl-7 pr-3 text-[15px] font-medium text-[#141A1F] outline-none focus:border-[#1B2432]"
                        aria-label={`${t} price per litre`}
                      />
                    </div>
                    <span className="text-[12px] tracking-[0.4px] text-[#627084]">/ L</span>
                  </div>
                </label>

                <button
                  type="button"
                  disabled={saving === t}
                  onClick={() => void save(t)}
                  className="mt-4 flex h-10 w-full items-center justify-center rounded bg-[#ED351D] hover:bg-[#d62e19] px-3 text-[14px] font-medium tracking-[0.4px] text-white disabled:opacity-50"
                >
                  {saving === t ? "Updating…" : `Update ${t} Price`}
                </button>

                <p className="mt-3 text-[11px] leading-4 tracking-[0.4px] text-[#627084]">
                  Fleet Operations sees this rate read-only. A dispatch with quantity 44 L is automatically
                  priced {row ? `₦${(44 * row.pricePerLitre).toLocaleString()}` : "—"}.
                </p>
              </div>
            );
          })}
        </div>
      )}

      {/* THE RULE, IN THE OWNER'S OWN ARITHMETIC. */}
      <section className="rounded-[10px] border border-[#E2E5E9] bg-[#1B2432] px-5 py-4 text-white">
        <h3 className="text-[13px] font-semibold uppercase tracking-[0.08em] text-white/80">
          How a litre's cost is worked out
        </h3>
        <p className="mt-2 text-[12.5px] leading-5 text-white/70">
          Every delivery sets a new rate — the litres still inside at the old price, plus the new litres at the
          price just paid, divided by the total litres. That rate is what the next pour costs, on direct and
          indirect cost alike.
        </p>
        <div className="mt-3 grid gap-2 text-[12px] tabular-nums text-white/90 sm:grid-cols-3">
          <span>10,000 L left × ₦1,700 = ₦17,000,000</span>
          <span>30,000 L bought × ₦1,800 = ₦54,000,000</span>
          <span className="font-semibold text-white">₦71,000,000 ÷ 40,000 L = ₦1,775/L</span>
        </div>
      </section>

      {/* DELIVERIES INTO THE TANK — each one that moved the rate, with the
          before and after so the arithmetic above is checkable line by line. */}
      <section className="rounded-[10px] border border-[#E2E5E9] bg-white shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EEF0F3] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Truck className="size-4 text-[#1B2432]" strokeWidth={1.75} />
            <div className="flex flex-col">
              <h3 className="text-[15px] font-semibold tracking-[0.2px] text-[#1B2432]">Deliveries into the tank</h3>
              <span className="text-[11px] text-[#627084]">
                what each delivery cost, and the rate it left behind for every pour after it
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {(["All", "Diesel", "Gas"] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFuelFilter(f)}
                className={`h-8 rounded px-3 text-[12px] font-medium tracking-[0.2px] transition-colors ${
                  fuelFilter === f
                    ? "bg-[#1B2432] text-white"
                    : "border border-[#E2E5E9] bg-white text-[#5C6470] hover:border-[#C9CFD8]"
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        </div>
        {shownDeliveries.length === 0 ? (
          <p className="px-5 py-6 text-[13px] text-[#5C6470]">
            No deliveries logged yet. A restock with its purchase price appears here and sets the new rate.
          </p>
        ) : (
          <div className="max-h-[460px] overflow-auto">
            <table className="w-full min-w-[820px] text-left">
              <thead className="sticky top-0 bg-white">
                <tr className="border-b border-[#EEF0F3] text-[10px] uppercase tracking-[0.6px] text-[#8A94A3]">
                  <th className="px-5 py-2.5 font-medium">Received</th>
                  <th className="px-3 py-2.5 font-medium">Fuel</th>
                  <th className="px-3 py-2.5 font-medium">Delivery</th>
                  <th className="px-3 py-2.5 text-right font-medium">Litres</th>
                  <th className="px-3 py-2.5 text-right font-medium">Bought at</th>
                  <th className="px-3 py-2.5 text-right font-medium">Value</th>
                  <th className="px-3 py-2.5 text-right font-medium">Rate fuel before</th>
                  <th className="px-5 py-2.5 text-right font-medium">Rate fuel after</th>
                </tr>
              </thead>
              <tbody>
                {shownDeliveries.map((r) => {
                  const litres = Number(r.quantity ?? 0);
                  const bought = Number(r.unitCost ?? 0);
                  const before = Number(r.previousWac ?? 0);
                  const after = Number(r.newWac ?? 0);
                  return (
                    <tr key={r.id} className="border-b border-[#F4F5F7] text-[12.5px] text-[#1B2432] last:border-0">
                      <td className="px-5 py-2.5 whitespace-nowrap tabular-nums text-[#5C6470]">{when(r.createdAt)}</td>
                      <td className="px-3 py-2.5 font-medium">{r.fuelType}</td>
                      <td className="px-3 py-2.5 tabular-nums text-[#5C6470]">{r.reference}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">
                        {Math.round(litres).toLocaleString()} {units(r.fuelType)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{bought > 0 ? money(bought) : "—"}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-[#5C6470]">
                        {bought > 0 ? money(litres * bought) : "—"}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-[#8A94A3]">
                        {before > 0 ? money(before) : "—"}
                      </td>
                      <td className="px-5 py-2.5 text-right font-semibold tabular-nums">
                        {after > 0 ? money(after) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* PRICE-CHANGE HISTORY — every move of the number, whoever or whatever
          moved it. */}
      <section className="rounded-[10px] border border-[#E2E5E9] bg-white shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EEF0F3] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <History className="size-4 text-[#1B2432]" strokeWidth={1.75} />
            <div className="flex flex-col">
              <h3 className="text-[15px] font-semibold tracking-[0.2px] text-[#1B2432]">Price change history</h3>
              <span className="text-[11px] text-[#627084]">
                every rate this fuel has worn, who moved it, and what it was before
              </span>
            </div>
          </div>
        </div>
        {shownHistory.length === 0 ? (
          <p className="px-5 py-6 text-[13px] text-[#5C6470]">
            No price changes recorded yet. The first update you make is the first row here.
          </p>
        ) : (
          <div className="max-h-[520px] overflow-auto">
            <table className="w-full min-w-[760px] text-left">
              <thead className="sticky top-0 bg-white">
                <tr className="border-b border-[#EEF0F3] text-[10px] uppercase tracking-[0.6px] text-[#8A94A3]">
                  <th className="px-5 py-2.5 font-medium">When</th>
                  <th className="px-3 py-2.5 font-medium">Fuel</th>
                  <th className="px-3 py-2.5 text-right font-medium">From</th>
                  <th className="px-3 py-2.5 text-right font-medium">To</th>
                  <th className="px-3 py-2.5 text-right font-medium">Change</th>
                  <th className="px-3 py-2.5 font-medium">Moved by</th>
                  <th className="px-5 py-2.5 font-medium">Cause</th>
                </tr>
              </thead>
              <tbody>
                {shownHistory.map((h) => {
                  const delta =
                    h.previousPrice > 0 ? ((h.pricePerLitre - h.previousPrice) / h.previousPrice) * 100 : null;
                  const up = h.pricePerLitre >= h.previousPrice;
                  return (
                    <tr key={h.id} className="border-b border-[#F4F5F7] text-[12.5px] text-[#1B2432] last:border-0">
                      <td className="px-5 py-2.5 whitespace-nowrap tabular-nums text-[#5C6470]">{when(h.createdAt)}</td>
                      <td className="px-3 py-2.5 font-medium">{h.fuelType}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-[#8A94A3]">
                        {h.previousPrice > 0 ? money(h.previousPrice) : "first price"}
                      </td>
                      <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{money(h.pricePerLitre)}</td>
                      <td
                        className={`px-3 py-2.5 text-right tabular-nums font-medium ${
                          delta == null ? "text-[#8A94A3]" : up ? "text-[#B42318]" : "text-[#067647]"
                        }`}
                      >
                        {delta == null ? "—" : `${up ? "+" : ""}${delta.toFixed(1)}%`}
                      </td>
                      <td className="px-3 py-2.5 text-[#5C6470]">{h.changedBy}</td>
                      <td className="px-5 py-2.5 text-[#5C6470]">
                        {h.source === "delivery"
                          ? `Delivery ${h.reference || ""} changed the rate`.trim()
                          : "Price list update"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
