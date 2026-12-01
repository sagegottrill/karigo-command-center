/**
 * THE OFFICIAL VOUCHER, ON PAPER (owner word, 19 Nov 2026).
 *
 * The voucher preview's Print button used to hand the whole SCREEN to the
 * browser's print dialog: the sidebar, the filters, the pager and the other
 * twenty rows all came out with the certificate, and the office got one copy of
 * a page nobody could file. A disbursal voucher is a two-part document — the
 * Accounts copy that stays in the office and the department copy that travels
 * with the driver — so it is now composed here, at A4, two copies per sheet with
 * a cut line between them, and printed from a hidden frame.
 *
 * Everything printed is the figure the board captured; nothing is recomputed.
 * The driver's staff number is the one extra read: the voucher is signed against
 * a man, and "Hassan" alone does not identify him on a payroll file.
 */

export type VoucherPrintPayload = {
  /** `VD-99E3B8` — the certificate's own number. */
  ref: string;
  dest: string;
  truck: string;
  driver: string;
  /** `[label, amount]`, in the order the preview lists them. */
  items: [string, number][];
  total: string;
  /** `[label, value]` for the payment details block. */
  pay: [string, string | undefined][];
  by: string;
  partner: string;
  customer: string;
  driverName: string;
};

const esc = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );

/** The driver's staff number, read from the roster by exact name. Best effort. */
async function staffNumberOf(name: string): Promise<string> {
  const want = String(name || "").trim().toLowerCase();
  if (!want) return "";
  try {
    const token =
      typeof window !== "undefined" ? window.localStorage.getItem("fleetopsx_token") : null;
    const res = await fetch("/api/drivers", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const list = res.ok ? await res.json() : [];
    const hit = (Array.isArray(list) ? list : []).find(
      (row: any) => String(row?.name ?? "").trim().toLowerCase() === want,
    );
    return hit?.staffId ? String(hit.staffId) : "";
  } catch {
    return "";
  }
}

const CSS =
  "@page{size:A4;margin:8mm}*{box-sizing:border-box}body{margin:0;font:11.5px/1.4 Arial,Helvetica,sans-serif;color:#1B2432}" +
  ".copy{height:135mm;break-inside:avoid;padding:5mm 6mm;border:1px solid #C9CED6;border-radius:3mm;display:flex;flex-direction:column;overflow:hidden}" +
  "header{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1.5px solid #1B2432;padding-bottom:2mm}" +
  ".co{font-weight:800;font-size:16px;letter-spacing:.4px}.t{font-size:14px;margin-top:1mm}.lab{border:1.5px solid #1B2432;padding:1.2mm 3.5mm;font-weight:800;font-size:12px;letter-spacing:.6px}" +
  ".meta{display:grid;grid-template-columns:repeat(3,1fr);gap:1.6mm 3mm;margin:2.2mm 0}.meta span,.pay span{display:block;color:#6B7788;font-size:10px;text-transform:uppercase;letter-spacing:.3px}.meta b{font-size:12px}" +
  ".cols{display:grid;grid-template-columns:1.35fr 1fr;gap:4mm;flex:1;align-items:start}table{width:100%;border-collapse:collapse}th,td{padding:.8mm 1.8mm;border-bottom:1px solid #E2E5E9;text-align:left}th{background:#F1F2F4;font-size:11px;text-transform:uppercase}" +
  ".n{text-align:right;font-variant-numeric:tabular-nums}tfoot td{font-weight:800;font-size:13px;border-top:1.5px solid #1B2432;border-bottom:none}" +
  ".pay .h{font-weight:800;font-size:12px;text-transform:uppercase;margin-bottom:1.5mm}.pay>div{margin-bottom:1.4mm}.pay b{font-size:13px}.by{font-size:11.5px;color:#41556B}" +
  ".sig{display:grid;grid-template-columns:1.2fr 1.2fr .8fr;gap:5mm;margin-top:3mm}.sig div{border-top:1px solid #1B2432;padding-top:1mm;font-size:11px;color:#41556B}" +
  "footer{font-size:9.5px;color:#8896A6;margin-top:1.5mm;text-align:right}" +
  ".cut{height:8mm;display:flex;align-items:center;gap:2mm;color:#8896A6;font-size:8.5px}.cut:before,.cut:after{content:'';flex:1;border-top:1.5px dashed #8896A6}";

/** Compose and print the two-part voucher. */
export async function printVoucher(data: VoucherPrintPayload): Promise<void> {
  const staffNo = await staffNumberOf(data.driverName);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const printed = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

  const items = data.items
    .map((it) => `<tr><td>${esc(it[0])}</td><td class=n>${esc(Number(it[1]).toLocaleString("en-NG"))}</td></tr>`)
    .join("");
  const pay = data.pay
    .map((p) => `<div><span>${esc(p[0])}</span><b>${esc(p[1] || "Not recorded")}</b></div>`)
    .join("");
  const cell = (label: string, value?: string) =>
    `<div><span>${label}</span><b>${esc(value || "—")}</b></div>`;

  const copy = (label: string) =>
    `<section class=copy><header><div><div class=co>PETROLINE TRANSPORT LTD</div><div class=t>Official Voucher <b>${esc(data.ref)}</b></div></div><div class=lab>${label}</div></header>` +
    `<div class=meta>${cell("Destination", data.dest)}${cell("Partner", data.partner)}${cell("Customer", data.customer)}${cell("Truck Head", data.truck)}${cell("Driver", data.driver)}${cell("Staff No.", staffNo)}</div>` +
    `<div class=cols><table><thead><tr><th>Itemized Direct Cost</th><th class=n>Amount (₦)</th></tr></thead><tbody>${items}</tbody><tfoot><tr><td>Total Direct Disbursement</td><td class=n>${esc(data.total)}</td></tr></tfoot></table>` +
    `<div class=pay><div class=h>Disbursement Details</div>${pay}${data.by ? `<div class=by>Disbursed by ${esc(data.by)}</div>` : ""}</div></div>` +
    `<div class=sig><div>Disbursing Officer (sign)</div><div>Received by (name &amp; sign)</div><div>Date</div></div>` +
    `<footer>Printed ${printed} · FleetOpsX</footer></section>`;

  const html =
    `<!doctype html><html><head><meta charset=utf-8><title>Voucher ${esc(data.ref)}</title><style>${CSS}</style></head><body>` +
    copy("ACCOUNTS COPY") +
    "<div class=cut>✂ cut here</div>" +
    copy("DEPARTMENT COPY") +
    "</body></html>";

  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0";
  document.body.appendChild(frame);
  const doc = frame.contentWindow!.document;
  doc.open();
  doc.write(html);
  doc.close();
  window.setTimeout(() => {
    try {
      frame.contentWindow!.focus();
      frame.contentWindow!.print();
    } finally {
      window.setTimeout(() => frame.remove(), 1500);
    }
  }, 250);
}
