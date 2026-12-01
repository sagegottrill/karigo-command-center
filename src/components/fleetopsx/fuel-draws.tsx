import { useState } from "react";
import { createPortal } from "react-dom";
import { Printer } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import type { FuelRequest } from "@/lib/fleetopsx/types";

/**
 * ONE TANK-DRAW CARD, TWO BOARDS.
 *
 * Engineering has two request boards: the authorization board
 * (/workspace/app/engineering-requests) and the older RequestsBoard component.
 * Both used to draw the same fuel request in their own words — one showed the
 * litre count and the purpose, the other a stock table; one offered "Review and
 * Approve", the other "Review Request"; one listed cleared and declined draws
 * as history, the other only what still needs a word. A draw therefore looked
 * different depending on which page the Head of Engineering opened.
 *
 * The rules and the markup now live here, so the two boards cannot drift:
 * which draws are still in the loop, what a card says, and which decisions it
 * offers at each stage.
 */

/** The unit a quantity chip prints — the bulk tank's Diesel/Gas words, shelf oil in litres. */
export const qtyChipLabel = (qty: number, name: string) =>
  name === "Gas" ? `${qty.toLocaleString("en-NG")} kg` : `${qty.toLocaleString("en-NG")}litres`;

/** One card's printable slip — the printer icon on the card. */
export function printRequestSlip(
  head: string,
  meta: string,
  description: string,
  lines: Array<[string, string, string]>,
) {
  const win = window.open("", "_blank", "width=760,height=680");
  if (!win) {
    toast.error("The print sheet could not be opened — allow pop-ups.");
    return;
  }
  const rows = lines
    .map(([a, b, c]) => `<tr><td>${a}</td><td>${b}</td><td>${c}</td></tr>`)
    .join("");
  win.document.write(
    `<!doctype html><html><head><title>${head}</title>
    <style>body{font-family:system-ui,sans-serif;padding:32px;color:#1B2432}
    h1{font-size:20px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:16px}
    td,th{border:1px solid #E2E5E9;padding:8px;text-align:left;font-size:14px}th{background:#F7F8FA}</style>
    </head><body><h1>${head}</h1><p>${meta}</p>
    <p><strong>Description:</strong> ${description || "&mdash;"}</p>
    <table><tr><th>Item</th><th>Quantity</th><th>Available stock</th></tr>${rows}</table>
    <p><small>Engineering Requests Authorization &mdash; FleetOpsX</small></p>
    </body></html>`,
  );
  win.document.close();
  win.focus();
  win.print();
}

/**
 * WHICH TANK DRAWS ARE STILL IN THE LOOP.
 *
 * A draw leaves this board the moment it is authorized — the litres belong to
 * the Diesel & Gas module from the approval onward — and a draw still waiting
 * on Engineering is not the Transport Manager's yet. So the board lists exactly
 * two stages: what HOE has cleared (waiting on the TM) and, for the HOE's own
 * seat, what is waiting on him. Walk-in sales never belong here.
 */
export function engineeringDraws(fuel: FuelRequest[], canReview: boolean) {
  return fuel
    .filter(
      (f) =>
        f.source === "Internal Use" &&
        // A partner's own draw is not an internal one, however it is stored —
        // it belongs to the Transport Manager, never to this board.
        !f.raisedByPartner &&
        (f.status === "HOE Approved" || (f.status === "Requested" && canReview)),
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/**
 * THE HEAD OF ENGINEERING'S REVIEW — a dialog, not a stray click.
 *
 * A store's diesel leaving the tank is money leaving the yard, so it gets the
 * same weight the parts desk's review does: the draw laid out in full
 * (reference, fuel, litres, truck, raiser, purpose) and two deliberate buttons.
 * `window.confirm` was a single click away from a 20-litre approval and could
 * not even record why a draw was turned down.
 */
export function FuelReviewDialog({
  row,
  busy,
  onClose,
  onValidate,
  onDecline,
}: {
  row: FuelRequest;
  busy: boolean;
  onClose: () => void;
  /** Records the validation. Resolves once the board has refreshed. */
  onValidate: () => Promise<void> | void;
  /** Records the decline, with the reason attached to the record. */
  onDecline: (reason: string) => Promise<void> | void;
}) {
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const trimmed = reason.trim();

  const truck =
    row.truckLabel ||
    (row.plateNumber === "WORKSHOP" ? "Workshop" : row.plateNumber || "Not tied to a truck");

  const field = (label: string, value: string) => (
    <div className="flex flex-col gap-0.5">
      <span className="text-[11px] font-semibold uppercase tracking-[0.5px] text-[#8E95A1]">
        {label}
      </span>
      <span className="text-[14px] font-medium text-[#1B2432]">{value}</span>
    </div>
  );

  // Mounted on <body>, not inside the board: the dialog is its own layer, so
  // opening it never depends on the page tree above it re-laying out.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#141A1F]/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Review fuel draw"
      // Outside clicks do not dismiss it: a validation is a deliberate act.
    >
      <div
        className="my-6 flex w-full max-w-[560px] flex-col rounded-[14px] bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="m-2.5 rounded-[10px] bg-[#1B2432] px-4 py-3.5">
          <h3 className="text-[17px] font-semibold text-white">Review Fuel Draw</h3>
          <p className="text-[12px] text-white/60">
            {row.reference} • {row.requestedBy || "\u2014"}
          </p>
        </div>

        <div className="flex flex-col gap-4 px-5 pb-5">
          <div className="grid grid-cols-2 gap-3 rounded-[6px] border border-[#E2E5E9] bg-[#F7F8FA] px-3 py-3 sm:grid-cols-4">
            {field("Reference", row.reference)}
            {field("Fuel", row.fuelType)}
            {field("Quantity", `${row.quantity.toLocaleString("en-NG")} ${row.unit || "LITRES"}`)}
            {field("Truck", truck)}
          </div>

          <div className="rounded-[6px] border border-[#E2E5E9] bg-white px-3 py-2.5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.5px] text-[#8E95A1]">
              Raised by
            </p>
            <p className="mt-0.5 text-[13.5px] text-[#1B2432]">
              {row.requestedBy || "\u2014"}
              {row.requestedFor ? ` · for ${row.requestedFor}` : ""}
              {row.createdAt ? ` · ${String(row.createdAt).slice(0, 10)}` : ""}
            </p>
          </div>

          <div className="rounded-[6px] border border-[#E2E5E9] bg-[#F7F8FA] px-3 py-2.5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.5px] text-[#8E95A1]">
              Purpose
            </p>
            <p className="mt-0.5 text-[13.5px] text-[#1B2432]">{row.purpose || "\u2014"}</p>
          </div>

          {declining ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-[#1B2432]">
                Why is this draw declined? <span className="text-[#ED351D]">*</span>
              </span>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                autoFocus
                placeholder="Attached to the record — the raiser reads this."
                className="w-full rounded border border-[#E2E5E9] px-3 py-2 text-[13.5px] text-[#1B2432] outline-none focus:border-[#1B2432]"
              />
            </label>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#E2E5E9] pt-4">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="h-10 rounded border border-[#D3D7DE] px-4 text-[14px] font-medium text-[#1B2432] hover:bg-[#F7F8FA] disabled:opacity-60"
            >
              Cancel
            </button>
            {declining ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setDeclining(false);
                    setReason("");
                  }}
                  className="h-10 rounded border border-[#D3D7DE] px-4 text-[14px] font-medium text-[#5C6470] hover:bg-[#F7F8FA] disabled:opacity-60"
                >
                  Keep it pending
                </button>
                <button
                  type="button"
                  // A decline without a reason is not a decision the record can carry.
                  disabled={busy || trimmed === ""}
                  onClick={() => void onDecline(trimmed)}
                  className={cn(
                    "h-10 rounded px-4 text-[14px] font-medium text-white",
                    trimmed === "" ? "bg-[#C4CAD2]" : "bg-[#ED351D] hover:bg-[#d62e19]",
                  )}
                >
                  {busy ? "Declining…" : "Confirm decline"}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setDeclining(true)}
                  className="h-10 rounded border border-[#ED351D] px-4 text-[14px] font-medium text-[#ED351D] hover:bg-[#FDECEA] disabled:opacity-60"
                >
                  Decline draw
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onValidate()}
                  className="h-10 rounded bg-[#34C759] px-4 text-[14px] font-medium text-white hover:bg-[#2cab4e] disabled:opacity-60"
                >
                  {busy ? "Validating…" : "Validate draw"}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A decision button's look: enabled green authorize, white reject, gray pending. */
export function DecisionButtons({
  hoePending,
  busy,
  onReject,
  onAuthorize,
  onEdit,
  onReview,
  onPrint,
  authorizeLabel = "Authorize Part Approval",
}: {
  /** Still on the Head of Engineering's desk — the design's disabled gray button. */
  hoePending: boolean;
  /** The Head of Engineering reviewing his own queue, on this same card. */
  onReview?: () => void;
  busy: boolean;
  onReject?: () => void;
  onAuthorize?: () => void;
  /** The authorizing desk's correction to the ask — a wrong part, a wrong count. */
  onEdit?: () => void;
  onPrint: () => void;
  authorizeLabel?: string;
}) {
  if (hoePending) {
    return (
      <div className="flex items-center gap-2">
        {/* Before the Head of Engineering decides it, the ask is still the
            raiser's: correct it, or withdraw it if it was raised in error. */}
        {onEdit ? (
          <button
            type="button"
            disabled={busy}
            onClick={onEdit}
            className="h-9 rounded-lg border border-[#E2E5E9] bg-white px-3.5 text-[13px] font-medium text-[#1B2432] hover:bg-[#F7F8FA] disabled:opacity-60"
          >
            Edit Request
          </button>
        ) : null}
        {onReview ? (
          <button
            type="button"
            disabled={busy}
            onClick={onReview}
            className="h-9 rounded-lg bg-[#2ECC71] px-3.5 text-[13px] font-medium text-white hover:bg-[#28b564] disabled:opacity-60"
          >
            Review Request
          </button>
        ) : (
          <button
            type="button"
            disabled
            title="Awaiting Head of Engineering review"
            className="h-9 rounded-lg bg-[#C4CAD2] px-3.5 text-[13px] font-medium text-white"
          >
            Authorize Approval
          </button>
        )}
        <button
          type="button"
          onClick={onPrint}
          aria-label="Print request slip"
          className="grid size-9 place-items-center rounded-lg text-[#8E95A1] hover:bg-[#F1F2F4] hover:text-[#1B2432]"
        >
          <Printer className="size-4" strokeWidth={1.75} />
        </button>
      </div>
    );
  }
  // A DESK THAT ONLY TRACKS GETS NO DECISION. Maintenance raises the ask and
  // follows it; the Transport Manager is the one who authorizes.
  if (!onReject && !onAuthorize) {
    return (
      <div className="flex items-center gap-2">
        {onEdit ? (
          <button
            type="button"
            disabled={busy}
            onClick={onEdit}
            className="h-9 rounded-lg border border-[#E2E5E9] bg-white px-3.5 text-[13px] font-medium text-[#1B2432] hover:bg-[#F7F8FA] disabled:opacity-60"
          >
            Edit Request
          </button>
        ) : null}
        <span className="text-[12.5px] font-medium text-[#8E95A1]">
          Awaiting authorization
        </span>
        <button
          type="button"
          onClick={onPrint}
          aria-label="Print request slip"
          className="grid size-9 place-items-center rounded-lg text-[#8E95A1] hover:bg-[#F1F2F4] hover:text-[#1B2432]"
        >
          <Printer className="size-4" strokeWidth={1.75} />
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      {onEdit ? (
        <button
          type="button"
          disabled={busy}
          onClick={onEdit}
          className="h-9 rounded-lg border border-[#E2E5E9] bg-white px-3.5 text-[13px] font-medium text-[#1B2432] hover:bg-[#F7F8FA] disabled:opacity-60"
        >
          Edit Request
        </button>
      ) : null}
      <button
        type="button"
        disabled={busy}
        onClick={onReject}
        className="h-9 rounded-lg border border-[#E2E5E9] bg-white px-3.5 text-[13px] font-medium text-[#5C6470] hover:bg-[#F7F8FA] disabled:opacity-60"
      >
        Reject Request
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onAuthorize}
        className="h-9 rounded-lg bg-[#2ECC71] px-3.5 text-[13px] font-medium text-white hover:bg-[#28b564] disabled:opacity-60"
      >
        {authorizeLabel}
      </button>
      <button
        type="button"
        onClick={onPrint}
        aria-label="Print request slip"
        className="grid size-9 place-items-center rounded-lg text-[#8E95A1] hover:bg-[#F1F2F4] hover:text-[#1B2432]"
      >
        <Printer className="size-4" strokeWidth={1.75} />
      </button>
    </div>
  );
}

/**
 * ONE TANK DRAW, AS THE HEAD OF ENGINEERING READS IT.
 *
 * The card is the same on both boards: who raised it, what it is for, the
 * litres and the tank that will pour them, then the decision this stage allows
 * — review while it is his, authorize/reject once Engineering has cleared it.
 */
export function FuelDrawCard({
  row,
  tankStock,
  busy,
  canReview,
  canAuthorize,
  onReview,
  onReject,
  onAuthorize,
  onPrint,
}: {
  row: FuelRequest;
  /** Litres in the bulk tank per fuel type — the "Available Stock" column. */
  tankStock: Record<string, number>;
  busy: boolean;
  /** The Head of Engineering's own seat: the draw is still his to validate. */
  canReview: boolean;
  /** The Transport Manager's seat: the draw has been validated and waits on him. */
  canAuthorize: boolean;
  onReview: () => void;
  onReject: () => void;
  onAuthorize: () => void;
  onPrint: () => void;
}) {
  const r = row;
  const hoe = canReview;
  const stock = tankStock[r.fuelType];
  return (
    <div className="rounded-[10px] border border-[#E2E5E9] bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[15px] font-semibold text-[#1B2432]">
            {r.truckLabel ||
              (r.plateNumber === "WORKSHOP"
                ? "Workshop"
                : r.plateNumber || r.reference)}
          </p>
          <p className="mt-0.5 text-[13px] text-[#344256]">
            Requested by:{" "}
            <span className="font-medium">
                            {r.requestedBy || "\u2014"}
            </span>
          </p>
        </div>
        <DecisionButtons
          hoePending={hoe}
          busy={busy}
          // A tank draw is not a part approval — the same control, in the
          // words of the thing being signed for.
          authorizeLabel="Authorize Fuel Draw"
          // Engineering clears the draw first — its own seat does that here, in
          // the same words as the parts desk.
          onReview={hoe ? onReview : undefined}
          onReject={hoe ? onReject : canAuthorize ? onReject : undefined}
          onAuthorize={canAuthorize && !hoe ? onAuthorize : undefined}
          onPrint={onPrint}
        />
      </div>
      <div className="mt-2 rounded-md border border-[#E2E5E9] bg-[#FCFCFD] px-3 py-2.5">
        <p className="text-[13px] font-semibold text-[#1B2432]">Description:</p>
        <p className="mt-0.5 text-[13px] text-[#344256]">{r.purpose || "\u2014"}</p>
      </div>
      <div className="mt-2 overflow-hidden rounded-md border border-[#E2E5E9]">
        <div className="grid grid-cols-[1fr_90px_140px] items-center bg-[#F1F3F5] px-3 py-1.5 text-[13px] text-[#5C6470]">
          <span>Lubricant</span>
          <span className="text-center">Quantity</span>
          <span className="text-right">Available Stock</span>
        </div>
        <div className="grid grid-cols-[1fr_90px_140px] items-center border-t border-[#E2E5E9] bg-white px-3 py-1.5">
          <span className="text-[13.5px] text-[#344256]">{r.fuelType}</span>
          <span className="justify-self-center rounded-md border border-[#E2E5E9] px-2.5 py-0.5 text-[13px] font-medium tabular-nums text-[#344256]">
            {qtyChipLabel(r.quantity, r.fuelType)}
          </span>
          <span className="text-right text-[13px] font-medium tabular-nums text-[#344256]">
            {stock != null ? qtyChipLabel(Number(stock), r.fuelType) : "\u2014"}
          </span>
        </div>
      </div>
    </div>
  );
}
