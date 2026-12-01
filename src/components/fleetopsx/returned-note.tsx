import { cn } from "@/lib/utils";
import type { InventoryRequisition } from "@/lib/fleetopsx/types";

const cash = (n: number) => "₦" + Math.round(n).toLocaleString("en-NG");

const when = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-NG", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

/**
 * WHAT CAME BACK — and the money that came off the truck with it.
 *
 * A ticket that has had parts returned is not a quiet ticket: the workshop
 * handed units back and the truck was credited. Both facts belong on the card
 * the workshop and the desks read, so nobody has to open the issue history to
 * find out that a part went back or how much it was worth.
 */
export function ReturnedNote({
  lines,
  className,
  tone = "light",
}: {
  lines: InventoryRequisition[];
  className?: string;
  /** "light" for white cards, "dark" for the navy shells. */
  tone?: "light" | "dark";
}) {
  const back = lines.filter((l) => Number(l.returnedQty ?? 0) > 0);
  if (!back.length) return null;
  const units = back.reduce((n, l) => n + Number(l.returnedQty ?? 0), 0);
  const value = back.reduce((n, l) => n + Number(l.returnedValue ?? 0), 0);
  const stamp = back.reduce<string>((d, l) => {
    const at = String(l.returnedAt ?? "");
    return at > d ? at : d;
  }, "");
  const by = back.map((l) => l.returnedBy).filter(Boolean)[0];
  const names = back.map((l) => `${l.returnedQty} × ${l.part}`).join(", ");
  const dark = tone === "dark";

  return (
    <div
      className={cn(
        "rounded-[8px] border px-3 py-2",
        dark
          ? "border-[#2E7D5B]/60 bg-[#12291F]"
          : "border-[#BFE3CC] bg-[#F1FAF4]",
        className,
      )}
    >
      <p
        className={cn(
          "text-[11px] font-semibold uppercase tracking-[0.4px]",
          dark ? "text-[#7BE0A8]" : "text-[#0F8A4A]",
        )}
      >
        Returned to the store
      </p>
      <p className={cn("mt-0.5 text-[12.5px]", dark ? "text-white" : "text-[#1B2432]")}>
        {names} — {units} {units === 1 ? "unit" : "units"}
        {value > 0 ? ` · ${cash(value)} credited off the truck` : ""}
      </p>
      <p className={cn("text-[11.5px]", dark ? "text-white/60" : "text-[#5C6470]")}>
        {by ? `Taken in by ${by}` : "Taken in at the store"}
        {stamp ? ` · ${when(stamp)}` : ""}
      </p>
    </div>
  );
}
