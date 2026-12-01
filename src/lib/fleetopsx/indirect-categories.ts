/**
 * The Indirect Expense ledger's categories (Accounts > Indirect Expense) —
 * what makes up indirect cost, in the Transport Manager's own words: the
 * consumables the store buys and issues (Spare Parts, Tyres, Lubricant,
 * Battery, Rim) plus the labour that fits them (External Labour, read from
 * the workshop's work orders).
 *
 * "Other Expenses" stays as the ledger's tail for the non-trip rows that are
 * neither of the six (police claims, insurance, medical) — removing it would
 * delete real money from the ledger's total.
 */
export const INDIRECT_CATEGORIES = [
  "Spare Parts",
  "Tyres",
  "Lubricant",
  "Battery",
  "Rim",
  "External Labour",
  "Other Expenses",
] as const;

export type IndirectCategory = (typeof INDIRECT_CATEGORIES)[number];

export type StoreLineCategory = "Spare Parts" | "Tyres" | "Lubricant" | "Battery" | "Rim";

/**
 * Classify a store-ledger line (a purchase or an issue) by what it bought,
 * from the item's own operating name — the same words the store floor uses.
 *
 * ANYTHING TYRE IS TYRES (owner word, 20 Nov 2026). The floor does not spell
 * the word one way: the shelf holds "Tyre 315/80R22.5" beside "Wheel Barrow
 * Tire", and the yard itself says "taya". The board reported ₦0 for tyres
 * because the row it was given said one of the other words. Every spelling is
 * caught here, and it is tested FIRST so a tyre that carries its rim in the
 * name ("Tyre Rim 19.5") still lands in Tyres rather than Rim — a rim bought
 * as part of a wheel assembly is still tyre money.
 */
const TYRE = /tyre|tire|taya|taia/i;
const RIM = /\brims?\b|\brim\b|\brim[-\s]/i;

export function classifyStoreLine(text: string): StoreLineCategory {
  if (TYRE.test(text)) return "Tyres";
  if (RIM.test(text)) return "Rim";
  if (/batter/i.test(text)) return "Battery";
  if (/lubr|oil|grease|hydraulic/i.test(text)) return "Lubricant";
  return "Spare Parts";
}
