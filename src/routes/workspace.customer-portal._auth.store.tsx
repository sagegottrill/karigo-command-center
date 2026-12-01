import { createFileRoute } from "@tanstack/react-router";
import { PackageSearch, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { PartnerPortalShell } from "@/components/fleetopsx/partner-portal-shell";
import { fetchApi } from "@/lib/fleetopsx/apiClient";
import { authService } from "@/lib/fleetopsx/services";
import type { InventoryItem, InventoryRequisition } from "@/lib/fleetopsx/types";

export const Route = createFileRoute("/workspace/customer-portal/_auth/store")({
  component: PartnerStoreRequest,
});

const inputClass =
  "h-10 w-full rounded border border-[#E2E5E9] bg-white px-3 text-[14px] tracking-[0.4px] text-[#1B2432] shadow-[0px_4px_10px_rgba(0,0,0,0.05)] outline-none placeholder:text-[#5C6470] focus:border-[#1B2432]";

const stamp = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleString("en-NG", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
};

/** The code's own sequence: SP0160 before SP1091, never alphabetical by name. */
const codeNumber = (sku: string) => Number(String(sku).replace(/\D/g, "")) || 0;

/** The partner's word for where their request has reached. */
function partnerStatus(status: string) {
  switch (status) {
    case "Awaiting Admin Approval":
    case "Pending":
    case "Awaiting HOE Review":
      return { label: "Waiting for the Transport Manager", tone: "bg-[#FFF4E5] text-[#A96400]" };
    case "Awaiting Pickup":
      return { label: "Approved — ready at the store", tone: "bg-[#EAF1FF] text-[#1D4ED8]" };
    case "Awaiting Procurement":
      return { label: "Approved — the store is buying it", tone: "bg-[#EAF1FF] text-[#1D4ED8]" };
    case "Released":
    case "Received":
      return { label: "Collected", tone: "bg-[#E8F7EE] text-[#0F8A4A]" };
    case "Rejected":
      return { label: "Declined", tone: "bg-[#FDECEA] text-[#C22B18]" };
    default:
      return { label: status, tone: "bg-[#F1F2F4] text-[#5C6470]" };
  }
}

/**
 * THE PARTNER'S DRAW ON OUR STORE.
 *
 * A haulage partner could ask for a truck and for diesel, but not for the part
 * that stops their truck. Now they pick a shelf line BY ITS CODE, say how many
 * and for which truck, and the ticket is born on the Transport Manager's desk.
 * From there it is the ordinary chain: he authorises, the store picks and hands
 * over, and the delivery note prints at the counter.
 *
 * No money is shown here — the partner asks, we price.
 */
function PartnerStoreRequest() {
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [rows, setRows] = useState<InventoryRequisition[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [itemId, setItemId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [targetType, setTargetType] = useState<"Truck Head" | "Truck Tail" | "Workshop">(
    "Truck Head",
  );
  const [truckReg, setTruckReg] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const company = authService.getCurrentUser()?.partnerCompanyName || "your company";

  const load = useCallback(async () => {
    try {
      const [shelf, mine] = await Promise.all([
        fetchApi<InventoryItem[]>("/inventory").catch(() => [] as InventoryItem[]),
        fetchApi<InventoryRequisition[]>("/partner/store-requests").catch(
          () => [] as InventoryRequisition[],
        ),
      ]);
      setItems(Array.isArray(shelf) ? shelf : []);
      setRows(Array.isArray(mine) ? mine : []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const ordered = useMemo(
    () =>
      [...items].sort(
        (a, b) => codeNumber(a.sku) - codeNumber(b.sku) || String(a.sku).localeCompare(String(b.sku)),
      ),
    [items],
  );

  /** Type the code, or any part of the name — the list answers as he types. */
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? ordered.filter(
          (i) =>
            String(i.sku).toLowerCase().includes(q) || String(i.name).toLowerCase().includes(q),
        )
      : ordered;
    return list.slice(0, 40);
  }, [ordered, query]);

  const chosen = ordered.find((i) => i.id === itemId) || null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chosen) {
      toast.error("Pick the part from the list — type its code to find it.");
      return;
    }
    const qty = Math.trunc(Number(quantity) || 0);
    if (qty <= 0) {
      toast.error("How many units do you need?");
      return;
    }
    if (targetType !== "Workshop" && !truckReg.trim()) {
      toast.error("Which truck is this for?");
      return;
    }
    setSaving(true);
    try {
      await fetchApi("/partner/store-requests", {
        method: "POST",
        body: JSON.stringify({
          itemId: chosen.id,
          quantity: qty,
          targetType,
          truckReg: truckReg.trim(),
          reason: reason.trim(),
        }),
      });
      toast.success("Sent to the Transport Manager for approval.");
      setItemId("");
      setQuery("");
      setQuantity("1");
      setReason("");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The request did not reach the desk.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <PartnerPortalShell>
      <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:gap-6 md:p-[30px] md:pb-[30px]">
        <div className="flex flex-col gap-1">
          <h2 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#141A1F] md:text-[24px] md:font-medium md:leading-8 md:text-[#1B2432]">
            Store Request
          </h2>
          <p className="text-[12px] text-[#5C6470] md:text-[11.4px] md:uppercase md:tracking-[0.4px] md:text-[rgba(92,100,112,0.6)]">
            spare parts, lubricants and tyres — the Transport Manager approves, then the store hands them over
          </p>
        </div>

        <div className="rounded-[10px] border border-[#E2E5E9] bg-white px-4 py-3 text-[13px] text-[#5C6470]">
          Your request goes to the
          <span className="font-semibold text-[#1B2432]"> Transport Manager for approval</span>. Once he
          approves it, the
          <span className="font-semibold text-[#1B2432]"> store picks it and hands it over</span> against a
          delivery note, exactly like a workshop handover.
        </div>

        <form
          onSubmit={(e) => void submit(e)}
          className="rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]"
        >
          <h3 className="border-b border-[#E2E5E9] pb-2 text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
            What do you need?
          </h3>

          <label className="mt-4 flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-[#1B2432]">
              Search the store by code <span className="text-[#ED351D]">*</span>
            </span>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#5C6470]" />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setItemId("");
                }}
                placeholder="Type the code — SP0363 — or the part name"
                className={`${inputClass} pl-9`}
                autoComplete="off"
                inputMode="search"
              />
            </div>
          </label>

          <div className="mt-2 max-h-[240px] overflow-y-auto rounded border border-[#E2E5E9]">
            {matches.length === 0 ? (
              <p className="px-3 py-6 text-center text-[13px] text-[#8E95A1]">
                Nothing on the shelf matches that code.
              </p>
            ) : (
              matches.map((i) => (
                <button
                  key={i.id}
                  type="button"
                  onClick={() => {
                    setItemId(i.id);
                    setQuery(`${i.sku} — ${i.name}`);
                  }}
                  className={`flex w-full items-baseline gap-2 border-b border-[#EFF1F4] px-3 py-2 text-left text-[13px] last:border-0 ${
                    itemId === i.id
                      ? "bg-[#1B2432] text-white"
                      : "text-[#1B2432] hover:bg-[#F7F8FA]"
                  }`}
                >
                  <span className="shrink-0 font-semibold">{i.sku}</span>
                  <span className={itemId === i.id ? "truncate text-white/80" : "truncate text-[#5C6470]"}>
                    {i.name}
                  </span>
                  <span className={`ml-auto shrink-0 text-[11.5px] ${itemId === i.id ? "text-white/60" : "text-[#8E95A1]"}`}>
                    {i.stock > 0 ? `${i.stock} on the shelf` : "out of stock"}
                  </span>
                </button>
              ))
            )}
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-[#1B2432]">Quantity *</span>
              <input
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                inputMode="numeric"
                className={inputClass}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-[#1B2432]">For</span>
              <select
                value={targetType}
                onChange={(e) => setTargetType(e.target.value as typeof targetType)}
                className={inputClass}
              >
                <option>Truck Head</option>
                <option>Truck Tail</option>
                <option>Workshop</option>
              </select>
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-[#1B2432]">
                Truck {targetType === "Workshop" ? "(optional)" : "*"}
              </span>
              <input
                value={truckReg}
                onChange={(e) => setTruckReg(e.target.value)}
                placeholder="e.g. GGE90YK"
                className={inputClass}
              />
            </label>
            <label className="flex flex-col gap-1.5 md:col-span-3">
              <span className="text-[13px] font-medium text-[#1B2432]">What is it for?</span>
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. brake fault on the head"
                className={inputClass}
              />
            </label>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-[12.5px] text-[#5C6470]">
              {chosen ? `${chosen.sku} — ${chosen.name}` : "No part picked yet"}
            </p>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex h-10 items-center gap-2 rounded bg-[#ED351D] px-5 text-[14px] font-medium text-white hover:bg-[#d62e19] disabled:opacity-60"
            >
              <PackageSearch className="size-4" />
              {saving ? "Sending…" : "Request from the store"}
            </button>
          </div>
        </form>

        <section className="overflow-hidden rounded-[10px] border border-[#E2E5E9] bg-white">
          <div className="flex items-center justify-between border-b border-[#E2E5E9] px-4 py-3">
            <h3 className="text-[15px] font-semibold text-[#1B2432]">Your store requests</h3>
            <span className="text-[12px] text-[#5C6470]">{company}</span>
          </div>
          {loading ? (
            <p className="px-4 py-8 text-center text-[13px] text-[#8E95A1]">Loading…</p>
          ) : rows.length === 0 ? (
            <p className="px-4 py-8 text-center text-[13px] text-[#8E95A1]">
              Nothing raised yet — the form above is the first one.
            </p>
          ) : (
            <div className="divide-y divide-[#EFF1F4]">
              {rows.map((r) => {
                const state = partnerStatus(r.status);
                return (
                  <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <p className="text-[14px] font-semibold text-[#1B2432]">
                        {r.part} × {Math.abs(Number(r.quantity) || 0)}
                      </p>
                      <p className="text-[12px] text-[#5C6470]">
                        {r.requestGroup || "—"} · {r.truckLabel || r.truckReg || "Workshop"} ·{" "}
                        {r.description || "no reason given"} · raised {stamp(r.date)}
                      </p>
                    </div>
                    <span className={`rounded-full px-2.5 py-1 text-[11.5px] font-semibold ${state.tone}`}>
                      {state.label}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </PartnerPortalShell>
  );
}
