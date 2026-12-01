#!/usr/bin/env node
/*
 * REBUILD THE STORE'S WEIGHTED-AVERAGE COST FROM ITS OWN LEDGER (20 Nov 2026).
 *
 *   node scripts/rebuild-store-wac.cjs            # dry run: print what would change
 *   node scripts/rebuild-store-wac.cjs --apply    # write the new averages
 *
 * The owner's rule for diesel is the rule for the store:
 *
 *   10,000 L left at ₦1,700 + 30,000 L bought at ₦1,800 = ₦71,000,000 / 40,000 L
 *     = ₦1,775 per litre — and the same arithmetic for a part bought at ₦5,000
 *       last week and ₦10,000 today.
 *
 * New purchases already do this through shelfCost() in index.ts. This script
 * exists for the lines that were BACKFILLED from `unitCost` before that rule:
 * their stored average is "the last price", not an average of what was paid.
 * It replays each line's own movements (Purchase adds quantity at the price
 * paid; Issue/Return move quantity at the running average) and writes the
 * result to `currentWac` and to `unitCost` — the two columns the app keeps
 * equal — so the storehouse, the truck's maintenance charge and the wall all
 * read the same number.
 *
 * It never guesses: a line with no purchase rows on the ledger is left alone,
 * because there is no arithmetic to rebuild from.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const round = (n) => Math.round(n * 100) / 100;

(async () => {
  const items = await prisma.inventoryItem.findMany({
    select: { id: true, sku: true, name: true, stock: true, unitCost: true, currentWac: true, lastPurchasePrice: true },
    orderBy: { sku: 'asc' },
  });
  const moves = await prisma.inventoryMovement.findMany({
    where: { kind: { in: ['Purchase', 'Issue', 'Return'] } },
    orderBy: { actedAt: 'asc' },
    select: { sku: true, kind: true, quantity: true, unitCost: true },
  });

  // The ledger, replayed exactly as the audit reads it.
  const book = new Map();
  for (const m of moves) {
    const row = book.get(m.sku) ?? { qty: 0, value: 0, purchases: 0 };
    const qty = Math.abs(Number(m.quantity ?? 0));
    if (m.kind === 'Purchase' && Number(m.unitCost ?? 0) > 0) {
      row.qty += qty;
      row.value += qty * Number(m.unitCost);
      row.purchases += 1;
    } else if (row.qty > 0.0001) {
      const wac = row.value / row.qty;
      const out = Math.min(qty, row.qty);
      row.qty += m.kind === 'Return' ? out : -out;
      row.value += m.kind === 'Return' ? out * wac : -out * wac;
    }
    book.set(m.sku, row);
  }

  const plan = [];
  for (const item of items) {
    const row = book.get(item.sku);
    if (!row || row.qty <= 0.0001 || row.purchases === 0) continue; // no evidence, no rewrite
    const stored = Number(item.currentWac ?? 0) || Number(item.unitCost ?? 0) || 0;
    const ledger = round(row.value / row.qty);
    if (!(ledger > 0)) continue;
    if (Math.abs(ledger - stored) / Math.max(1, ledger) <= 0.01) continue; // already agrees
    plan.push({ ...item, stored: round(stored), ledger, stock: Number(item.stock ?? 0) });
  }

  console.log((APPLY ? 'APPLYING' : 'DRY RUN — would change') + ' ' + plan.length + ' shelf line(s)');
  for (const p of plan) {
    const delta = round((p.ledger - p.stored) * Math.max(0, p.stock));
    console.log(
      '  ' + p.sku.padEnd(10) + ' ' + String(p.name).slice(0, 36).padEnd(38) +
      '₦' + p.stored.toLocaleString().padStart(12) + ' -> ₦' + p.ledger.toLocaleString().padStart(12) +
      '  stock ' + String(p.stock).padStart(6) + '  value ' + (delta >= 0 ? '+' : '-') + '₦' + Math.abs(delta).toLocaleString(),
    );
  }

  if (APPLY && plan.length) {
    for (const p of plan) {
      await prisma.inventoryItem.update({
        where: { id: p.id },
        data: { currentWac: p.ledger, unitCost: p.ledger },
      });
    }
    console.log('written: ' + plan.length + ' line(s) now carry their ledger average');
  }
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error('REBUILD FAILED: ' + (e && e.message ? e.message : e));
  await prisma.$disconnect();
  process.exitCode = 1;
});
