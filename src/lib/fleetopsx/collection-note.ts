/**
 * THE STORE'S OWN EVIDENCE.
 *
 * When the store hands a part over the counter, the signature on the ticket is
 * the only proof the part ever left the shelf and who walked away with it.
 * Screens pass; a dispute with engineering a month later does not. So issuing
 * ends with a paper: the DELIVERY NOTE — the items and their quantities, who
 * issued them, who collected them, and the collector's own signature with their
 * name beneath it.
 *
 * It carries NO money. The note proves what left the shelf and who walked away
 * with it; prices and values belong to the ledger, not to a signature slip that
 * goes out to a workshop floor.
 *
 * Printed through its own window rather than CSS-hidden DOM: a sheet that
 * depends on the page behind it prints whatever that page happens to be
 * showing, and the store prints this for a file, weeks later.
 */

export type CollectionNoteLine = {
  sku?: string | null;
  name: string;
  quantity: number;
  unitPrice?: number | null;
};

/**
 * `collectedBy` stays on the digital record when the counter types it, but it is
 * NOT printed: the sheet leaves a ruled blank line so the person collecting
 * writes their own name by hand after printing.
 */
export type CollectionNote = {
  /** The ticket the parts was drawn against. */
  reference: string;
  /** When the handover happened (ISO). Defaults to now. */
  issuedAt?: string | null;
  /** The store officer behind the counter. */
  issuedBy?: string | null;
  /** The person who physically took the parts — printed under their signature. */
  collectedBy?: string | null;
  /**
   * The asset the parts went to, as the yard names it: "Head P073" or
   * "Tail T012". Never the plate — the workshop floor does not read plates.
   */
  truck?: string | null;
  description?: string | null;
  /** Data URL of the signature captured at the counter, when we have it. */
  signature?: string | null;
  lines: CollectionNoteLine[];
};

const esc = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const stamp = (value?: string | null) => {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

/** The store's delivery note — one page, signed by the person who collected. */
export function collectionNoteHtml(note: CollectionNote): string {
  const lines = note.lines.filter((l) => l.name.trim() || l.sku);
  const totalUnits = lines.reduce((sum, l) => sum + Math.abs(Number(l.quantity) || 0), 0);
  const rows = lines.length
    ? lines
        .map((l, i) => {
          const qty = Math.abs(Number(l.quantity) || 0);
          return `<tr>
        <td class="num">${i + 1}</td>
        <td><strong>${esc(l.sku || "—")}</strong><span class="sub">${esc(l.name || "")}</span></td>
        <td class="center">${qty.toLocaleString("en-NG")}</td>
      </tr>`;
        })
        .join("")
    : `<tr><td colspan="3" class="empty">No items on this note.</td></tr>`;

  const signature = note.signature
    ? `<img class="sig" src="${esc(note.signature)}" alt="Collector signature" />`
    : `<span class="sig-empty">Signature</span>`;

  return `<!doctype html><html><head><meta charset="utf-8">
<title>${esc(note.reference)} — delivery note</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color: #1B2432; margin: 26px; font-size: 12px; }
  .head { display: flex; justify-content: space-between; align-items: flex-start;
          border-bottom: 2px solid #1B2432; padding-bottom: 10px; margin-bottom: 14px; }
  .brand { font-size: 15px; font-weight: 700; letter-spacing: .3px; }
  .brand span { display: block; font-size: 10.5px; font-weight: 400; color: #5C6470; margin-top: 2px; }
  h1 { font-size: 14px; margin: 0 0 2px; text-transform: uppercase; letter-spacing: .8px; }
  .ref { font-size: 11px; color: #5C6470; }
  .meta { display: flex; flex-wrap: wrap; gap: 4px 28px; margin: 0 0 14px; font-size: 11.5px; }
  .meta div strong { font-weight: 600; }
  .meta div span { color: #5C6470; }
  /* A blank ruled space: the collector writes their name by hand after the
     sheet is printed, so the paper never carries a name we merely guessed. */
  .meta .fill { display: inline-block; min-width: 190px; height: 13px;
                border-bottom: 1px solid #1B2432; vertical-align: bottom; }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  th { text-align: left; text-transform: uppercase; letter-spacing: .4px; font-size: 9.5px;
       color: #5C6470; border-bottom: 1px solid #1B2432; padding: 6px; }
  td { border-bottom: 1px solid #E2E5E9; padding: 7px 6px; vertical-align: top; }
  td .sub { display: block; font-size: 10px; color: #5C6470; margin-top: 2px; }
  td.num { width: 26px; color: #8E95A1; }
  td.center { text-align: center; width: 70px; }
  td.right { text-align: right; width: 100px; white-space: nowrap; }
  td.empty { text-align: center; color: #8E95A1; padding: 20px; }
  tfoot td { border-bottom: none; font-weight: 600; padding-top: 10px; }
  .desc { margin: 12px 0 0; padding: 8px 10px; border: 1px solid #E2E5E9; border-radius: 4px;
          font-size: 11px; color: #5C6470; }
  .signs { display: flex; gap: 26px; margin-top: 34px; }
  .sign { flex: 1; min-width: 0; }
  .sign .line { border-bottom: 1px solid #1B2432; height: 52px; display: flex; align-items: flex-end; }
  .sign .label { font-size: 10px; text-transform: uppercase; letter-spacing: .4px; color: #5C6470; margin-top: 5px; }
  .sign .who { font-size: 11.5px; font-weight: 600; margin-top: 2px; min-height: 14px; }
  .sig { max-height: 50px; max-width: 100%; object-fit: contain; }
  .sig-empty { display: block; font-size: 10px; color: #B6BCC5; padding-bottom: 4px; }
  .foot { margin-top: 26px; border-top: 1px solid #E2E5E9; padding-top: 8px;
          font-size: 9.5px; color: #8E95A1; display: flex; justify-content: space-between; }
  @page { margin: 14mm; }
</style></head><body>
  <div class="head">
    <div class="brand">Petroline Transport Ltd<span>Parts &amp; Store — delivery note</span></div>
    <div style="text-align:right">
      <h1>Delivery Note</h1>
      <div class="ref">Ticket ${esc(note.reference)}</div>
    </div>
  </div>

  <div class="meta">
    <div><span>Issued</span> <strong>${esc(stamp(note.issuedAt))}</strong></div>
    <div><span>Issued by</span> <strong>${esc(note.issuedBy || "—")}</strong></div>
    <!-- Left blank on purpose: the person collecting writes their name here, by
         hand, after the note is printed. -->
    <div><span>Collected by</span> <span class="fill"></span></div>
    <div><span>Truck</span> <strong>${esc(note.truck || "Store floor")}</strong></div>
  </div>

  <table>
    <thead><tr>
      <th class="num">#</th><th>Part</th><th class="center">Qty</th>
    </tr></thead>
    <tbody>${rows}</tbody>
    <tfoot><tr>
      <td></td>
      <td>${esc(String(lines.length))} line${lines.length === 1 ? "" : "s"} · ${esc(String(totalUnits))} unit${totalUnits === 1 ? "" : "s"}</td>
      <td class="center">${esc(String(totalUnits))}</td>
    </tr></tfoot>
  </table>


  <div class="signs">
    <div class="sign">
      <div class="line">${signature}</div>
      <div class="label">Signature of person collecting</div>
      <!-- Blank for the collector's own handwriting — the signature above and
           the name below are both written at the counter, in pen. -->
      <div class="who"></div>
    </div>
    <div class="sign">
      <div class="line"></div>
      <div class="label">Signature of store officer</div>
      <div class="who">${esc(note.issuedBy || "")}</div>
    </div>
    <!-- THE THIRD SIGNATURE (owner word, 25 Nov 2026): the handover closes only
         when the Transport Manager has signed it as well — the store officer
         issues, the collector receives, the TM authorises. Left blank for pen
         like the other two: the sheet must not carry a name nobody wrote. -->
    <div class="sign">
      <div class="line"></div>
      <div class="label">Signature of transport manager</div>
      <div class="who"></div>
    </div>
  </div>

  <div class="foot">
    <span>Evidence of collection — goods received as listed above.</span>
    <span>Printed ${esc(stamp(new Date().toISOString()))} · FleetOpsX</span>
  </div>
</body></html>`;
}

/** Open the note in its own window and send it to the printer. */
export function printCollectionNote(note: CollectionNote): boolean {
  const html = collectionNoteHtml(note);
  const win = window.open("", "_blank", "width=900,height=960");
  if (!win) return false;
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
  // The signature image needs a beat before the print dialog measures the page.
  window.setTimeout(() => {
    try {
      win.print();
    } catch {
      /* the window still holds the sheet — the officer can print from it */
    }
  }, 260);
  return true;
}
