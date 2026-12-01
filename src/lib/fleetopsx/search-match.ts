/**
 * How a typed search finds a row.
 *
 * Operators search for what is written on the truck, not for what the database
 * stores: they type "KSF 72 YF" for a plate held as "KSF72YF", "p-017" for cap
 * code "P017", or "GRR 171XA" for a registration. A plain `includes` on the raw
 * strings answers "no results" to all three — which is exactly what "search is
 * not working" looks like from the other side of the screen.
 *
 * So a match is either the literal substring OR the same comparison with case,
 * spaces and punctuation stripped from BOTH sides.
 */

/** Comparison key: lower-case, alphanumerics only. */
export function searchKey(value: string | null | undefined): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * True when the query is found in the haystack.
 *
 * An empty query matches everything (the caller is not filtering). A query of
 * nothing but punctuation matches nothing — it must never accidentally match
 * every row.
 */
export function matchesQuery(haystack: string, query: string): boolean {
  const typed = query.trim();
  if (!typed) return true;
  if (haystack.toLowerCase().includes(typed.toLowerCase())) return true;
  const loose = searchKey(typed);
  if (!loose) return false;
  return searchKey(haystack).includes(loose);
}

/**
 * Search a row FIELD BY FIELD, and treat a typed asset code as a code.
 *
 * The fleet desk types a truck number — `P092`, `B021`, `KRD987YM` — and means
 * that truck, not every row whose text happens to contain those characters
 * (owner word, 24 Nov 2026: "I put P092, it is supposed to show only truck
 * P092"). `matchesQuery` compares one glued-together string, so a code could
 * match inside a longer code or across the join between two fields.
 *
 * Here every word the reader types must match one of the row's OWN fields:
 *  · a code (letters + digits, or a bare number) must BE a field, or be the
 *    beginning of one — `P09` finds `P092`, `P092` never finds `SP0924`;
 *  · a plain word (a location, a body type, a driver) still matches anywhere
 *    in a field, so "depot" and "full sided" keep working.
 */
export function matchesFields(
  fields: Array<string | null | undefined>,
  query: string,
): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const plain = fields.map((f) => String(f ?? "").toLowerCase());
  const keys = plain.map(searchKey);
  // Every word of every field, so a code that sits inside a label — the card
  // reads "Head P092", the ticket stores the plate — is still that code.
  const words = plain.flatMap((p) => p.split(/[^a-z0-9]+/)).filter(Boolean);
  return tokens.every((token) => {
    const loose = searchKey(token);
    if (!loose) return false;
    const hasLetter = /[a-z]/.test(loose);
    const hasDigit = /\d/.test(loose);
    if (hasLetter && hasDigit) {
      // A truck number: the whole code, the start of a field that is a code, or
      // a word of a label. Never a fragment inside a longer code, and never two
      // fields read as one string.
      return keys.some((k) => k === loose || k.startsWith(loose)) || words.includes(loose);
    }
    if (!hasLetter && hasDigit) {
      // A bare number (a salary number, part of a plate): allow it anywhere in
      // one field, so "987" still finds KRD987YM.
      return plain.some((p) => p.includes(token));
    }
    return plain.some((p) => p.includes(token));
  });
}

/**
 * The searchable text for one dispatch: request id, partner, consignee, cargo,
 * the truck's own numbers (cap code and plate, as the operators say them), the
 * tail, the driver and both ends of the run.
 *
 * Shared so a truck number finds a request here AND on the dispatch board —
 * looking for the same truck on two screens must not give two answers.
 */
export function dispatchSearchText(trip: {
  customer?: string | null;
  customerConsignee?: string | null;
  cargo?: string | null;
  dropoff?: string | null;
  dropoffAddress?: string | null;
  pickup?: string | null;
  loadingSite?: string[] | string | null;
  status?: string | null;
  truckReg?: string | null;
  headId?: string | null;
  tailNumber?: string | null;
  tailType?: string | null;
  requestedTruckType?: string | null;
  driverName?: string | null;
  driverPhone?: string | null;
}): string {
  const sites = Array.isArray(trip.loadingSite)
    ? trip.loadingSite.join(" ")
    : (trip.loadingSite ?? trip.pickup ?? "") || "";
  // The record's uuid is deliberately left out: with punctuation stripped it
  // matches almost any short numeric query and would make a truck number
  // unsearchable. Callers add the display id the operators actually read.
  return [
    trip.customer,
    trip.customerConsignee,
    trip.cargo,
    trip.requestedTruckType,
    trip.tailType,
    trip.tailNumber,
    trip.truckReg,
    trip.headId,
    trip.driverName,
    trip.driverPhone,
    sites,
    trip.dropoff,
    trip.dropoffAddress,
    trip.status,
  ]
    .filter(Boolean)
    .join(" ");
}
