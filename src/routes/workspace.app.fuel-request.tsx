import { createFileRoute, redirect } from "@tanstack/react-router";
import { Droplets, Fuel, Send } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  liveCreateFuelRequest,
  liveDeleteFuelRequest,
  liveListFuelRequests,
  liveListPartnerCompanies,
  liveUpdateFuelRequest,
} from "@/lib/fleetopsx/live-api";
import { authService, fleetService, fuelStatementService } from "@/lib/fleetopsx/services";
import { FuelRequestDetails } from "@/components/fleetopsx/fuel-request-details";
import { SearchableSelect } from "@/components/fleetopsx/searchable-select";
import { ConfirmDialog } from "@/components/fleetopsx/confirm-dialog";
import { RowActionMenu } from "@/components/fleetopsx/row-action-menu";
import { fuelBadge } from "@/lib/fleetopsx/request-status";
import type { FuelRequest, TruckHead } from "@/lib/fleetopsx/types";

/**
 * The Transport Manager raises a tank draw.
 *
 * The endpoint has existed all along (`POST /api/fuel-requests` — the gate, the
 * desk phone call and the mechanic all use it), but the web portal had no screen
 * that called it, so a Transport Manager on the dashboard could not ask the pump
 * for a litre of diesel. This is that screen.
 *
 * The partner picker matters more than it looks: the partner's OWN queue is
 * scoped by an exact company match, so a request typed as "silver steel" would
 * file under a name the partner never sees. Picking from the list means every
 * row is written in the spelling the rest of the system already uses.
 */
export const Route = createFileRoute("/workspace/app/fuel-request")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = [
      "Transport Manager",
      "Platform Admin",
      "Lubricant",
      "Fuel Manager",
      "Fuel Management",
      // The store asks for diesel and oils here; those draws go to the TM.
      "Parts & Store",
      "Parts and Store",
      "Inventory",
      // The Fleet Operations desk raises diesel and gas for the yard too — same
      // rule: the Transport Manager authorises before the fuel desk sees it.
      "Fleet Operations",
      "Fleet Ops",
      "Fleet Field Ops",
      "Fleet Field Operations",
    ];
    if (!authService.getRoles().some((r: string) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  head: () => ({
    meta: [
      { title: "Internal Request | FleetOpsX" },
      {
        name: "description",
        content:
          "Raise a diesel or gas draw — Engineering reviews it, then the Transport Manager authorises it, then the fuel desk dispenses.",
      },
    ],
  }),
  component: FuelRequestPage,
});

const inputClass =
  "h-10 w-full rounded border border-[#E2E5E9] bg-white px-3 text-[14px] tracking-[0.4px] text-[#1B2432] outline-none placeholder:text-[#5C6470] focus:border-[#1B2432]";
const selectClass = `${inputClass} appearance-none`;

/** "Other…" in the picker — the free-typed department the list does not hold. */
const OTHER = "__other__";

/**
 * GAS IS WEIGHED, DIESEL IS POURED (owner word, 17 Nov 2026).
 *
 * The API already stamps a gas draw in KG (lubricantUnit), so the form must ask
 * for kilograms — and a gas draw is named by the truck's cap number, not a plate.
 */
const quantityUnit = (fuelType: string) => (fuelType === "Gas" ? "KG" : "litres");
const unitWord = (fuelType: string) => (fuelType === "Gas" ? "kilogram" : "litre");

function Field({
  label,
  hint,
  required,
  children,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-2">
      <span className="text-[14px] font-medium tracking-[0.4px] text-[#141A1F]">
        {label}
        {required ? <span className="text-[#ED351D]"> *</span> : null}
      </span>
      {children}
      {hint ? <span className="text-[11px] text-[#5C6470]">{hint}</span> : null}
    </label>
  );
}

function statusClass(status: FuelRequest["status"]) {
  return status === "Dispensed"
    ? "bg-[#E7F6EC] text-[#137A3D]"
    : status === "Authorized"
      ? "bg-[#FFF3D6] text-[#8A5A00]"
      : status === "Declined"
        ? "bg-[#FDECEA] text-[#C0392B]"
        : "bg-[#EAF1FF] text-[#1B4FA0]";
}

/**
 * PARTNER FUEL STATEMENT (18 Nov 2026).
 *
 * A partner draw is charged the tank's blend at the moment it pours, and the row
 * keeps that price. Nothing ever added the rows up for the partner, so the blend
 * was only ever defensible to the desk that set it. This is the invoice: every
 * draw in the period at the price it was actually charged, then what is still
 * owed — Unpaid and Credit — aged by how long it has sat.
 */
function PartnerStatementSection({ partners }: { partners: string[] }) {
  const monthStart = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
  };
  const [company, setCompany] = useState("");
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [data, setData] = useState<any | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!company && partners.length) setCompany(partners[0] ?? "");
  }, [partners, company]);

  const read = async () => {
    if (!company) {
      setError("Pick the partner the statement is for.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setData(await fuelStatementService.get(company, from, to));
    } catch (e: any) {
      setError(e?.message || "The statement could not be read.");
    } finally {
      setBusy(false);
    }
  };

  const download = () => {
    if (!data?.lines?.length) return;
    const rows = [
      ["Reference", "Dispensed", "Fuel", "Quantity", "Applied price", "Amount", "Cost", "Margin", "Payment", "Payment ref"],
      ...data.lines.map((l: any) => [
        l.reference,
        String(l.dispensedAt ?? "").slice(0, 10),
        l.fuelType,
        String(l.quantity),
        String(l.unitPrice),
        String(l.amount),
        l.cost == null ? "" : String(l.cost),
        l.margin == null ? "" : String(l.margin),
        l.paymentStatus,
        l.paymentRef ?? "",
      ]),
    ];
    const csv = rows.map((r) => r.map((c: string) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${company.replace(/\s+/g, "-").toLowerCase()}-fuel-${from}-to-${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="rounded-[10px] border border-[#E2E5E9] bg-white p-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[16px] font-semibold text-[#1B2432]">Partner Fuel Statement</h2>
          <p className="text-[12.5px] text-[#5C6470]">
            Every draw at the price it was actually charged, then what is still owed.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">Partner</span>
            <select
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              className="h-9 min-w-[180px] rounded-[6px] border border-[#E2E5E9] bg-white px-2.5 text-[13px] text-[#1B2432]"
            >
              <option value="">Select partner…</option>
              {partners.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">From</span>
            <input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="h-9 rounded-[6px] border border-[#E2E5E9] px-2.5 text-[13px] text-[#1B2432]"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">To</span>
            <input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="h-9 rounded-[6px] border border-[#E2E5E9] px-2.5 text-[13px] text-[#1B2432]"
            />
          </label>
          <button
            type="button"
            onClick={() => void read()}
            disabled={busy}
            className="h-9 rounded-[6px] bg-[#1B2432] px-3.5 text-[13px] font-semibold text-white hover:bg-[#2A3849] disabled:opacity-50"
          >
            {busy ? "Reading…" : "Read statement"}
          </button>
          {data?.lines?.length ? (
            <button
              type="button"
              onClick={download}
              className="h-9 rounded-[6px] border border-[#E2E5E9] px-3 text-[13px] font-medium text-[#344256] hover:bg-[#F7F8F9]"
            >
              CSV
            </button>
          ) : null}
        </div>
      </div>

      {error ? <p className="mt-3 text-[12.5px] font-medium text-[#C6432A]">{error}</p> : null}

      {data ? (
        <>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
            {[
              ["Draws", String(data.totals?.draws ?? 0)],
              ["Litres", Number(data.totals?.litres ?? 0).toLocaleString("en-NG")],
              ["Charged", `₦${Number(data.totals?.amount ?? 0).toLocaleString("en-NG")}`],
              [
                "Margin",
                Number(data.totals?.valuedDraws ?? 0) > 0
                  ? `₦${Number(data.totals?.margin ?? 0).toLocaleString("en-NG")}`
                  : "—",
              ],
              ["Outstanding", `₦${Number(data.totals?.outstanding ?? 0).toLocaleString("en-NG")}`],
            ].map(([label, value]) => (
              <div key={label} className="rounded-[6px] bg-[#F4F7FA] p-3">
                <p className="text-[10.5px] font-semibold uppercase tracking-[0.4px] text-[#5C6470]">
                  {label}
                </p>
                <p className="mt-1 text-[16px] font-semibold tabular-nums text-[#1B2432]">{value}</p>
              </div>
            ))}
          </div>

          {data.totals?.unknownCost ? (
            <p className="mt-3 text-[12px] text-[#7A5B12]">
              {Number(data.totals.unknownCost)} of the {Number(data.totals.draws ?? 0)} draws were
              dispensed before the tank had a blend, so their cost — and therefore their margin — is
              not on the record. Margin above covers the other{" "}
              {Number(data.totals.draws ?? 0) - Number(data.totals.unknownCost)}.
            </p>
          ) : null}

          <p className="mt-3 text-[12px] text-[#5C6470]">
            Ageing of what is owed:{" "}
            {(data.ageing ?? [])
              .map((a: any) => `${a.bucket} ₦${Number(a.amount ?? 0).toLocaleString("en-NG")}`)
              .join(" · ")}
          </p>

          {data.lines?.length ? (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-[12.5px]">
                <thead>
                  <tr className="text-left text-[10.5px] uppercase tracking-[0.4px] text-[#7C8794]">
                    <th className="py-2 pr-3">Reference</th>
                    <th className="py-2 pr-3">Dispensed</th>
                    <th className="py-2 pr-3">Fuel</th>
                    <th className="py-2 pr-3 text-right">Quantity</th>
                    <th className="py-2 pr-3 text-right">Applied ₦</th>
                    <th className="py-2 pr-3 text-right">Amount</th>
                    <th className="py-2 pr-3 text-right">Cost</th>
                    <th className="py-2 pr-3 text-right">Margin</th>
                    <th className="py-2 pr-3">Payment</th>
                  </tr>
                </thead>
                <tbody>
                  {data.lines.map((l: any) => (
                    <tr key={l.id} className="border-t border-[#EFF1F4] text-[#344256]">
                      <td className="py-2 pr-3 font-medium text-[#1B2432]">{l.reference}</td>
                      <td className="py-2 pr-3">{String(l.dispensedAt ?? "").slice(0, 10)}</td>
                      <td className="py-2 pr-3">{l.fuelType}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">
                        {Number(l.quantity ?? 0).toLocaleString("en-NG")}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">
                        ₦{Number(l.unitPrice ?? 0).toLocaleString("en-NG")}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">
                        ₦{Number(l.amount ?? 0).toLocaleString("en-NG")}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums text-[#5C6470]">
                        {l.cost == null ? "—" : `₦${Number(l.cost).toLocaleString("en-NG")}`}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums font-medium">
                        {l.margin == null ? (
                          <span className="text-[#7C8794]">—</span>
                        ) : (
                          <span
                            className={
                              Number(l.margin) > 0
                                ? "text-[#177A47]"
                                : Number(l.margin) < 0
                                  ? "text-[#C6432A]"
                                  : "text-[#7C8794]"
                            }
                          >
                            ₦{Number(l.margin).toLocaleString("en-NG")}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <span
                          className={`rounded px-2 py-1 text-[11.5px] font-medium ${
                            l.paymentStatus === "Paid"
                              ? "bg-[#E8F8EF] text-[#177A47]"
                              : l.paymentStatus === "Credit"
                                ? "bg-[#FFF8E6] text-[#7A5B12]"
                                : "bg-[#FDECEA] text-[#C6432A]"
                          }`}
                        >
                          {l.paymentStatus}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="mt-3 text-[12.5px] text-[#5C6470]">
              No dispensed draw for this partner in that window.
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}

function FuelRequestPage() {
  const [partners, setPartners] = useState<string[]>([]);
  const [mine, setMine] = useState<FuelRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [raised, setRaised] = useState<FuelRequest | null>(null);
  /*   * The row pending removal — a real dialog asks before the DELETE goes out. */
  const [removing, setRemoving] = useState<FuelRequest | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  /**
   * The row being corrected — the TM mistyped the litres (or the purpose,
   * plate, note) and fixes the draw instead of deleting and re-raising it.
   * Never offered once dispensed: poured litres are history.
   */
  const [editing, setEditing] = useState<FuelRequest | null>(null);
  const [editFuelType, setEditFuelType] = useState("Diesel");
  const [editQty, setEditQty] = useState("");
  const [editFor, setEditFor] = useState("");
  const [editPurpose, setEditPurpose] = useState("");
  const [editPlate, setEditPlate] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  /** The row whose 3-dots is open, and the row currently read in full. */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);

  const [fuelType, setFuelType] = useState("Diesel");
  const [quantity, setQuantity] = useState("");
  const [requestedFor, setRequestedFor] = useState("");
  const [customFor, setCustomFor] = useState("");
  const [purpose, setPurpose] = useState("");
  const [plateNumber, setPlateNumber] = useState("");
  const [note, setNote] = useState("");
  /**
   * WHICH TRUCK HEAD IS THIS DIESEL FOR? (owner word, 17 Nov 2026.)
   *
   * Drivers ask the yard for extra diesel mid-load. The head desk picks the truck
   * here; the draw carries that head, and when the desk pours it the litres and
   * the money land on the dispatch the truck is on — so direct cost moves.
   */
  const [heads, setHeads] = useState<TruckHead[]>([]);
  const [headId, setHeadId] = useState("");

  const currentUser = authService.getCurrentUser();
  const raiser = currentUser?.name || "Transport Manager";
  /**
   * REQUESTED BY IS TYPED, NOT JUST PRINTED (owner word, 17 Nov 2026).
   *
   * The field used to be a dead label: the login's name, not editable, so a draw
   * raised on someone else's behalf named the wrong person and the TM could not
   * tell who was actually asking. It opens on the login's name and takes any
   * correction; the typed name is what reaches the Transport Manager.
   */
  const [requestedByName, setRequestedByName] = useState(raiser);

  const refreshMine = useCallback(async () => {
    try {
      const res = await liveListFuelRequests("?mine=1&limit=25");
      setMine(res.requests);
    } catch {
      // The queue is a convenience — the raise itself must not depend on it.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void liveListPartnerCompanies()
      .then((list) => setPartners(list.map((p) => p.company)))
      .catch(() => setPartners([]));
    // The fleet as it stands, so a draw can name the truck head it is for.
    void fleetService
      .listHeads()
      .then((list) =>
        setHeads(
          // Numeric order, not alphabetical (owner, 30 Nov 2026): the picker is
          // read by cap number, so P007 comes before P011 and P100 before P1001.
          // Sorting on the plate scattered the cap numbers through the list.
          [...list].sort((a, b) => {
            const capA = String(a.capNumber || "").trim();
            const capB = String(b.capNumber || "").trim();
            if (capA && capB) return capA.localeCompare(capB, undefined, { numeric: true });
            if (capA) return -1;
            if (capB) return 1;
            return String(a.registration || a.number || "").localeCompare(
              String(b.registration || b.number || ""),
              undefined,
              { numeric: true },
            );
          }),
        ),
      )
      .catch(() => setHeads([]));
    void refreshMine();
  }, [refreshMine]);

  /** What is actually filed: "" means Petroline's own draw, not a partner's. */
  const effectiveFor = useMemo(() => {
    if (requestedFor === OTHER) return customFor.trim();
    return requestedFor.trim();
  }, [requestedFor, customFor]);

  /** Read the row LIVE from the queue, so a decision made elsewhere shows here. */
  const viewed = viewingId ? (mine.find((r) => r.id === viewingId) ?? null) : null;

  const copyReference = async (reference: string) => {
    try {
      await navigator.clipboard.writeText(reference);
      toast.success(`${reference} copied.`);
    } catch {
      // The clipboard refuses when the window is not focused — show the ref so
      // the caller can still take it, rather than a dead-end error.
      toast.error(`Could not copy — the reference is ${reference}.`);
    }
  };

  /**
   * Withdraw one of his own raises. The action is only offered before the
   * desk has dispensed, so the row leaves the queue cleanly.
   */
  const handleRemove = async () => {
    if (!removing) return;
    setDeleteBusy(true);
    try {
      await liveDeleteFuelRequest(removing.id);
      toast.success(`${removing.reference} removed.`);
      setRemoving(null);
      window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
      await refreshMine();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The request could not be removed.");
    } finally {
      setDeleteBusy(false);
    }
  };

  /** Prefill the correction form from the row as filed. */
  const openEdit = (r: FuelRequest) => {
    setEditing(r);
    setEditFuelType(r.fuelType);
    setEditQty(String(r.quantity));
    setEditFor(r.requestedFor ?? "");
    setEditPurpose(r.purpose ?? "");
    setEditPlate(r.plateNumber ?? "");
    setEditNote(r.note ?? "");
  };

  /**
   * Save the correction. A declined draw goes back to the desk queue with
   * the fix (status Requested); anything else keeps its place in the queue
   * with the new litres. The server refuses a dispensed row.
   */
  const handleEditSave = async () => {
    if (!editing || editBusy) return;
    const litres = Number(editQty);
    if (!Number.isFinite(litres) || litres <= 0) {
      toast.error("Quantity is what is asked for — it must be a positive number of litres.");
      return;
    }
    setEditBusy(true);
    try {
      const wasDeclined = editing.status === "Declined";
      const row = await liveUpdateFuelRequest(editing.id, {
        ...(wasDeclined ? { status: "Requested" as const } : {}),
        fuelType: editFuelType,
        quantity: litres,
        requestedFor: editFor.trim() || null,
        purpose: editPurpose.trim() || null,
        plateNumber: editPlate.trim() || null,
        note: editNote.trim() || null,
      });
      toast.success(
        wasDeclined
          ? `${row.reference} corrected and sent back to the desk queue — ${row.quantity.toLocaleString()} ${row.unit} of ${row.fuelType}.`
          : `${row.reference} corrected — now ${row.quantity.toLocaleString()} ${row.unit} of ${row.fuelType}.`,
      );
      setEditing(null);
      window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
      await refreshMine();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The correction did not save.");
    } finally {
      setEditBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = Number(quantity);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error(
        `Quantity is what is asked for — it must be a positive number of ${unitWord(fuelType)}s.`,
      );
      return;
    }
    if (requestedFor === OTHER && !customFor.trim()) {
      toast.error("Type the company or department this fuel is for.");
      return;
    }
    if (fuelType === "Gas" && !plateNumber.trim()) {
      toast.error("A gas draw needs the truck's cap number.");
      return;
    }
    if (!requestedByName.trim()) {
      toast.error("Say who is asking — Requested by cannot be left blank.");
      return;
    }

    setSubmitting(true);
    try {
      const row = await liveCreateFuelRequest({
        fuelType,
        quantity: amount,
        requestedBy: requestedByName.trim(),
        requestedFor: effectiveFor || undefined,
        purpose: purpose.trim(),
        plateNumber: plateNumber.trim(),
        headId: headId || undefined,
        note: note.trim(),
      });
      setRaised(row);
      toast.success(
        `${row.reference} raised — ${row.quantity.toLocaleString()} ${row.unit} of ${row.fuelType} goes to Engineering for review, then the Transport Manager authorises it, then the desk dispenses.`,
      );
      setQuantity("");
      setHeadId("");
      setPlateNumber("");
      setRequestedByName(raiser);
      setPurpose("");
      setPlateNumber("");
      setNote("");
      window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
      await refreshMine();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to raise the fuel request.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:gap-[30px] md:p-[30px] md:pb-[30px]">
      <div className="flex flex-col gap-[5px]">
        <h2 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#141A1F] md:text-[24px] md:font-medium md:leading-8 md:text-[#1B2432]">
          Internal Request
        </h2>
        <p className="text-[12px] text-[#5C6470] md:text-[11.4px] md:uppercase md:tracking-[0.4px] md:text-[rgba(92,100,112,0.6)]">
          raise a tank draw for our yard or for a partner — Engineering reviews it first, then the Transport Manager authorises it, then the desk dispenses
        </p>
      </div>

      <div className="rounded-[10px] border border-[#E2E5E9] bg-white px-4 py-3 text-[13px] text-[#5C6470]">
        Whatever you raise here goes to the
        <span className="font-semibold text-[#1B2432]"> Head of Engineering for review first</span> —
        for our yard or for a partner. Once Engineering validates it, the
        <span className="font-semibold text-[#1B2432]"> Transport Manager authorises it</span>, and the fuel desk
        dispenses it against {` `}
        <span className="font-semibold text-[#1B2432]">his price per {unitWord(fuelType)}</span>.
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-5">
        <section className="rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
          <h3 className="border-b border-[#E2E5E9] pb-2 text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432]">
            The Draw
          </h3>

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field label="Fuel type" required>
              <div className="flex gap-2">
                {["Diesel", "Gas"].map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setFuelType(t)}
                    className={`flex h-10 flex-1 items-center justify-center gap-2 rounded border text-[14px] font-medium tracking-[0.4px] transition-colors ${
                      fuelType === t
                        ? "border-[#1B2432] bg-[#1B2432] text-white"
                        : "border-[#E2E5E9] bg-white text-[#5C6470] hover:border-[#1B2432]"
                    }`}
                  >
                    <Fuel className="size-4" strokeWidth={1.5} />
                    {t}
                  </button>
                ))}
              </div>
            </Field>

            <Field
              label={`Quantity (${quantityUnit(fuelType)})`}
              required
              hint={
                fuelType === "Gas"
                  ? "What the tank is asked to release, in kilograms."
                  : "What the pump is asked to release."
              }
            >
              <input
                type="number"
                min="1"
                step="1"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                placeholder="example: 50"
                className={inputClass}
              />
            </Field>

            <Field
              label="Fuel is for"
              hint="Pick the partner so their own portal sees the request. Our own draws stay under Petroline."
            >
              <div className="relative">
                <select
                  value={requestedFor === OTHER ? OTHER : requestedFor}
                  onChange={(e) => setRequestedFor(e.target.value)}
                  className={selectClass}
                >
                  <option value="">Petroline — our own draw</option>
                  {partners.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                  <option value={OTHER}>Other… (type it)</option>
                </select>
                <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[12px] text-[#5C6470]">
                  ▾
                </span>
              </div>
              {requestedFor === OTHER && (
                <input
                  value={customFor}
                  onChange={(e) => setCustomFor(e.target.value)}
                  placeholder="example: Workshop"
                  className={`${inputClass} mt-2`}
                />
              )}
            </Field>


            <Field
              label="Requested by"
              required
              hint="Opens on your name — correct it if the draw is on someone else's behalf."
            >
              <input
                value={requestedByName}
                onChange={(e) => setRequestedByName(e.target.value)}
                placeholder="who is asking"
                className={inputClass}
              />
            </Field>

            <Field label="Purpose" hint="example: engine wash — boss requested">
              <input
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
                placeholder="why the fuel is needed"
                className={inputClass}
              />
            </Field>

            {/* THE TWO-WAY DRAW (owner word, 17 Nov 2026): pick the truck head the
                driver is asking for, THEN the normal request. The litres land on
                that truck's dispatch when the desk pours them. */}
            <Field
              label="Truck head"
              hint="Tie the draw to a truck whose driver asked for extra diesel — it becomes a cost on that truck's dispatch. Leave it for a yard draw. Type a cap number, plate or status to find one."
            >
              {/* Type-to-search, the same picker the dispatch board uses (owner,
                  30 Nov 2026): the fleet is over 100 heads, so a native select
                  meant scrolling down a wall of plates to reach P121. */}
              <SearchableSelect
                value={headId}
                onChange={(id) => {
                  setHeadId(id);
                  const head = heads.find((h) => h.id === id);
                  setPlateNumber(head ? head.registration || head.number : "");
                }}
                placeholder="Type a cap number, plate or status…"
                options={[
                  { value: "", label: "Not tied to a truck — yard draw" },
                  ...heads.map((h) => ({
                    value: h.id,
                    label:
                      (h.registration || h.number || "—") +
                      (h.capNumber ? ` · ${h.capNumber}` : "") +
                      ` · ${h.status}`,
                  })),
                ]}
              />
            </Field>

            {fuelType === "Gas" ? (
              <Field
                label="Cap number"
                required
                hint="Gas is drawn by truck — the cap number names it. The plate works too."
              >
                <input
                  value={plateNumber}
                  onChange={(e) => setPlateNumber(e.target.value)}
                  placeholder="example: P068"
                  className={inputClass}
                />
              </Field>
            ) : (
              <Field label="Plate number" hint="Filled from the truck head you picked — or type one that is not on the fleet.">
                <input
                  value={plateNumber}
                  onChange={(e) => setPlateNumber(e.target.value)}
                  placeholder="example: APP857YL"
                  className={inputClass}
                />
              </Field>
            )}

            <Field label="Note" hint="Anything the attendant needs before releasing the litre.">
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="optional"
                className={inputClass}
              />
            </Field>
          </div>
        </section>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={submitting}
            className="flex h-11 items-center gap-2 rounded bg-[#ED351D] px-6 text-[14px] font-medium tracking-[0.4px] text-white transition-colors hover:bg-[#D52F18] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Send className="size-4" strokeWidth={1.75} />
            {submitting ? "Raising…" : "Raise fuel request"}
          </button>
          {raised && (
            <span className="rounded border border-[#E2E5E9] bg-white px-3 py-2 text-[13px] text-[#5C6470]">
              Last raised <span className="font-semibold text-[#1B2432]">{raised.reference}</span> —{" "}
              <span className={statusClass(raised.status)}>{fuelBadge(raised).label}</span>
            </span>
          )}
        </div>
      </form>

      <section className="rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
        <div className="mb-4 flex items-center gap-2 border-b border-[#E2E5E9] pb-2">
          <Droplets className="size-5 text-[#ED351D]" strokeWidth={1.5} />
          <h3 className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432]">
            Requests you raised
          </h3>
        </div>

        {loading ? (
          <div className="rounded-[10px] border border-[#E2E5E9] bg-white p-8 text-center text-[14px] text-[#5C6470]">
            Loading your fuel requests…
          </div>
        ) : mine.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-[#E2E5E9] p-8 text-center text-[14px] text-[#5C6470]">
            You have not raised a tank draw yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left">
              <thead>
                <tr className="border-b border-[#E2E5E9] text-[11.4px] uppercase tracking-[0.4px] text-[rgba(92,100,112,0.7)]">
                  <th className="py-2 pr-3 font-medium">Ref</th>
                  <th className="py-2 pr-3 font-medium">Fuel</th>
                  <th className="py-2 pr-3 font-medium">Quantity</th>
                  {/* Whose dispatch pays: the API stamps each draw with the truck
                      head it names (cap + plate), so the list shows it here. */}
                  <th className="py-2 pr-3 font-medium">Truck Head</th>
                  <th className="py-2 pr-3 font-medium">For</th>
                  <th className="py-2 pr-3 font-medium">Purpose</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {mine.map((r) => (
                  <tr
                    key={r.id}
                    onClick={() => setViewingId(r.id)}
                    className="cursor-pointer border-b border-[#F1F2F4] text-[14px] text-[#1B2432] hover:bg-[#F7F8F9]"
                  >
                    <td className="py-2.5 pr-3 font-medium tabular-nums">{r.reference}</td>
                    <td className="py-2.5 pr-3">{r.fuelType}</td>
                    <td className="py-2.5 pr-3 tabular-nums">
                      {r.quantity.toLocaleString()} {r.unit}
                    </td>
                    <td className="py-2.5 pr-3">
                      {r.truckLabel || r.capNumber || r.plateNumber ? (
                        <span className="rounded bg-[#F1F2F4] px-2 py-1 text-[12.5px] font-medium text-[#344256]">
                          {r.truckLabel || r.capNumber || r.plateNumber}
                        </span>
                      ) : (
                        <span className="text-[#8A93A0]">—</span>
                      )}
                    </td>
                    <td className="py-2.5 pr-3">{r.requestedFor || "Petroline"}</td>
                    <td className="py-2.5 pr-3 text-[#5C6470]">{r.purpose || "—"}</td>
                    <td className="py-2.5 pr-3">
                      <span
                        className={`rounded px-2 py-1 text-[12px] font-medium ${statusClass(r.status)}`}
                      >
                        {/* The stage in words, not the database's word: Requested
                            means it is on the Head of Engineering's desk. */}
                        {r.status === "Requested" && r.awaitingEngineering
                          ? "Awaiting HOE Review"
                          : fuelBadge(r).label}
                      </span>
                    </td>
                    <td
                      className="py-2.5 pr-3 justify-self-end"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <RowActionMenu
                        open={menuFor === r.id}
                        onOpenChange={(o) => setMenuFor(o ? r.id : null)}
                        label={`Options for ${r.reference}`}
                        width={190}
                        items={[
                          {
                            label: "View Details",
                            onSelect: () => {
                              setMenuFor(null);
                              setViewingId(r.id);
                            },
                          },
                          {
                            label: "Edit request",
                            hidden: r.status === "Dispensed",
                            onSelect: () => {
                              setMenuFor(null);
                              openEdit(r);
                            },
                          },
                          {
                            label: "Remove request",
                            danger: true,
                            hidden: r.status === "Dispensed",
                            onSelect: () => {
                              setMenuFor(null);
                              setRemoving(r);
                            },
                          },
                          {
                            label: "Copy reference",
                            onSelect: () => {
                              setMenuFor(null);
                              void copyReference(r.reference);
                            },
                          },
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <PartnerStatementSection partners={partners} />

      {editing && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-[#141A1F]/60 p-4"
          onClick={() => setEditing(null)}
        >
          <div
            role="dialog"
            aria-label={`Correct ${editing.reference}`}
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[86vh] w-[560px] max-w-full flex-col overflow-hidden rounded-[10px] bg-white shadow-[0px_4px_16px_rgba(12,12,13,0.2)]"
          >
            <div className="border-b border-[#E2E5E9] px-6 py-4">
              <p className="text-[11.4px] uppercase tracking-[0.4px] text-[#8A93A0]">
                Correct tank draw
              </p>
              <p className="text-[20px] font-semibold tabular-nums tracking-[0.4px] text-[#1B2432]">
                {editing.reference}
              </p>
              <p className="mt-1 text-[13px] text-[#5C6470]">
                {editing.status === "Declined"
                  ? "Fix it and it goes back to the desk queue — no need to raise it again."
                  : "Increase it, reduce it — the desk pours the corrected litres."}
              </p>
            </div>
            <div className="sleek-scrollbar grid grid-cols-1 gap-4 overflow-y-auto px-6 py-4 md:grid-cols-2">
              <Field label="Fuel type" required>
                <div className="flex gap-2">
                  {["Diesel", "Gas"].map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setEditFuelType(t)}
                      className={`flex h-10 flex-1 items-center justify-center gap-2 rounded border text-[14px] font-medium tracking-[0.4px] transition-colors ${
                        editFuelType === t
                          ? "border-[#1B2432] bg-[#1B2432] text-white"
                          : "border-[#E2E5E9] bg-white text-[#5C6470] hover:border-[#1B2432]"
                      }`}
                    >
                      <Fuel className="size-4" strokeWidth={1.5} />
                      {t}
                    </button>
                  ))}
                </div>
              </Field>
              <Field label={`Quantity (${quantityUnit(editFuelType)})`} required>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={editQty}
                  onChange={(e) => setEditQty(e.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="Fuel is for">
                <input
                  value={editFor}
                  onChange={(e) => setEditFor(e.target.value)}
                  placeholder="Petroline — our own draw"
                  className={inputClass}
                />
              </Field>
              <Field label="Purpose">
                <input
                  value={editPurpose}
                  onChange={(e) => setEditPurpose(e.target.value)}
                  placeholder="why the fuel is needed"
                  className={inputClass}
                />
              </Field>
              <Field label={editFuelType === "Gas" ? "Cap number" : "Plate number"}>
                <input
                  value={editPlate}
                  onChange={(e) => setEditPlate(e.target.value)}
                  placeholder={editFuelType === "Gas" ? "example: P068" : "example: APP857YL"}
                  className={inputClass}
                />
              </Field>
              <Field label="Note">
                <input
                  value={editNote}
                  onChange={(e) => setEditNote(e.target.value)}
                  placeholder="optional"
                  className={inputClass}
                />
              </Field>
            </div>
            <div className="flex justify-end gap-2 border-t border-[#E2E5E9] px-6 py-4">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="h-10 rounded border border-[#E2E5E9] px-5 text-[14px] font-medium tracking-[0.4px] text-[#5C6470] hover:border-[#1B2432] hover:text-[#1B2432]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={editBusy}
                onClick={() => void handleEditSave()}
                className="h-10 rounded bg-[#ED351D] px-5 text-[14px] font-medium tracking-[0.4px] text-white hover:bg-[#D52F18] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {editBusy ? "Saving…" : "Save correction"}
              </button>
            </div>
          </div>
        </div>
      )}

      <FuelRequestDetails
        row={viewed}
        onClose={() => setViewingId(null)}
        onEdit={
          viewed && viewed.status !== "Dispensed"
            ? () => {
                const r = viewed;
                setViewingId(null);
                openEdit(r);
              }
            : undefined
        }
      />
      <ConfirmDialog
        open={Boolean(removing)}
        busy={deleteBusy}
        tone="danger"
        title="Remove this request?"
        body={
          removing
            ? `${removing.reference} — ${removing.quantity.toLocaleString()} ${removing.unit} of ${removing.fuelType}${removing.requestedFor ? ` for ${removing.requestedFor}` : ""} will leave the desk's queue.`
            : ""
        }
        confirmLabel="Remove"
        onConfirm={() => void handleRemove()}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}
