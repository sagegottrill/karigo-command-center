import { Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  ModalActions,
  ModalField,
  ModalShell,
  FAMILY_LABEL,
  familyOfItem,
  inputClass,
} from "@/components/fleetopsx/store-portal";
import { fetchApi } from "@/lib/fleetopsx/apiClient";
import { authService } from "@/lib/fleetopsx/services";
import { lastAskedBy, rememberAskedBy } from "@/lib/fleetopsx/asked-by";
import type { InventoryItem } from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

const currentUserName = () =>
  authService.getCurrentUser()?.name?.trim() ||
  (typeof window !== "undefined" ? localStorage.getItem("fleetopsx_user_name") || "" : "") ||
  "";

/** The shelf families a brand-new part can be filed under. */
const NEW_PART_CATEGORIES: string[] = [
  FAMILY_LABEL.parts,
  FAMILY_LABEL.lubricants,
  FAMILY_LABEL.tyres,
  FAMILY_LABEL.rims,
  FAMILY_LABEL.batteries,
  "Other",
];

/**
 * ONE LINE OF THE REQUEST.
 *
 * `query` is what the storeman has typed (or the code+name a pick wrote back),
 * `itemId` is the shelf line when one was picked. A line with text and no pick
 * is a part we do not stock — it travels by name, exactly as the single-item
 * "New part" form did.
 */
type Draft = {
  key: string;
  query: string;
  itemId: string;
  name: string;
  category: string;
  quantity: string;
};

const blankLine = (): Draft => ({
  key: Math.random().toString(36).slice(2, 9),
  query: "",
  itemId: "",
  name: "",
  category: NEW_PART_CATEGORIES[0] ?? "Spare Parts",
  quantity: "",
});

/**
 * Request Procurement — the store asks the buying desk to buy what it needs.
 *
 * ONE REQUEST, MANY ITEMS (owner word, 25 Nov 2026): "this particular truck
 * needs battery, brake pad, oil and grease". The form used to take one part and
 * one quantity, so a truck needing four things meant four requests, four
 * approvals and four receipts. A line is now added with Add another item, and
 * the truck the parts are for is named once — the store sends one request that
 * Procurement approves once.
 *
 * Both kinds of line live in the same request: a shelf line (picked from
 * Registered inventory, carrying its SKU and category) and a part we do not
 * stock (typed, filed under a category). NEITHER CARRIES A PRICE (TM's ruling,
 * Nov 2026): the store raises the need, Procurement prices it.
 */
export function RequestProcurementModal({
  items,
  onClose,
  onDone,
  initialItemId,
}: {
  items: InventoryItem[];
  onClose: () => void;
  onDone: () => Promise<void>;
  /** Pre-picked when the row menu's "Procure Request" opened the modal. */
  initialItemId?: string;
}) {
  const seed = useMemo<Draft>(() => {
    const line = blankLine();
    const picked = initialItemId ? items.find((i) => i.id === initialItemId) : null;
    if (!picked) return line;
    return { ...line, itemId: picked.id, query: `${picked.sku} — ${picked.name}` };
  }, [initialItemId, items]);

  const [lines, setLines] = useState<Draft[]>([seed]);
  const [truck, setTruck] = useState("");
  const [note, setNote] = useState("");
  // Opens on the storeman's own name (remembered from their last request), not
  // the desk's shared login — the buyer needs to know WHO asked.
  const [requestedBy, setRequestedBy] = useState(lastAskedBy() || currentUserName());
  const [busy, setBusy] = useState(false);

  /** The code's own sequence: SP0160 before SP1091, never "alphabetical by name". */
  const codeNumber = (sku: string) => Number(String(sku).replace(/\D/g, "")) || 0;
  const shelf = useMemo(
    () =>
      [...items].sort(
        (a, b) => codeNumber(a.sku) - codeNumber(b.sku) || String(a.sku).localeCompare(String(b.sku)),
      ),
    [items],
  );
  /** What a line's typing matches — codes first, in code order. */
  const matchesFor = (text: string) => {
    const q = text.trim().toLowerCase();
    const list = q
      ? shelf.filter(
          (i) => String(i.sku).toLowerCase().includes(q) || String(i.name).toLowerCase().includes(q),
        )
      : shelf;
    return list.slice(0, 8);
  };

  const patch = (key: string, next: Partial<Draft>) =>
    setLines((rows) => rows.map((r) => (r.key === key ? { ...r, ...next } : r)));
  const addLine = () => setLines((rows) => [...rows, blankLine()]);
  const removeLine = (key: string) => setLines((rows) => rows.filter((r) => r.key !== key));

  const pickItem = (line: Draft, item: InventoryItem) =>
    patch(line.key, {
      itemId: item.id,
      query: `${item.sku} — ${item.name}`,
      category: item.category || line.category,
    });
  const typeInLine = (line: Draft, text: string) =>
    // Typing again unpicks the shelf line: the text is the request now.
    patch(line.key, { query: text, itemId: "", name: text });

  /** What the line actually asks for: the picked shelf row, or the typed name. */
  const resolved = (line: Draft) => {
    if (line.itemId) {
      const item = items.find((i) => i.id === line.itemId);
      if (item) return item;
    }
    const typed = line.query.trim();
    if (!typed) return null;
    const exact = shelf.find((i) => String(i.sku).toLowerCase() === typed.toLowerCase());
    if (exact) return exact;
    return { name: typed, sku: "", category: line.category } as InventoryItem;
  };

  const ready = lines
    .map((line) => ({ line, item: resolved(line), quantity: Math.trunc(Number(line.quantity)) }))
    .filter((r) => r.item && Number.isFinite(r.quantity) && r.quantity > 0);

  const submit = async () => {
    if (!ready.length) {
      toast.error("Add at least one item and how many are needed.");
      return;
    }
    const missingQty = lines.some((l) => resolved(l) && !(Math.trunc(Number(l.quantity)) > 0));
    if (missingQty) {
      toast.error("Give every item a quantity.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetchApi<{ created?: number; skipped?: string[]; linkedId?: string }>(
        "/procurement",
        {
          method: "POST",
          body: JSON.stringify({
            lines: ready.map((r) => ({
              partName: r.item!.name || r.item!.sku,
              quantity: r.quantity,
              sku: r.item!.sku || undefined,
              category: r.item!.category || undefined,
              itemId: r.item!.id || undefined,
            })),
            truckReg: truck.trim() || undefined,
            note: note.trim() || undefined,
            requestedBy: requestedBy.trim() || undefined,
            source: "Store",
          }),
        },
      );
      rememberAskedBy(requestedBy);
      if (res?.skipped?.length) {
        toast.warning(
          `${res.skipped.join(", ")} already with the buying desk — the rest of the request was sent.`,
        );
      }
      await onDone();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The request did not reach Procurement.");
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="Request Procurement"
      subtitle="One request for the truck — add every item it needs"
      onClose={onClose}
      width="max-w-[720px]"
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <ModalField label="For truck (cap or plate)">
          <input
            className={inputClass}
            value={truck}
            onChange={(e) => setTruck(e.target.value)}
            placeholder="e.g. P092 or KRD987YM"
            autoComplete="off"
          />
        </ModalField>
        <ModalField label="Requested by:" required>
          <input
            className={inputClass}
            placeholder="e.g. David Doe"
            value={requestedBy}
            onChange={(e) => setRequestedBy(e.target.value)}
          />
        </ModalField>
      </div>

      <div className="mt-3.5">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-[12.5px] font-semibold text-[#1B2432]">Items needed</span>
          <span className="text-[11.5px] text-[#8E95A1]">
            {ready.length} of {lines.length} ready
          </span>
        </div>

        <div className="flex flex-col gap-2.5">
          {lines.map((line, index) => {
            const matches = matchesFor(line.query);
            const typed = line.query.trim();
            const pickedItem = line.itemId ? items.find((i) => i.id === line.itemId) ?? null : null;
            const onShelf = Boolean(pickedItem);
            const newPart = Boolean(typed) && !onShelf;
            return (
              <div
                key={line.key}
                className="rounded-[10px] border border-[#E2E5E9] bg-[#FCFCFD] p-2.5"
              >
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="grid size-[20px] shrink-0 place-items-center rounded-full bg-[#1B2432] text-[10.5px] font-semibold text-white">
                        {index + 1}
                      </span>
                      <input
                        className={inputClass}
                        value={line.query}
                        onChange={(e) => typeInLine(line, e.target.value)}
                        placeholder="Part code (SP0363) or name — a part we don't stock is typed here too"
                        autoComplete="off"
                        inputMode="search"
                      />
                    </div>

                    {!onShelf && matches.length > 0 && (
                      <div className="mt-1 max-h-[132px] overflow-y-auto rounded-[8px] border border-[#E2E5E9] bg-white">
                        {matches.map((i) => (
                          <button
                            key={i.id}
                            type="button"
                            onClick={() => pickItem(line, i)}
                            className="flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left text-[12px] text-[#1B2432] hover:bg-[#F7F8FA]"
                          >
                            <span className="shrink-0 font-semibold">{i.sku}</span>
                            <span className="truncate text-[#5C6470]">{i.name}</span>
                          </button>
                        ))}
                      </div>
                    )}

                    <p className="mt-1 text-[11px] text-[#8E95A1]">
                      {onShelf
                        ? `On record: ${pickedItem!.sku} · ${FAMILY_LABEL[familyOfItem(pickedItem!)]}`
                        : newPart
                          ? "Not on the shelf — Procurement buys it under this name."
                          : "Pick the matching shelf line, or type the name of a part we do not stock."}
                    </p>

                    {newPart && (
                      <select
                        value={line.category}
                        onChange={(e) => patch(line.key, { category: e.target.value })}
                        className={cn(inputClass, "mt-1.5")}
                      >
                        {NEW_PART_CATEGORIES.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="w-[92px] shrink-0">
                    <input
                      type="number"
                      min={1}
                      className={inputClass}
                      value={line.quantity}
                      onChange={(e) => patch(line.key, { quantity: e.target.value })}
                      placeholder="Qty"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => removeLine(line.key)}
                    disabled={lines.length === 1}
                    title={lines.length === 1 ? "A request needs one item" : "Remove this item"}
                    className={cn(
                      "grid size-[32px] shrink-0 place-items-center rounded-[6px] border border-[#E2E5E9] text-[#8A94A3]",
                      lines.length === 1
                        ? "cursor-not-allowed opacity-40"
                        : "hover:border-[#F3D6D6] hover:text-[#B42318]",
                    )}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          onClick={addLine}
          className="mt-2.5 flex items-center gap-1.5 rounded-[6px] border border-dashed border-[#C9D2DC] px-3 py-1.5 text-[12.5px] font-medium text-[#41556B] hover:border-[#1B2432] hover:text-[#1B2432]"
        >
          <Plus className="size-3.5" /> Add another item
        </button>
      </div>

      <div className="mt-3.5">
        <ModalField label="Procurement Note:">
          <textarea
            rows={2}
            placeholder="e.g. P092 needs these before it goes back on the road"
            className="w-full rounded-[8px] border border-[#E2E5E9] bg-white px-3 py-2 text-[13.5px] text-[#1B2432] outline-none placeholder:text-[#9AA2AC] focus:border-[#ED351D]"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </ModalField>
      </div>

      {ready.length > 0 ? (
        <div className="mt-3.5 rounded-[8px] bg-[#EAF7F3] px-4 py-3">
          <p className="text-[13px] font-semibold text-[#1B2432]">
            {ready.length} item{ready.length === 1 ? "" : "s"}
            {truck.trim() ? ` for ${truck.trim()}` : ""} in one request
          </p>
          <p className="mt-0.5 text-[11.5px] text-[#5C6470]">
            {ready.map((r) => `${r.item!.name || r.item!.sku} ×${r.quantity}`).join(" · ")}
          </p>
          <p className="mt-1 text-[11.5px] font-medium text-[#7C8794]">
            Price to be quoted by Procurement · approved there first, then sent to the Transport Manager.
          </p>
        </div>
      ) : null}

      <div className="mt-4">
        <ModalActions onCancel={onClose} submitLabel="Send Request" busy={busy} onAction={submit} />
      </div>
    </ModalShell>
  );
}
