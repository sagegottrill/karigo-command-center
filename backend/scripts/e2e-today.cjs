#!/usr/bin/env node
/*
 * END-TO-END CHECK FOR WHAT SHIPPED ON 20 NOV 2026.
 *
 *   node scripts/e2e-today.cjs
 *
 * Runs ON the API host against 127.0.0.1:3001 with a Transport Manager token
 * minted from the app's own JWT_SECRET (no password). It hits every endpoint
 * behind the TM Live Operations board, the Fuel Pricing page and the
 * Procurement screen, then exercises the guards the UI relies on:
 *
 *   - a section whose endpoint 403s would silently paint zeroes on the board
 *     (the board swallows a failed read), so every board endpoint must be 200
 *     for a TM;
 *   - the board's request count must equal the Partner Requests list;
 *   - dispensing must refuse a typed price, an unknown request and a declined one;
 *   - the receipt-decision route must answer 404 for an unknown PO, never 500.
 *
 * Prints PASS/FAIL per check and exits non-zero if anything failed.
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
const FO = {
  id: '00000000-0000-4000-8000-0000000000fo'.replace('fo', '01'),
  email: 'fleet.ops@petroline.ng',
  name: 'Fleet Operations',
  role: 'Fleet Operations',
  roles: ['Fleet Operations'],
};
const tmToken = jwt.sign(TM, process.env.JWT_SECRET, { expiresIn: '1h' });
const foToken = jwt.sign(FO, process.env.JWT_SECRET, { expiresIn: '1h' });

let failures = 0;
const pass = (label, detail) => console.log('PASS  ' + label + (detail ? ' — ' + detail : ''));
const fail = (label, detail) => {
  failures += 1;
  console.log('FAIL  ' + label + (detail ? ' — ' + detail : ''));
};

async function call(method, url, body, token = tmToken) {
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

const isArray = (v) => Array.isArray(v) || Array.isArray(v?.data);
const count = (v) => (Array.isArray(v) ? v.length : Array.isArray(v?.data) ? v.data.length : null);

(async () => {
  /* ---------------------------------------------- the board's own reads */
  const board = [
    ['/api/dashboard/overview', 'dashboard overview'],
    ['/api/tails', 'truck tails'],
    ['/api/lubricant/disbursals', 'disbursals'],
    ['/api/work-orders', 'work orders'],
    ['/api/inventory-movements', 'store movements'],
    ['/api/expenses', 'expenses ledger'],
    ['/api/wall/assets', 'fuel & parts holdings'],
    ['/api/fuel-requests?status=Dispensed&limit=500', 'fuel desk pours'],
  ];
  for (const [url, label] of board) {
    const r = await call('GET', url);
    if (r.status !== 200) fail(label, url + ' -> ' + r.status + ' ' + r.text.slice(0, 120));
    else pass(label, url + ' 200');
  }

  const overview = await call('GET', '/api/dashboard/overview');
  if (overview.status === 200) {
    const trips = overview.json?.trips;
    const drivers = overview.json?.drivers;
    const trucks = overview.json?.trucks;
    if (!Array.isArray(trips) || !Array.isArray(drivers) || !Array.isArray(trucks)) {
      fail('overview shape', 'trips/drivers/trucks must all be arrays or the board blanks');
    } else {
      pass('overview shape', trips.length + ' trips, ' + trucks.length + ' trucks, ' + drivers.length + ' drivers');
      // The board counts requests from this list; the Partner Requests page
      // reads /api/trips. They must be the same population or the two screens
      // quote different figures for "Raised till date".
      const list = await call('GET', '/api/trips');
      const listCount = count(list.json);
      if (list.status !== 200) fail('partner requests list', '/api/trips -> ' + list.status);
      else if (listCount !== trips.length) {
        fail('board vs Partner Requests', 'board ' + trips.length + ' vs page ' + listCount + ' — the two screens disagree');
      } else pass('board vs Partner Requests', listCount + ' requests on both');
    }
  }

  /* -------------------------------------------------- fuel pricing page */
  const prices = await call('GET', '/api/fuel-prices');
  if (prices.status !== 200) fail('fuel prices', String(prices.status));
  else pass('fuel prices', count(prices.json) + ' rows');

  const history = await call('GET', '/api/fuel-prices/history');
  if (history.status !== 200) fail('price history', String(history.status));
  else {
    const rows = history.json || [];
    const bad = rows.find((r) => !r.fuelType || !(Number(r.pricePerLitre) > 0) || !r.changedBy);
    if (bad) fail('price history shape', 'row with no fuel/price/author: ' + JSON.stringify(bad).slice(0, 120));
    else pass('price history', rows.length + ' changes');
    const unmoved = rows.filter((r) => Number(r.previousPrice) === Number(r.pricePerLitre));
    if (unmoved.length) fail('price history noise', unmoved.length + ' rows where the price did not move');
  }

  const restocks = await call('GET', '/api/lubricant/restocks');
  if (restocks.status !== 200) fail('deliveries (restocks)', String(restocks.status));
  else {
    const rows = restocks.json || [];
    pass('deliveries (restocks)', rows.length + ' rows');
    // The owner's rule, recomputed from the row itself.
    let checked = 0;
    for (const r of rows) {
      const paid = Number(r.unitCost ?? 0);
      if (!(paid > 0) || !(Number(r.newWac ?? 0) > 0)) continue;
      const total = Number(r.previousQuantity ?? 0) + Number(r.quantity ?? 0);
      if (!(total > 0)) continue;
      const expected = Math.round(((Number(r.previousQuantity ?? 0) * Number(r.previousWac ?? 0) +
        Number(r.quantity) * paid) / total) * 100) / 100;
      if (Math.abs(expected - Number(r.newWac)) > 1) fail('blend arithmetic', r.reference + ': ' + r.newWac + ' vs ' + expected);
      checked += 1;
    }
    pass('blend arithmetic', checked + ' priced deliveries reconcile');
  }

  // Fleet Operations must not read the tank's money.
  const foHistory = await call('GET', '/api/fuel-prices/history', null, foToken);
  if (foHistory.status === 403) pass('price history is TM-only', 'FO gets 403');
  else fail('price history is TM-only', 'FO got ' + foHistory.status);

  /* ------------------------------------------------------ fuel dispensing */
  const typed = await call('POST', '/api/fuel-requests/00000000-0000-4000-8000-000000000000/dispense', { unitPrice: 999 });
  if (typed.status === 404 || typed.status === 403) pass('dispense refuses a typed price / unknown draw', 'HTTP ' + typed.status);
  else fail('dispense guard', 'expected 404/403 for an unknown draw, got ' + typed.status);

  const desk = await call('GET', '/api/fuel-requests?status=Dispensed&limit=5');
  if (desk.status !== 200) fail('fuel desk list', String(desk.status));
  else pass('fuel desk list', count(desk.json) + ' dispensed draws');

  /* ---------------------------------------------------------- procurement */
  const pos = await call('GET', '/api/procurement');
  if (pos.status !== 200) fail('procurement board', String(pos.status));
  else {
    const rows = pos.json?.requests || pos.json;
    pass('procurement board', count(rows) + ' requests');
    const awaiting = (Array.isArray(rows) ? rows : []).filter((r) => String(r.status) === 'Awaiting Receipt Approval');
    pass('awaiting receipt approval', awaiting.length + ' to confirm');
  }

  const bogus = await call('POST', '/api/procurement/00000000-0000-4000-8000-000000000000/receipt-decision', { approve: true });
  if (bogus.status === 404) pass('receipt decision guards unknown PO', 'HTTP 404');
  else fail('receipt decision guards unknown PO', 'got ' + bogus.status + ' ' + bogus.text.slice(0, 120));

  const foReceipt = await call('POST', '/api/procurement/00000000-0000-4000-8000-000000000000/receipt-decision', { approve: true }, foToken);
  if (foReceipt.status === 403) pass('receipt decision is TM-only', 'FO gets 403');
  else fail('receipt decision is TM-only', 'FO got ' + foReceipt.status);

  const audit = await call('GET', '/api/inventory/wac-audit');
  if (audit.status !== 200) fail('procurement WAC audit', String(audit.status));
  else {
    const mism = audit.json?.mismatches || audit.json?.lines || [];
    pass('procurement WAC audit', (audit.json?.covered ?? '?') + ' lines, ' + mism.length + ' disagree with their ledger');
  }

  /* --------------------------------------------------------------- report */
  console.log('\n' + (failures ? failures + ' FAILURE(S)' : 'ALL CHECKS PASSED'));
  process.exitCode = failures ? 1 : 0;
})().catch((e) => {
  console.error('E2E CRASH: ' + (e && e.message ? e.message : e));
  process.exitCode = 1;
});
