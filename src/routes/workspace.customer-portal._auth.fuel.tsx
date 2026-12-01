import { createFileRoute } from "@tanstack/react-router";
import { Fuel, Pencil, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { PartnerPortalShell } from "@/components/fleetopsx/partner-portal-shell";
import {
  liveCreateFuelRequest,
  liveDeleteFuelRequest,
  liveListFuelRequests,
  liveUpdateFuelRequest,
} from "@/lib/fleetopsx/live-api";
import { authService } from "@/lib/fleetopsx/services";
import type { FuelRequest } from "@/lib/fleetopsx/types";

export const Route = createFileRoute("/workspace/customer-portal/_auth/fuel")({
  component: PartnerFuelRequest,
});

const inputClass =
  "h-10 w-full rounded border border-[#E2E5E9] bg-white px-3 text-[14px] tracking-[0.4px] text-[#1B2432] shadow-[0px_4px_10px_rgba(0,0,0,0.05)] outline-none placeholder:text-[#5C6470] focus:border-[#1B2432]";

const stamp = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleString("en-NG", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
};

/**
 * THE PARTNER'S OWN DIESEL.
 *
 * A partner used to have to telephone the fuel desk for every litre. Now the
 * draw is raised here, by the company that wants it, and it rides the same
 * chain as a truck request: partner asks → Transport Manager authorises → the
 * diesel desk dispenses.
 *
 * The row belongs to the partner until the Transport Manager looks at it. The
 * moment he sees it — or clears it — the correction button disappears, because
 * he has already given his word on those litres.
 */
function PartnerFuelRequest() {
  const [litres, setLitres] = useState("");
  const [purpose, setPurpose] = useState("");
  const [plate, setPlate] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [rows, setRows] = useState<FuelRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<FuelRequest | null>(null);
  const [removing, setRemoving] = useState<FuelRequest | null>(null);
  const [deleting, setDeleting] = useState(false);

  const company = authService.getCurrentUser()?.partnerCompanyName || "your company";

  const load = useCallback(async () => {
    try {
      const res = await liveListFuelRequests("?limit=50");
      setRows(res.requests);
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Open until the Transport Manager has seen the draw or decided it. */
  const editable = (r: FuelRequest) => r.status === "Requested" && !r.seenAt;

  /**
   * A DRAW STILL WAITING FOR AUTHORISATION IS THE PARTNER'S TO TAKE BACK.
   *
   * The manager opening his desk does not make the litres his; the decision
   * does. So a Requested draw can be withdrawn even after he has looked at it
   * — once it is cleared, declined or dispensed the record stays.
   */
  const withdrawable = (r: FuelRequest) => r.status === "Requested";

  const withdraw = async () => {
    if (!removing) return;
    setDeleting(true);
    try {
      await liveDeleteFuelRequest(removing.id);
      toast.success(`${removing.reference} withdrawn — it is off the desk.`);
      setRemoving(null);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not withdraw that request.");
    } finally {
      setDeleting(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const qty = Number(litres);
    if (!Number.isFinite(qty) || qty <= 0) {
      toast.error("How many litres? Enter a number above zero.");
      return;
    }
    setSaving(true);
    try {
      await liveCreateFuelRequest({
        fuelType: "Diesel",
        quantity: qty,
        source: "Internal Use",
        purpose: purpose.trim() || null,
        plateNumber: plate.trim() || null,
        note: note.trim() || null,
      });
      toast.success("Diesel request sent to the Transport Manager.");
      setLitres("");
      setPurpose("");
      setPlate("");
      setNote("");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not raise the diesel request.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <PartnerPortalShell>
      <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:gap-6 md:p-[30px] md:pb-[30px]">
        <div className="flex flex-col gap-1">
          <h2 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#141A1F] md:text-[24px] md:font-medium md:leading-8 md:text-[#1B2432]">
            Diesel Request
          </h2>
          <p className="text-[12px] text-[#5C6470] md:text-[11.4px] md:uppercase md:tracking-[0.4px] md:text-[rgba(92,100,112,0.6)]">
            raise it here — the Transport Manager authorises it, then the diesel desk dispenses
          </p>
        </div>

        <div className="rounded-[10px] border border-[#E2E5E9] bg-white px-4 py-3 text-[13px] text-[#5C6470]">
          Your draw goes to the
          <span className="font-semibold text-[#1B2432]"> Transport Manager for authorisation</span> right
          away. You can correct it until he opens it, and take it back yourself for as long as it is still
          waiting on his word; once he clears or declines it the record stands and the request moves to the
          <span className="font-semibold text-[#1B2432]"> diesel desk to dispense</span>.
        </div>

        <form onSubmit={(e) => void submit(e)} className="rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
          <h3 className="border-b border-[#E2E5E9] pb-2 text-[18px] font-semibold tracking-[0.4px] text-[#1B2432]">
            The draw
          </h3>
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-[#1B2432]">Litres *</span>
              <input
                value={litres}
                onChange={(e) => setLitres(e.target.value)}
                inputMode="decimal"
                placeholder="e.g. 500"
                className={inputClass}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-[#1B2432]">Vehicle plate (optional)</span>
              <input
                value={plate}
                onChange={(e) => setPlate(e.target.value)}
                placeholder="e.g. GGE90YK"
                className={inputClass}
              />
            </label>
            <label className="flex flex-col gap-1.5 md:col-span-2">
              <span className="text-[13px] font-medium text-[#1B2432]">Purpose</span>
              <input
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
                placeholder="e.g. generator top-up at the yard"
                className={inputClass}
              />
            </label>
            <label className="flex flex-col gap-1.5 md:col-span-2">
              <span className="text-[13px] font-medium text-[#1B2432]">Note</span>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Anything the desk should know"
                className={inputClass}
              />
            </label>
          </div>
          <button
            type="submit"
            disabled={saving}
            className="mt-4 inline-flex h-10 items-center gap-2 rounded bg-[#ED351D] px-5 text-[14px] font-medium text-white hover:bg-[#d62e19] disabled:opacity-60"
          >
            <Fuel className="size-4" />
            {saving ? "Sending…" : "Request diesel"}
          </button>
        </form>

        <section className="overflow-hidden rounded-[10px] border border-[#E2E5E9] bg-white">
          <div className="flex items-center justify-between border-b border-[#E2E5E9] px-4 py-3">
            <h3 className="text-[15px] font-semibold text-[#1B2432]">Your diesel requests</h3>
            <span className="text-[12px] text-[#5C6470]">{company}</span>
          </div>
          {loading ? (
            <p className="px-4 py-8 text-center text-[13px] text-[#8E95A1]">Loading…</p>
          ) : rows.length === 0 ? (
            <p className="px-4 py-8 text-center text-[13px] text-[#8E95A1]">
              Nothing raised yet — the draw above is the first one.
            </p>
          ) : (
            <div className="divide-y divide-[#EFF1F4]">
              {rows.map((r) => (
                <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#1B2432]">
                      {r.reference} · {r.quantity.toLocaleString()} {r.unit} of {r.fuelType}
                    </p>
                    <p className="text-[12px] text-[#5C6470]">
                      {r.purpose || "No purpose given"}
                      {r.plateNumber ? ` · ${r.truckLabel || r.plateNumber}` : ""} · raised {stamp(r.createdAt)}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span
                      className={`rounded-full px-2.5 py-1 text-[11.5px] font-semibold ${
                        r.status === "Dispensed"
                          ? "bg-[#E8F7EE] text-[#0F8A4A]"
                          : r.status === "Declined"
                            ? "bg-[#FDECEA] text-[#C22B18]"
                            : r.status === "Authorized"
                              ? "bg-[#EAF1FF] text-[#1D4ED8]"
                              : "bg-[#FFF4E5] text-[#A96400]"
                      }`}
                    >
                      {r.status === "Authorized" ? "Approved — at the desk" : r.status}
                    </span>
                    {editable(r) ? (
                      <button
                        type="button"
                        onClick={() => setEditing(r)}
                        className="inline-flex h-8 items-center gap-1.5 rounded border border-[#E2E5E9] px-3 text-[12.5px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
                      >
                        <Pencil className="size-3.5" /> Edit
                      </button>
                    ) : r.status === "Requested" ? (
                      <span className="text-[11.5px] text-[#8E95A1]">Seen by the Transport Manager</span>
                    ) : (
                      <span className="text-[11.5px] text-[#8E95A1]">Locked</span>
                    )}
                    {withdrawable(r) ? (
                      <button
                        type="button"
                        onClick={() => setRemoving(r)}
                        className="inline-flex h-8 items-center gap-1.5 rounded border border-[#F0C3BC] px-3 text-[12.5px] font-medium text-[#C22B18] hover:bg-[#FDECEA]"
                      >
                        <Trash2 className="size-3.5" /> Delete
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {removing ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4">
          <div className="w-full max-w-[420px] rounded-[10px] bg-white p-5 shadow-xl">
            <div className="flex items-start justify-between">
              <div>
                <p className="text-[16px] font-semibold text-[#1B2432]">Delete {removing.reference}?</p>
                <p className="mt-1 text-[12.5px] leading-5 text-[#5C6470]">
                  {removing.quantity.toLocaleString()} {removing.unit} of {removing.fuelType} leaves the
                  Transport Manager's desk and is gone from your list. This cannot be undone — raise a new
                  draw if you still need the litres.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRemoving(null)}
                className="grid size-8 place-items-center rounded hover:bg-[#F1F2F4]"
              >
                <X className="size-4" />
              </button>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRemoving(null)}
                className="h-9 rounded border border-[#E2E5E9] px-4 text-[13px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
              >
                Keep it
              </button>
              <button
                type="button"
                onClick={() => void withdraw()}
                disabled={deleting}
                className="h-9 rounded bg-[#C22B18] px-4 text-[13px] font-medium text-white hover:bg-[#a8240f] disabled:opacity-60"
              >
                {deleting ? "Deleting…" : "Delete request"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {editing ? (
        <EditDraw
          row={editing}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            void load();
          }}
        />
      ) : null}
    </PartnerPortalShell>
  );
}

/** The partner's correction window: litres, purpose, plate and note only. */
function EditDraw({
  row,
  onClose,
  onDone,
}: {
  row: FuelRequest;
  onClose: () => void;
  onDone: () => void;
}) {
  const [litres, setLitres] = useState(String(row.quantity));
  const [purpose, setPurpose] = useState(row.purpose || "");
  const [plate, setPlate] = useState(row.plateNumber || "");
  const [note, setNote] = useState(row.note || "");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const qty = Number(litres);
    if (!Number.isFinite(qty) || qty <= 0) {
      toast.error("Litres must be above zero.");
      return;
    }
    setSaving(true);
    try {
      await liveUpdateFuelRequest(row.id, {
        quantity: qty,
        purpose: purpose.trim() || null,
        plateNumber: plate.trim() || null,
        note: note.trim() || null,
      });
      toast.success("Corrected — the Transport Manager sees the new figure.");
      onDone();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not correct the draw.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4">
      <div className="w-full max-w-[440px] rounded-[10px] bg-white p-5 shadow-xl">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-[16px] font-semibold text-[#1B2432]">Correct {row.reference}</p>
            <p className="text-[12.5px] text-[#5C6470]">Only while the Transport Manager has not seen it.</p>
          </div>
          <button type="button" onClick={onClose} className="grid size-8 place-items-center rounded hover:bg-[#F1F2F4]">
            <X className="size-4" />
          </button>
        </div>
        <div className="mt-4 flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-[#1B2432]">Litres</span>
            <input value={litres} onChange={(e) => setLitres(e.target.value)} inputMode="decimal" className={inputClass} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-[#1B2432]">Purpose</span>
            <input value={purpose} onChange={(e) => setPurpose(e.target.value)} className={inputClass} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-[#1B2432]">Vehicle plate</span>
            <input value={plate} onChange={(e) => setPlate(e.target.value)} className={inputClass} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-[#1B2432]">Note</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} />
          </label>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded border border-[#E2E5E9] px-4 text-[13px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="h-9 rounded bg-[#1B2432] px-4 text-[13px] font-medium text-white hover:bg-[#2A3849] disabled:opacity-60"
          >
            {saving ? "Saving…" : "Save correction"}
          </button>
        </div>
      </div>
    </div>
  );
}
