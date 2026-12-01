/**
 * Insert the "correct a received price" route into whatever copy of the API is
 * live, instead of overwriting it: the VPS `index.ts` carries changes the local
 * checkout does not (loading cap labels, store delete, Partner Loader), and a
 * blind copy back would silently drop them.
 */
const fs = require('fs');

const target = process.argv[2];
if (!target) {
  console.error('usage: node patch-correct-cost.cjs <index.ts>');
  process.exit(2);
}

const MARKER = '// --- PROCUREMENT & DOCUMENTS (PRD, 6 Nov 2026) -----------------------------';
const ROUTE_TAG = "app.post('/api/procurement/:id/correct-cost'";

const source = fs.readFileSync(target, 'utf8');
if (source.includes(ROUTE_TAG)) {
  console.log('ALREADY_PATCHED');
  process.exit(0);
}
const hits = source.split(MARKER).length - 1;
if (hits !== 1) {
  console.error('MARKER_COUNT=' + hits + ' — refusing to guess where to insert.');
  process.exit(1);
}

const block = `/**
 * A RECEIVED BUY CAN BE PRICED AGAIN — ON THE RECORD (owner report, 30 Nov 2026).
 *
 * PO-00051 was received on 28 Nov at \u20a68,000 a unit where the same part cost
 * \u20a680,000 three days earlier: one zero, and \u20a6144,000 of spend that no report
 * would ever show. The buying desk had no door for it — receive refuses a PO
 * that is already received, and the price field only lives on a PO still in the
 * chain — so the receipt was left lying on the books.
 *
 * This is that one correction: restate what was paid, keep who / when / why on
 * the row, and let the shelf follow only when the units on it are still the ones
 * this PO landed. A line that was deleted or re-booked elsewhere (exactly what
 * happened to PO-00051) is a books-only correction, and the answer says so.
 */
app.post('/api/procurement/:id/correct-cost', authenticate, authorize(...COST_VISIBLE_ROLES), async (req: any, res: any) => {
  try {
    const po = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
    if (!po) return res.status(404).json({ error: 'Procurement request not found.' });
    if (po.kind === 'Fuel') {
      return res.status(400).json({ error: 'A fuel delivery is priced on the fuel desk, where its tank row was written — correct it there.' });
    }
    if (String(po.status) !== 'Procured' || !po.receivedAt) {
      return res.status(409).json({ error: 'Only a received part PO has a paid price to correct — a PO still in the chain is repriced by quoting it again.' });
    }
    const next = Number(req.body?.unitPrice);
    if (!Number.isFinite(next) || next <= 0) return res.status(400).json({ error: 'Enter the price actually paid per unit.' });
    if (next > 1000000000) return res.status(400).json({ error: 'That unit cost looks like a typo — over \u20a61bn per unit.' });
    const was = Number(po.receivedUnitCost ?? po.unitPrice ?? 0);
    if (Math.abs(next - was) < 0.01) return res.status(400).json({ error: 'That is already the price recorded on the receipt.' });
    const why = String(req.body?.reason || '').trim();
    if (!why) return res.status(400).json({ error: 'Say why the price is being corrected — the note is the audit trail.' });
    const naira = (n: number) => '\u20a6' + Math.round(n).toLocaleString('en-NG');
    const actor = actingUser(req);
    const stamp = new Date().toLocaleString('en-GB', {
      timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    const trail = 'Price corrected ' + stamp + ' by ' + actor + ': ' + naira(was) + ' \u2192 ' + naira(next) + ' per unit — ' + why;

    const qty = Number(po.receivedQty ?? po.quantity) || 0;
    const item = po.itemId
      ? await prisma.inventoryItem.findUnique({ where: { id: po.itemId } }).catch(() => null)
      : null;
    let shelf = { revalued: false, note: "the shelf was left alone — this PO's line is no longer on it" };
    if (item) {
      const onShelf = Math.max(0, Number(item.stock) || 0);
      const wac = Number((item as any).currentWac ?? 0) || Number(item.unitCost ?? 0);
      // Units already given out were costed at the wrong figure; the shelf's
      // blend can no longer be restated from this receipt alone, so it is left
      // for the desk to see instead of being half-corrected here.
      const issued = await prisma.inventoryMovement.count({
        where: { itemId: item.id, kind: 'Issue', actedAt: { gte: po.receivedAt } },
      });
      if (onShelf < qty || issued > 0) {
        shelf = { revalued: false, note: 'the shelf was left alone — some of those units have already been issued' };
      } else {
        const blended = onShelf > 0
          ? Math.round(((onShelf * wac + qty * (next - was)) / onShelf) * 100) / 100
          : Math.round(next * 100) / 100;
        await prisma.inventoryItem.update({
          where: { id: item.id },
          data: { unitCost: blended, currentWac: blended },
        });
        // The old Purchase row stays as it was written; the revaluation is its
        // own ledger line, so the books show the change instead of hiding it.
        await writeMovement({
          itemId: item.id, itemName: item.name, sku: item.sku, kind: 'Correction',
          quantity: 0, unitCost: next, value: Math.round(qty * (next - was) * 100) / 100,
          vendor: po.vendor || '', reference: 'PO ' + po.linkedId,
          note: 'Receipt repriced ' + naira(was) + ' \u2192 ' + naira(next) + ' on ' + po.linkedId + ' — ' + why,
          actedBy: actor,
        });
        shelf = { revalued: true, note: 'the shelf now carries ' + naira(blended) + ' a unit' };
      }
    }

    const updated = await prisma.procurementRequest.update({
      where: { id: po.id },
      data: {
        unitPrice: next,
        receivedUnitCost: next,
        decisionNote: [po.decisionNote, trail].filter(Boolean).join(' · ').slice(0, 900),
      },
    });
    await prisma.auditLog.create({
      data: {
        user: actor, module: 'Procurement', action: 'Corrected a received price',
        record: ((po.linkedId || po.partName) + ' ' + naira(was) + ' \u2192 ' + naira(next)).slice(0, 120),
        device: 'Web', ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '—').toString(),
      },
    }).catch(() => {});
    await notify('Procurement', 'A received price was corrected',
      po.partName + ' on ' + po.linkedId + ': ' + naira(was) + ' \u2192 ' + naira(next) + ' a unit, corrected by ' + actor + ' — ' + why + '. ' + shelf.note + '.',
      'warning', 'Procurement,Transport Manager,Head of Inventory,Inventory',
      { module: 'Procurement', eventKey: 'procurement.price_corrected', refId: po.id, refLabel: po.linkedId || po.partName },
    ).catch(() => {});
    res.json({ request: updated, shelf });
  } catch (e: any) {
    console.error('PO cost correction failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not correct that price.' });
  }
});

`;

const eol = source.includes('\r\n') ? '\r\n' : '\n';
const inline = block.replace(/\n/g, eol);
const patched = source.replace(MARKER, inline + MARKER);
fs.writeFileSync(target, patched);
console.log('PATCHED lines=' + patched.split(/\r?\n/).length);
