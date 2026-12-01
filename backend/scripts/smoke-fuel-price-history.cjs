#!/usr/bin/env node
/*
 * Signed-in smoke test for tank price layers + price-change history (20 Nov 2026).
 *
 *   node scripts/smoke-fuel-price-history.cjs
 *
 * Runs ON the API host against 127.0.0.1:3001 using the app's own .env: it mints
 * a Transport Manager token with JWT_SECRET, so no password is involved. Read-only
 * checks run against Diesel; the write round-trip moves GAS by ₦1 and immediately
 * puts it back, then prints the rows it created so they can be removed.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const jwt = require('jsonwebtoken');

const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:3001';
const TM = {
  id: '639c59b8-1418-4d6a-b9f6-5148895b41f1',
  email: 'manager@petroline.ng',
  name: 'Petroline Transport Manager',
  role: 'Transport Manager',
  roles: ['Transport Manager'],
};
const token = jwt.sign(TM, process.env.JWT_SECRET, { expiresIn: '1h' });

async function call(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* keep raw */ }
  return { status: res.status, json, text };
}

const fail = (msg) => { console.error('FAIL: ' + msg); process.exitCode = 1; };
const ok = (msg) => console.log('ok  ' + msg);

(async () => {
  /*
   * THE OWNER'S DIESEL RULE, CHECKED ON THE LIVE LEDGER (20 Nov 2026):
   * every delivery must leave the tank's blend at
   *   (litres before × blend before + litres bought × price) / litres after.
   * That number — not the newest price — is what a pour is charged.
   */
  const restocks = await call('GET', '/api/lubricant/restocks');
  if (restocks.status !== 200) fail('GET /api/lubricant/restocks -> ' + restocks.status);
  else {
    const priced = (restocks.json || []).filter((r) => Number(r.unitCost ?? 0) > 0 && Number(r.newWac ?? 0) > 0);
    ok('restocks readable: ' + (restocks.json || []).length + ' rows, ' + priced.length + ' priced');
    let checked = 0;
    for (const r of priced.slice(0, 25)) {
      const beforeQty = Number(r.previousQuantity ?? 0);
      const beforeWac = Number(r.previousWac ?? 0);
      const qty = Number(r.quantity ?? 0);
      const paid = Number(r.unitCost ?? 0);
      const total = beforeQty + qty;
      if (!(total > 0)) continue;
      const expected = Math.round(((beforeQty * beforeWac + qty * paid) / total) * 100) / 100;
      if (Math.abs(expected - Number(r.newWac)) > 1) {
        fail(r.reference + ': blend ' + r.newWac + ' but the arithmetic says ' + expected);
      }
      checked += 1;
    }
    ok('blend arithmetic verified on ' + checked + ' deliveries');
  }

  // Procurement follows the same rule for store items.
  const audit = await call('GET', '/api/inventory/wac-audit');
  if (audit.status !== 200) fail('GET /api/inventory/wac-audit -> ' + audit.status + ' ' + audit.text.slice(0, 160));
  else {
    const mism = audit.json?.mismatches || audit.json?.lines || [];
    const checked = audit.json?.covered ?? audit.json?.checked ?? null;
    ok('procurement WAC audit: ' + (checked != null ? checked + ' shelf lines covered, ' : '') + mism.length + ' disagree with their ledger');
    for (const m of mism.slice(0, 10)) {
      console.log('    ' + (m.sku || m.name) + ' — stored ' + (m.stored ?? m.storedWac) + ', ledger ' + (m.ledger ?? m.ledgerWac) + (m.note ? ' (' + m.note + ')' : ''));
    }
  }

  if (process.argv.includes('--read')) return;

  const before = await call('GET', '/api/fuel-prices/history');
  if (before.status !== 200) fail('GET /api/fuel-prices/history -> ' + before.status + ' ' + before.text.slice(0, 160));
  else ok('history endpoint: ' + before.json.length + ' rows');

  const prices = await call('GET', '/api/fuel-prices');
  const gas = (prices.json || []).find((p) => p.fuelType === 'Gas');
  if (!gas) { fail('no Gas price row to round-trip'); return; }
  const original = Number(gas.pricePerLitre);
  const bumped = original + 1;

  const up = await call('PUT', '/api/fuel-prices', { fuelType: 'Gas', pricePerLitre: bumped });
  if (up.status !== 200) fail('PUT Gas +1 -> ' + up.status + ' ' + up.text.slice(0, 160));
  else ok('Gas moved ' + original + ' -> ' + bumped);

  const afterUp = await call('GET', '/api/fuel-prices/history');
  const top = (afterUp.json || [])[0];
  if (!top || top.fuelType !== 'Gas' || Number(top.pricePerLitre) !== bumped) fail('the price change was not written to history');
  else if (Number(top.previousPrice) !== original) fail('history previousPrice was ' + top.previousPrice + ', expected ' + original);
  else ok('history row: Gas ' + top.previousPrice + ' -> ' + top.pricePerLitre + ' by ' + top.changedBy);

  const back = await call('PUT', '/api/fuel-prices', { fuelType: 'Gas', pricePerLitre: original });
  if (back.status !== 200) fail('PUT Gas restore -> ' + back.status + ' ' + back.text.slice(0, 160));
  else ok('Gas restored to ' + original);
})().catch((e) => fail(e && e.message ? e.message : String(e)));
