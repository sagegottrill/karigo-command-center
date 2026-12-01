import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

dotenv.config();

const app = express();
const prisma = new PrismaClient();
// LOGIN_DEPT_V1 — Figma department label → RoleKeys the account may hold.
function departmentRoleKeys(department) {
  const map = {
    'Transport Admin': ['Transport Manager', 'Platform Admin'],
    'Fleet Operations': ['Fleet Operations', 'Fuel Management', 'Fuel Manager'],
    'Fleet Field Operations': ['Fleet Field Ops', 'Fleet Operations', 'Fleet Field Operations'],
    'Tracking Operations': ['Tracking', 'Tracking Operations'],
    'Loading Operations': ['Loading', 'Loading Operations', 'Partner Loader'], // LOADER-LOGIN
    'Lubricant': ['Lubricant', 'Lubricant Manager', 'Lubricant Operations', 'Fuel Manager'],
    'Fuel Management': ['Fleet Operations', 'Fuel Manager', 'Lubricant'],
    // THE WORKSHOP IS "MAINTENANCE" ON THE SIGN-IN FORM (the label the app
    // sends) and "Engineering" in the database. This map only knew the second
    // spelling, so a maintainer who picked Maintenance on their credentials was
    // refused with "none of the accounts belong to Maintenance" — their own
    // username and password rejected by a label mismatch.
    'Maintenance': ['Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager'],
    'Engineering and Maintenance': ['Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance'],
    'Head of Engineering': ['Head of Engineering', 'Engineering Manager'],
    'Fleet Director': ['Fleet Director', 'MD', 'Managing Director'],
    'Procurement': ['Procurement', 'Procurement Officer', 'Procurement Manager', 'Procurement Clerk', 'Head of Procurement', 'Purchasing Officer', 'Buyer'],
    'Parts and Store': ['Parts & Store', 'Parts and Store', 'Inventory', 'Inventory Manager', 'Head of Inventory', 'Store Floor Attendant'],
    'Accounts': ['Accounts', 'Accountant'],
    'HR and Personnel': ['HR', 'HR & Personnel', 'HR and Personnel'],
    'Security': ['Security', 'Gate Security', 'Gate'],
    'Drivers': ['Driver'],
  };
  return map[department] || [department];
}

/*
 * The signing secret MUST come from the environment: the old hardcoded
 * fallback is public (it sat in the repository), so any reader of the source
 * could mint admin tokens. A missing secret stops the boot — unless the
 * operator explicitly opts back in with ALLOW_INSECURE_JWT_FALLBACK=1.
 */
const JWT_SECRET = process.env.JWT_SECRET
  || (process.env.ALLOW_INSECURE_JWT_FALLBACK === '1' ? 'karigo-super-secret-key-2026' : '');
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET is not set. Add it to /var/www/fleetopsx-api/.env and restart.');
  process.exit(1);
}

app.use(helmet());
/*
 * CORS: reflect-allowlist. Browsers get the deployed frontends (and localhost
 * dev) allowed; requests without an Origin header (curl, server-to-server,
 * mobile apps) pass untouched. Every other origin gets no CORS headers, so
 * browsers refuse to read the response even when a user is tricked onto a
 * hostile page while holding a token.
 */
const CORS_ALLOWLIST = new Set(
  (process.env.CORS_ORIGINS ||
    'https://karigo-command-center.vercel.app,https://fleetopsx.vercel.app,http://localhost:5264,http://localhost:5173,http://127.0.0.1:5264,http://127.0.0.1:5173'
  ).split(',').map((s) => s.trim()).filter(Boolean),
);
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || CORS_ALLOWLIST.has(origin)) return callback(null, true);
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400,
  }),
);
app.use(morgan('dev'));

/*
 * CONDITIONAL READS (performance pass).
 *
 * The board polls four lists every ten seconds. Express puts an ETag on each
 * answer but no Cache-Control, so the browser had no reason to revalidate and
 * every tick downloaded the rows again — /dashboard/overview alone is 1.8 MB,
 * twice a minute, per desk. `private, no-cache` keeps the copy per user and
 * forces a conditional request: unchanged data costs a 304 with no body.
 */
app.use('/api', (req: any, res: any, next: any) => {
  if (req.method === 'GET') res.set('Cache-Control', 'private, no-cache');
  next();
});
const jsonBody = express.json({ limit: '4mb' });
/*
 * Every route keeps the 4 MB body guard, except the one that carries a
 * scanned licence: that route parses its own body with a higher ceiling,
 * because a 10 MB document is normal for a photographed licence.
 */
/**
 * Routes that carry a scanned file parse their own body with a higher ceiling;
 * everything else keeps the 4 MB guard.
 */
const OWN_BODY_ROUTES = /^\/api\/drivers\/[^/]+\/licence$|^\/api\/procurement\/documents$|^\/api\/procurement\/[^/]+\/receive$/;
app.use((req, res, next) =>
  req.method === 'POST' && OWN_BODY_ROUTES.test(req.path)
    ? next()
    : jsonBody(req, res, next),
);

/*
 * EXTERNAL-ALLOWLIST (10 Nov 2026): a partner account may only reach the API
 * surface its OWN portal uses.
 *
 * Dozens of internal routes were `authenticate`-only, so a partner token could
 * read the parts inventory, the expense ledger, the staff directory, the vendor
 * list and — worst — /api/dashboard/overview, which returns EVERY company's
 * dispatches. Those reads are not a partner's business, and the leak was silent
 * because the partner UI never links to them.
 *
 * External accounts are now refused unless the path is named below. Internal
 * staff are untouched, and unauthenticated requests pass through to the route's
 * own 401 so the error stays honest.
 */
const PARTNER_API_ALLOW: RegExp[] = [
  /^\/api\/auth(\/|$)/,
  /^\/api\/health$/,
  /^\/api\/tenants(\/|$)/,
  /^\/api\/trips(\/|$)/,
  /^\/api\/partner-sites$/,
  /^\/api\/notifications(\/|$)/,
  /^\/api\/conversations(\/|$)/,
  /^\/api\/chat(\/|$)/,
  /^\/api\/loading-site(\/|$)/,
  // One dispatch's own checkpoints (and a loader's loading leg) — NOT
  // /api/tracking/recent, which is the whole fleet's live feed.
  /^\/api\/tracking(\/(?!recent$)[^/]+)?$/,
  /^\/api\/drivers$/,
  /^\/api\/forgot-password(\/|$)/,
  /^\/api\/password-requests?(\/|$)/,
  // A partner issued a temporary password MUST be able to set their own: the
  // first-login screen posts here, and the allowlist refused it — the partner
  // sat on "Forbidden: this endpoint is not part of the partner portal" with a
  // valid session and no way forward. Self-service only (authenticate binds it
  // to req.user); the staff directory and password resets stay shut.
  /^\/api\/users\/me\/password$/, // SELF-SERVICE PASSWORD
  // A PARTNER'S OWN DIESEL (14 Nov 2026). The routes scope every call to the
  // caller's company; the desk screen (/fuel-requests/desk) keeps its own
  // 403 for a partner token, so allowing the prefix exposes no one else's
  // draws.
  /^\/api\/fuel-requests(\/|$)/,
  // A PARTNER'S OWN DRAW ON THE STORE (24 Nov 2026). The two partner routes
  // scope every call to the caller's company, so one partner never reads
  // another's asks. The shelf CATALOGUE is the list only — codes, names and
  // counts, cost-stripped by the route itself; every other /api/inventory verb
  // stays shut to an external account.
  /^\/api\/partner\/store-requests(\/|$)/,
  /^\/api\/inventory$/,
];
const isExternalAccount = (payload: any): boolean => {
  const roles = String(payload?.roles || '')
    .split(',')
    .map((r: string) => r.trim())
    .filter(Boolean);
  return payload?.role === 'Customer Portals (External)' || roles.includes('Customer Portals (External)');
};
app.use('/api', (req: any, res: any, next: any) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return next();
  let payload: any;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return next();
  }
  if (!isExternalAccount(payload)) return next();
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  if (PARTNER_API_ALLOW.some((re) => re.test(path))) return next();
  return res.status(403).json({ error: 'Forbidden: this endpoint is not part of the partner portal.' });
});

const authenticate = (req: any, res: any, next: any) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
};

const authorize = (...roles: string[]) => {
  return (req: any, res: any, next: any) => {
    if (!req.user) return res.status(403).json({ error: 'Forbidden: Insufficient privileges' });
    // multi-role: JWT carries roles[]; any held role grants the endpoint.
    const held: string[] = Array.isArray((req.user as any).roles) ? (req.user as any).roles : [req.user.role];
    if (!roles.some((r) => held.includes(r))) {
      return res.status(403).json({ error: 'Forbidden: Insufficient privileges' });
    }
    next();
  };
};

async function partnerCompanyForUser(userId: string, email: string, role: string) {
  if (role !== 'Customer Portals (External)') return undefined;
  const dbUser = await prisma.user.findUnique({ where: { id: userId }, select: { partnerCompanyName: true, companyLogo: true, email: true } });
  if (dbUser?.partnerCompanyName) return dbUser.partnerCompanyName;
  // Fallback: derive from the email domain (legacy accounts created before persistence).
  const domain = email.split('@')[1] || '';
  if (domain.includes('sabasteel')) return 'Saba Steel';
  const label = domain.split('.')[0] || 'Partner';
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function samePartnerCompany(a?: string | null, b?: string | null) {
  const x = (a || '').trim().toLowerCase();
  const y = (b || '').trim().toLowerCase();
  return !!x && !!y && x === y;
}

function partnerCompanyFromEmailFallback(email: string, role: string) {
  if (role !== 'Customer Portals (External)') return undefined;
  const domain = email.split('@')[1] || '';
  if (domain.includes('sabasteel')) return 'Saba Steel';
  const label = domain.split('.')[0] || 'Partner';
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/*
 * PARTNER-ON-BEHALF — the companies the yard serves.
 *
 * A partner (Silver Steel, Saba Steel, Genbrite…) is a company the yard hauls
 * for, and the Transport Manager raises requests for them as often as they
 * raise their own. This is the one list that answers "which partners do we
 * have": portal accounts first (that is the spelling the partner sees when he
 * opens his own dashboard), then the names already used on dispatches.
 */
async function partnerCompanies() {
  const [users, trips] = await Promise.all([
    prisma.user.findMany({
      where: { role: 'Customer Portals (External)' },
      select: { partnerCompanyName: true, email: true },
    }),
    prisma.trip.findMany({
      where: { NOT: { customer: null } },
      select: { customer: true },
      distinct: ['customer'],
    }),
  ]);
  const out = new Map<string, { company: string; accounts: number; source: string }>();
  for (const u of users) {
    const name = String(u.partnerCompanyName || partnerCompanyFromEmailFallback(u.email, 'Customer Portals (External)') || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const row = out.get(key) || { company: name, accounts: 0, source: 'Portal Account' };
    row.accounts += 1;
    out.set(key, row);
  }
  for (const t of trips) {
    const name = String(t.customer || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!out.has(key)) out.set(key, { company: name, accounts: 0, source: 'Dispatch History' });
  }
  return Array.from(out.values()).sort((a, b) => a.company.localeCompare(b.company));
}

/** The exact spelling the system already uses for the partner a caller typed. */
async function canonicalPartnerCompany(name: string) {
  const typed = String(name || '').trim();
  if (!typed) return null;
  const list = await partnerCompanies();
  const key = typed.toLowerCase();
  return list.find((p) => p.company.toLowerCase() === key)?.company || typed;
}

function userPayload(user: { id: string; email: string; name: string; phone?: string | null; role: string; status?: string; tenantId?: string | null; passwordResetRequired?: boolean; partnerCompanyName?: string | null; companyLogo?: string | null }) {
  const initials = user.name.split(' ').map((p) => p[0]).join('').slice(0, 2).toUpperCase();
  const extraRoles = String((user as any).roles || '').split(',').map((r: string) => r.trim()).filter(Boolean);
  const baseRoles = user.role === 'Platform Admin' ? [user.role, 'Transport Manager'] : [user.role];
  const roles = Array.from(new Set([...baseRoles, ...extraRoles]));
  const username = user.email.split('@')[0];
  return {
    id: user.id,
    email: user.email,
    username,
    name: user.name,
    role: user.role,
    roles,
    roleNames: roles,
    department: user.role,
    status: (user.status as any) || 'Active',
    lastActive: 'Just now',
    initials,
    companyId: user.tenantId || 'tnt_001',
    partnerCompanyName: user.partnerCompanyName || partnerCompanyFromEmailFallback(user.email, user.role),
    companyLogo: (user as any).companyLogo || null,
    /** The yard(s) this account may load at — empty means nothing is assigned. */
    loadingSites: splitSites((user as any).loadingSites),
    phone: user.phone || undefined,
    passwordResetRequired: Boolean(user.passwordResetRequired),
  };
}

type NoticeMeta = {
  module?: string;
  eventKey?: string;
  refId?: string;
  refLabel?: string;
  /** Roles that must act. Empty = nobody has to do anything. */
  actionRoles?: string[];
};

/**
 * The one writer every module calls. It files the row under the module that
 * sent it, attaches the record it is about and names the roles that must act —
 * so the Transport Manager's feed can be read by department, and his "needs me"
 * is his own queue rather than the whole company's.
 */
async function notify(
  category: string,
  title: string,
  body: string,
  severity = 'info',
  audience?: string,
  meta?: NoticeMeta,
) {
  const filed = classifyNotification({ category, title, body, audience });
  const actionRoles = meta?.actionRoles ?? [];
  /**
   * NOT EVERY ALERT IS FOR EVERYONE.
   *
   * A row written without an audience was a broadcast: every department's rail
   * counted it, so Tracking, HR, Accounts and Lubricant collected badges for
   * work they do not own. A request is the Transport Manager's to act on, so the
   * default now names him (and the Platform Admin) instead of shouting to the
   * whole company. Call sites that DO name a desk still decide their own list.
   */
  const scopedAudience = String(audience ?? '').trim() || 'Transport Manager,Platform Admin';
  // A REPEATED EVENT IS NOT NEWS. The same eventKey on the same record inside a
  // couple of minutes (a poller re-running, a double click, two desks saving)
  // used to write a second row — and a second badge. The first row stands.
  //
  // STATE THAT IS RE-BROADCAST IS ONE EVENT PER DAY (18 Nov 2026). The asset
  // registry posts a row every time a truck's or a tail's status is saved, so a
  // single truck collected 45 rows for the same id — 3,000 rows of "Asset Status
  // Changed" in the Transport Manager's bell, and a toast for each on every poll.
  // For those keys the window is the yard's CALENDAR DAY: one row per record per
  // day. Real events (a request, a decision, a dispensed draw) keep the short
  // window and have their own record behind them anyway.
  const repeatWindow = meta?.eventKey && REPEATED_EVENT_KEYS.has(String(meta.eventKey))
    ? startOfLagosDay()
    : new Date(Date.now() - 2 * 60 * 1000);
  if (meta?.eventKey && meta?.refId) {
    const duplicate = await prisma.notification.findFirst({
      where: {
        eventKey: meta.eventKey,
        refId: meta.refId,
        createdAt: { gte: repeatWindow },
      },
      select: { id: true },
    });
    if (duplicate) return duplicate;
  }
  return prisma.notification.create({
    data: {
      category,
      title,
      body,
      severity,
      time: 'Just now',
      read: false,
      audience: scopedAudience,
      module: meta?.module || filed.module,
      eventKey: meta?.eventKey ?? null,
      refId: meta?.refId ?? null,
      refLabel: meta?.refLabel ?? null,
      actionRoles,
      actionRequired: actionRoles.length > 0,
    },
  });
}

/** Notification keys that describe a STATE, not a happening — one row a day. */
const REPEATED_EVENT_KEYS = new Set([
  'fleet.head_status',
  'fleet.tail_status',
  'tracking.checkpoint',
  'driver.status',
]);

/** Midnight at the yard as an instant. Lagos keeps UTC+1 all year, so the day
 *  begins at 23:00 UTC the evening before. */
function startOfLagosDay(now: Date = new Date()): Date {
  const start = new Date(lagosDay(now) + 'T00:00:00.000+01:00');
  return Number.isNaN(start.getTime()) ? new Date(now.getTime() - 24 * 60 * 60 * 1000) : start;
}

// Audience-scoped notifications: null = broadcast (legacy rows), otherwise comma-separated roles.
// Partners are scoped to THEIR company tag (`Partner:<Company>`) so one company
// never sees another's cargo alerts. Legacy rows tagged plain 'Partner' stay
// visible to every partner (nothing already delivered disappears).
// ---- WHICH MODULE AND WHETHER IT NEEDS A DECISION ------------------------
// Every alert is filed under the department that produced it, so the Transport
// Manager can ask "what has Engineering sent me" instead of reading one pile.
// Audience strings stay as they are (they decide WHO), but they are no longer
// the only thing a row is known by.
const NOTIFICATION_MODULES: Array<{ module: string; match: RegExp; action?: RegExp }> = [
  { module: 'Gate Security', match: /gate|security|checkpoint|departure|return/i },
  { module: 'Tracking', match: /track|location|checkpoint|delay/i },
  { module: 'Engineering', match: /engineer|work order|repair|maintenance|parts|inventory|defect/i, action: /awaiting|approval|requisition|requested/i },
  { module: 'Fuel & Lubricant', match: /diesel|lubricant|fuel|tank|pump|restock|disburs/i, action: /authoriz|approval|withdraw|awaiting/i },
  { module: 'HR & Personnel', match: /hr|licence|license|driver|staff|duty/i },
  { module: 'Accounts', match: /expense|accounts|invoice|claim/i, action: /pending|clarification|approval/i },
  { module: 'Partners', match: /partner|customer portal|request submitted/i },
  { module: 'Fleet Operations', match: /dispatch|assignment|truck|tail|asset|fleet|approv|declin/i, action: /awaiting|pending|assignment needed|approval|sent back|action required/i },
];

/**
 * File a notification under a module and decide whether it is work or news.
 * Order matters: the first module whose pattern matches the category, title and
 * body wins, so the department that acted is named rather than the department
 * that was told.
 */
function classifyNotification(input: { category?: string; title?: string; body?: string; audience?: string | null }) {
  const haystack = [input.category, input.title, input.body].filter(Boolean).join(' ');
  for (const entry of NOTIFICATION_MODULES) {
    if (entry.match.test(haystack)) {
      return {
        module: entry.module,
        actionRequired: entry.action ? entry.action.test(haystack) : false,
      };
    }
  }
  return { module: 'System', actionRequired: false };
}

/**
 * Rows this user has NOT read: neither the legacy shared flag nor their own
 * id in `readBy`. Reading is per person, so a colleague's click cannot clear
 * this user's badge.
 */
function unreadForUser(req: any) {
  const me = String(req.user?.id || '');
  return { read: false, NOT: { readBy: { has: me } } };
}

/**
 * THE BELL SPEAKS ABOUT NOW.
 *
 * It used to count every unread row in scope, so a desk that had never opened
 * its centre carried thousands — Tracking on 1,980 checkpoints — and the number
 * stopped meaning anything. The bell now counts a row only while it is news
 * (the last `BELL_WINDOW_DAYS`) or while it still waits on this seat (one of
 * their roles in actionRoles). Nothing is deleted: the older rows stay in the
 * centre, they just stop dressing up as new work. The raw total is returned
 * beside it as `backlog`, so nothing is hidden, only de-emphasised.
 */
// ONE DAY, not a week: measured on the live data, a 7-day window still left
// Tracking with 649 unread checkpoints (its whole backlog is recent), which is
// the same noise in a smaller box. A bell means "today, or waiting on me".
const BELL_WINDOW_DAYS = 1;
const bellCutoffMs = () => Date.now() - BELL_WINDOW_DAYS * 24 * 60 * 60 * 1000;
/**
 * THE OVERSIGHT LANES COUNT DECISIONS, NOT HAPPENINGS (17 Nov 2026).
 *
 * The Transport Manager is the audience of nearly every row in the system —
 * every dispatch, every checkpoint, every delivery note names him — so the
 * "news" half of the rule below handed him 2,235 unread and a bell that read
 * 99+ for ever. A number that is always 99+ carries no information; his real
 * approval sat somewhere inside the noise.
 *
 * For a decision seat the bell counts ONLY the rows that name his seat in
 * actionRoles: the partner requests, HOE releases, PO decisions, voucher and
 * disbursal calls that are his to make. The rest is not deleted and not hidden
 * — it stays in the notification centre, on the board that produced it — it
 * simply stops dressing the bell up as work.
 */
const DECISION_BELL_ROLES = ['Transport Manager'];
const isDecisionBell = (held: string[]) =>
  held.some((role) => DECISION_BELL_ROLES.includes(role));
/** Is the signed-in reader sitting at a decision seat? Asked in one place. */
const decisionSeat = (req: any) => isDecisionBell(heldRoles(req));

/**
 * WHICH DECISION NOTIFICATIONS STILL STAND.
 *
 * Counted from the RECORDS, not from the notification history: on the live data
 * his unread decision rows numbered 1,451, of which 1,005 pointed at dispatches
 * already Completed — approvals he had long since made. Reading that as work is
 * what kept the bell at 99+ and buried the one approval that actually needed
 * him.
 *
 * A decision row is the paper trail of an ask, not the ask itself. Once the
 * record behind it has moved on (the dispatch approved, the requisition handed
 * over, the return closed) the row is history — it stays in the centre, but it
 * is not a decision waiting on anybody. This resolves each row against its own
 * record so the bell and its list agree on what is still open.
 *
 * A row with NO record id cannot be resolved, and an unresolvable row is not
 * work: it used to count while it was under six hours old, which is how a
 * legacy "Fleet Operations" row with nothing behind it wore the bell (owner
 * report, 25 Nov 2026). It stays in the centre; it does not badge a rail.
 */
async function openDecisionIds(rows: any[]): Promise<Set<string>> {
  const open = new Set<string>();
  if (!rows.length) return open;

  const TRIP_KEYS = new Set([
    'request.submitted',
    'request.internal',
    'dispatch.awaiting approval',
    'gate.remote_return',
  ]);
  // Parts requests, from either door the store raises them through, and the
  // hand-off that moves one line into his queue.
  const REQ_KEYS = new Set([
    'engineering.hoe_approved',
    'engineering.parts_tm_approval',
    'engineering.parts_submitted',
    'inventory.restock_requested',
  ]);
  // A validated tank draw waits for his authorisation, not for its raiser.
  // A validated tank draw waits for his authorisation, and so does a draw that
  // never needed Engineering (operations' own diesel). Both are resolved against
  // the draw's status, so the number follows the record, not the alert.
  const FUEL_KEYS = new Set(['fuel.hoe_approved', 'fuel.tm_authorisation']);
  // A priced purchase order sits on his desk until he approves or queries it.
  const PO_KEYS = new Set(['procurement.po_submitted']);
  // A booked receipt sits there until he confirms it (owner report, 25 Nov 2026:
  // "side bar is showing 3 inbox is showing 0"). This key was NOT modelled, so
  // it fell through to the "fresh ask" rule below and every "Receipt to confirm"
  // from the last six hours badged the Procurement rail — long after the receipt
  // had been confirmed and its PO sat at Procured, with nothing in the inbox.
  // It is resolved against the PO's own status now, like an approval.
  const RECEIPT_KEYS = new Set(['procurement.receipt_pending']);
  const idsFor = (keys: Set<string>) =>
    rows.filter((r) => keys.has(String(r.eventKey)) && r.refId).map((r) => String(r.refId));
  const tripIds = idsFor(TRIP_KEYS);
  const reqIds = idsFor(REQ_KEYS);
  const fuelIds = idsFor(FUEL_KEYS);
  const poIds = idsFor(PO_KEYS);
  const receiptIds = idsFor(RECEIPT_KEYS);
  /**
   * A TANK ALERT IS RESOLVED AGAINST THE TANK (owner report, 25 Nov 2026:
   * "Diesel & Gas shows 5 from low-tank alerts rather than five fuel requests
   * waiting on me"). A low-tank notice is not a request to approve: it stands
   * only while THAT tank is still under its own minimum, and only once per
   * tank. Five notices from one afternoon of pouring are one refill owed, and
   * once the tank is back above its floor there is nothing on the page to do.
   */
  const LOW_TANK_KEYS = new Set(['fuel.low_stock']);
  const lowTankRows = rows.filter((r) => LOW_TANK_KEYS.has(String(r.eventKey))).length;

  const [trips, requisitions, draws, orders, tanks] = await Promise.all([
    tripIds.length
      ? prisma.trip.findMany({ where: { id: { in: tripIds } }, select: { id: true, status: true } })
      : Promise.resolve([] as any[]),
    reqIds.length
      ? prisma.inventoryRequisition.findMany({
          where: { OR: [{ id: { in: reqIds } }, { requestGroup: { in: reqIds } }] },
          select: { id: true, requestGroup: true, status: true },
        })
      : Promise.resolve([] as any[]),
    fuelIds.length
      ? prisma.fuelRequest.findMany({ where: { id: { in: fuelIds } }, select: { id: true, status: true } })
      : Promise.resolve([] as any[]),
    poIds.length || receiptIds.length
      ? prisma.procurementRequest.findMany({
          where: { id: { in: [...poIds, ...receiptIds] } },
          select: { id: true, status: true },
        })
      : Promise.resolve([] as any[]),
    lowTankRows
      ? prisma.lubricantStock.findMany({
          select: { id: true, fuelType: true, quantity: true, minLevel: true },
        })
      : Promise.resolve([] as any[]),
  ]);
  const tripStatus = new Map<string, string>(trips.map((t: any) => [String(t.id), String(t.status || '')]));
  const drawOpen = new Set<string>(
    (draws as any[])
      .filter((d) => ['Requested', 'HOE Approved'].includes(String(d.status)))
      .map((d) => String(d.id)),
  );
  const poOpen = new Set<string>(
    (orders as any[])
      .filter((o) => String(o.status) === 'Awaiting TM Approval')
      .map((o) => String(o.id)),
  );
  const receiptOpen = new Set<string>(
    (orders as any[])
      .filter((o) => String(o.status) === 'Awaiting Receipt Approval')
      .map((o) => String(o.id)),
  );
  /** Is each tank still under its own floor? By id, and by the fuel it names. */
  const tankLowById = new Map<string, boolean>();
  const tankLowByType = new Map<string, boolean>();
  for (const tank of tanks as any[]) {
    const low = Number(tank.quantity ?? 0) < Number(tank.minLevel ?? 0);
    tankLowById.set(String(tank.id), low);
    tankLowByType.set(String(tank.fuelType), low);
  }
  const reqOpen = new Set<string>();
  for (const req of requisitions as any[]) {
    if (String(req.status) !== 'Awaiting Admin Approval') continue;
    reqOpen.add(String(req.id));
    if (req.requestGroup) reqOpen.add(String(req.requestGroup));
  }

  /** Still waiting at the desk each key names. */
  const STILL_WAITING: Record<string, string[]> = {
    // The partner's request has not been decided yet.
    'request.submitted': ['Requested', 'Submitted'],
    // The internal request raised on the partner's behalf, same first approval.
    'request.internal': ['Requested', 'Submitted'],
    // Fleet Ops has sent the dispatch back for the manager's final word.
    'dispatch.awaiting approval': ['Awaiting Approval', 'Pending Approval'],
    // A return logged outside the gate that he still has to close.
    'gate.remote_return': ['Returning'],
  };

  // ONE REQUEST IS ONE DECISION (owner word, 24 Nov 2026). The same record was
  // told to him more than once (a second line, a re-submit, a repeated alert)
  // and every row counted: 59 alerts stood for the one requisition still
  // awaiting his word. The queue is deduped by the record it names, newest row
  // first, so the number and the list answer "how many requests need me".
  const seenRecord = new Set<string>();
  /** One open alert per tank, however many times it went low today. */
  const seenTank = new Set<string>();
  const newestFirst = [...rows].sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime(),
  );
  for (const row of newestFirst) {
    const key = String(row.eventKey || '');
    const ref = String(row.refId || '');
    if (ref) {
      const tag = key + '|' + ref;
      if (seenRecord.has(tag)) continue;
      seenRecord.add(tag);
    }
    if (LOW_TANK_KEYS.has(key)) {
      // Old rows carry only the fuel name; new ones carry the tank's id too.
      const fuel = String(row.refLabel || '').trim();
      const low = ref ? tankLowById.get(ref) : tankLowByType.get(fuel);
      const tank = fuel || ref;
      if (low && tank && !seenTank.has(tank)) {
        seenTank.add(tank);
        open.add(row.id);
      }
      continue;
    }
    if (!ref) {
      // NO RECORD, NO NUMBER. Unresolvable rows are news, never work: the
      // number beside a department has to be something its page can show.
      continue;
    }
    const waiting = STILL_WAITING[key];
    if (waiting) {
      const status = tripStatus.get(ref);
      // No trip behind the id: it is not a dispatch decision any more.
      if (status && waiting.includes(status)) open.add(row.id);
      continue;
    }
    if (REQ_KEYS.has(key)) {
      if (reqOpen.has(ref)) open.add(row.id);
      continue;
    }
    if (FUEL_KEYS.has(key)) {
      if (drawOpen.has(ref)) open.add(row.id);
      continue;
    }
    if (PO_KEYS.has(key)) {
      if (poOpen.has(ref)) open.add(row.id);
      continue;
    }
    if (RECEIPT_KEYS.has(key)) {
      if (receiptOpen.has(ref)) open.add(row.id);
      continue;
    }
    // A KEY WE DO NOT MODEL IS NOT A DECISION ON THIS DESK (owner report,
    // 25 Nov 2026: "Even same thing with Diesel and Gas the notification is not
    // working"). The old rule counted any unmodelled key while it was under six
    // hours old, so every fresh ALERT dressed a rail up as a queue: five tank
    // low-stock notices badged Diesel & Gas, a rig-conflict notice badged
    // Tracking, a gate stop badged Gate Security — and the page behind each
    // number listed no request waiting on him. An alert we cannot resolve is
    // news: it stays in the notification centre, it does not badge the rail.
    // A genuinely new kind of ASK must therefore be modelled above (its key and
    // the statuses that mean it is still waiting), which is the only way its
    // number can be checked against the record and agree with its page.
  }
  return open;
}

/** The decisions this seat is actually still waiting on (see openDecisionIds). */
const openForSeat = (req: any, rows: any[]) =>
  openDecisionIds(rows.filter((row) => waitsOn(row, seatedRoles(req))));

/**
 * Does this row's badge belong to THIS seat?
 *
 * `myRoles` must already be the seat's family (roleFamilyOf), not just its own
 * strings: a row addressed to "Head of Engineering" was matched against the
 * Engineering login's bare role `Engineering`, so the department could see the
 * alert in its centre but never wore the badge — read, correctly, as "the bell
 * is broken for engineers and procurement" (owner word, 17 Nov 2026).
 *
 * A decision seat never uses this rule — its bell is openForSeat.
 */
const countsForBell = (row: any, myRoles: string[]) =>
  waitsOn(row, myRoles) || (row.createdAt ? new Date(row.createdAt).getTime() >= bellCutoffMs() : false);

/**
 * A DEPARTMENT IS ONE DESK, NOT ONE LOGIN (owner word, 17 Nov 2026).
 *
 * Alerts name the seat they want — "Head of Engineering", "Procurement" — but a
 * department signs in with several spellings, and the Engineering desk account
 * carries the bare role `Engineering`. Matching the reader's exact role string
 * meant an alert addressed to his own head of department never reached the
 * department at all: the bell stayed empty while the work sat waiting.
 *
 * A reader now also matches every alias in his own family — same department,
 * same work — so an engineering alert lands on the engineering seat whichever
 * of its spellings that account happens to carry.
 */
const ROLE_FAMILIES: string[][] = [
  // ONE LINE PER DESK, and only roles that genuinely share that desk's work.
  // A generic trade word does NOT belong here: 'Maintenance' was in the
  // Engineering line and would have pulled any future maintenance seat into
  // Engineering's alerts. Generic words are now harmless anyway (matching is
  // token-exact below), but the map stays honest.
  // Engineering & Maintenance is one desk (the shop floor and its two heads).
  ['Head of Engineering', 'Engineering Manager', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance'],
  ['Procurement', 'Head of Procurement', 'Procurement Officer', 'Procurement Manager', 'Procurement Clerk', 'Purchasing Officer', 'Buyer'],
  ['Parts & Store', 'Parts and Store', 'Inventory', 'Head of Inventory', 'Store Floor Attendant'],
  // The Diesel & Gas desk: lubricant AND fuel are dispensed by the same team.
  ['Lubricant', 'Lubricant Manager', 'Lubricant Operations', 'Fuel Manager', 'Fuel Management'],
  // ONE fleet desk, measured on the live data: the department map mints a
  // "Fleet Field Operations" account with BOTH 'Fleet Field Ops' and 'Fleet
  // Operations', and the rows addressed to "Fleet Operations" are the trip
  // lifecycle notices the yard works. Splitting them would have blinded a
  // field-only account (11 of 9,514 fleet rows), so they stay one desk. They
  // are safe to merge now that matching is token-exact: no spelling of another
  // department can ride in on a shared word.
  ['Fleet Operations', 'Fleet Ops', 'Fleet Field Ops', 'Fleet Field Operations'],
  // Every spelling a personnel seat is minted with, including the two the
  // department map produces ('HR & Personnel', 'HR and Personnel'). Without
  // them that account missed every plain "HR" row.
  ['HR', 'Head of HR', 'HR Manager', 'Human Resources', 'HR & Personnel', 'HR and Personnel'],
  ['Accounts', 'Accountant', 'Accounts Manager'],
  ['Security', 'Gate Security', 'Gate Guard', 'Gate'],
  // Deliberately absent: Fleet Director / MD. That is the boardroom's read-only
  // wall seat, not a desk; putting it in a family would pour operational alerts
  // into it. It still receives announcements and anything addressed to its id.
];

/**
 * Every spelling of this reader's own department.
 *
 * WHOLE TOKENS, NEVER SUBSTRINGS (17 Nov 2026): an audience is a comma-joined
 * list of desk names, so the scope below pins each alias to a token boundary.
 * Matching `audience contains <alias>` meant any alias that happened to appear
 * inside another desk's name would hand that desk's alerts to the wrong seat.
 *
 * Built ONCE at module load: the same lookup ran on every row of every poll,
 * and `find` silently took the first family when two shared a spelling.
 */
const ROLE_FAMILY_OF: Map<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const family of ROLE_FAMILIES) {
    for (const alias of family) {
      const seen = map.get(alias);
      if (seen && seen !== family) {
        // A spelling in two desks would pour one desk's work into the other.
        throw new Error(`role '${alias}' belongs to two departments`);
      }
      map.set(alias, family);
    }
  }
  return map;
})();

function roleFamilyOf(held: string[]) {
  const out = new Set<string>(held);
  for (const role of held) {
    const family = ROLE_FAMILY_OF.get(role);
    if (family) family.forEach((alias) => out.add(alias));
  }
  return [...out];
}

/** The seat's own roles plus every spelling its desk answers to. */
const seatedRoles = (req: any) => roleFamilyOf(heldRoles(req));

/** Does this row name one of my desk's spellings as the seat that must act? */
const waitsOn = (row: any, myRoles: string[]) =>
  (row.actionRoles || []).some((role: string) => myRoles.includes(role));

async function notificationScope(req: any) {
  const role: string = req.user?.role || '';
  if (role === 'Customer Portals (External)') {
    let companyTag: string | null = null;
    try {
      const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { partnerCompanyName: true, email: true } });
      const company = u?.partnerCompanyName?.trim();
      if (company) companyTag = 'Partner:' + company;
    } catch {}
    if (companyTag) {
      return { OR: [{ audience: null }, { audience: { contains: companyTag } }, { audience: { equals: 'Partner' } }] };
    }
    return { OR: [{ audience: null }, { audience: { contains: 'Partner' } }] };
  }
  // heldRoles() rather than the raw array: an empty/stale `roles` list left the
  // reader scoped to nothing but chat rows, which reads as a dead bell.
  let held = heldRoles(req);
  // A TOKEN CAN OUTLIVE THE ACCOUNT'S SHAPE (17 Nov 2026): signed before the
  // role was carried, or with nothing in `roles`. The scope then matched nothing
  // but chat rows — a dead bell while the desk had approvals waiting. Read the
  // seat from the account itself before deciding the reader has no roles.
  if (!held.length && req.user?.id) {
    try {
      const seat = await prisma.user.findUnique({ where: { id: String(req.user.id) }, select: { role: true, roles: true } });
      held = [String(seat?.role || ''), ...String(seat?.roles || '').split(',')]
        .map((r: string) => r.trim())
        .filter(Boolean);
    } catch {
      /* the token's word stands */
    }
  }
  // One OR per held role: joining them into 'A|B' asked the database for a
  // literal 'A|B' substring, which no audience contains — multi-role staff
  // silently missed every notification.
  // Chat notifications target USERS by id in the audience list, so the reader
  // also matches on their own id — one comma-delimited list per row.
  //
  // LEGACY BROADCASTS ARE NOT A DEPARTMENT'S WORK. Rows with no audience used
  // to reach every rail, which is why unrelated desks wore a badge for a parts
  // request. They stay visible to the two seats that own the whole board (TM,
  // Platform Admin); a department now counts only rows that name it.
  const seesBroadcasts = held.includes('Transport Manager') || held.includes('Platform Admin');
  // The reader's own roles, plus every alias its department answers to.
  const audienceRoles = roleFamilyOf(held);
  return {
    OR: [
      ...(seesBroadcasts ? [{ audience: null }] : []),
      // AN ANNOUNCEMENT IS FOR EVERYONE (Module 8). The rule above is about the
      // legacy operational rows that badged every desk; an executive broadcast
      // is addressed to the whole company on purpose, so it is in every feed —
      // partners included.
      { category: 'announcement' },
      // Token-exact: the alias must BE a member of this comma-list, not a
      // substring of a neighbour's name. Prisma has no "in list" for a joined
      // column, so this pins both ends and the middle. `startsWith: r + ','`
      // already covers the ', ' spacing older rows use.
      ...audienceRoles.flatMap((r) => [
        { audience: r },
        { audience: { startsWith: r + ',' } },
        { audience: { endsWith: ',' + r } },
        { audience: { endsWith: ', ' + r } },
        { audience: { contains: ',' + r + ',' } },
        { audience: { contains: ', ' + r + ', ' } },
      ]),
      { audience: { contains: String(req.user.id) } },
    ],
  };
}

/**
 * The dispatch reference the product actually shows (DIS-xxxxx).
 *
 * Mirrors the client's displayDispatchId (src/lib/fleetopsx/request-id.ts)
 * exactly, so an alert and the dispatch it describes finally carry ONE name.
 */
function dispatchRef(tripId: any) {
  const id = String(tripId || '');
  if (/^DIS-/i.test(id)) return 'DIS-' + id.slice(4).toUpperCase();
  if (/^REQ-/i.test(id)) return 'DIS-' + id.slice(4).toUpperCase();
  const clean = id.replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
  return 'DIS-' + clean.slice(-5).padStart(5, '0');
}

// Lifecycle status -> notification sent to the right roles (partner stays informed of ITS cargo).
const TRIP_STATUS_NOTICES: Record<string, { category: string; title: string; body: (t: any) => string; audience: string; severity?: string }> = {
  // ARRANGE-THE-APPROVAL (client, 6 Nov): Fleet Ops configuring a dispatch used
  // to move it to 'Awaiting Approval' silently — there was no catalogue entry,
  // so no notice fired and no action task landed on anyone. The Transport
  // Manager found out by scrolling the board. This entry IS the arrangement:
  // an Approvals notice naming the dispatch, addressed to the TM with
  // actionRequired set, so the approval is waiting in his centre and queue.
  'Awaiting Approval': {
    category: 'Approvals',
    title: 'Dispatch awaiting your approval',
    body: (t) =>
      `Dispatch ${dispatchRef(t.id)} for ${t.customer || t.customerConsignee || 'internal operations'} (${t.truckReg || 'truck not set'} · ${t.driverName || 'driver not set'}) is configured and waiting for the Transport Manager's approval.`,
    audience: 'Transport Manager,Platform Admin',
    severity: 'warning',
    module: 'Fleet Operations',
    actionRoles: ['Transport Manager'],
  },
  'Approved': { category: 'Approvals', title: 'Request Approved', body: (t) => `Dispatch ${dispatchRef(t.id)} was approved and is awaiting truck assignment.`, audience: 'Partner,Transport Manager,Fleet Operations', severity: 'success', module: 'Fleet Operations', actionRoles: ['Fleet Operations'] },
  'Scheduled': { category: 'Operations', title: 'Truck Assigned', body: (t) => `Dispatch ${dispatchRef(t.id)} is fully assigned (${t.truckReg} · ${t.driverName}) and scheduled for ${t.dropoff}.`, audience: 'Partner,Transport Manager,Fleet Operations,Tracking,Loading', severity: 'success', module: 'Fleet Operations' },
  'En Route': { category: 'Operations', title: 'Truck Departed', body: (t) => `Dispatch ${dispatchRef(t.id)} departed — truck ${t.truckReg} is En Route to ${t.dropoff}.`, audience: 'Partner,Transport Manager,Fleet Operations,Security,Tracking', severity: 'info', module: 'Gate Security' },
  'Delayed': { category: 'Operations', title: 'Dispatch Delayed', body: (t) => `Dispatch ${dispatchRef(t.id)} has been marked Delayed.`, audience: 'Partner,Transport Manager,Fleet Operations,Tracking', severity: 'warning', module: 'Tracking', actionRoles: ['Tracking'] },
    // returning-notice-removed
  'Completed': { category: 'Operations', title: 'Delivery Completed', body: (t) => `Dispatch ${dispatchRef(t.id)} completed delivery to ${t.dropoff}.`, audience: 'Partner,Transport Manager,Fleet Operations,Tracking', severity: 'success', module: 'Fleet Operations' },
  'Stopped': { category: 'Approvals', title: 'Request Declined', body: (t) => `Dispatch ${dispatchRef(t.id)} was declined/stopped by Transport Manager.`, audience: 'Partner,Transport Manager', severity: 'error', module: 'Fleet Operations' },
};

// AUDIT-TRAIL-MIDDLEWARE — record every successful mutation (who/what/record/device/ip).
app.use('/api', (req: any, res: any, next: any) => {
  if (req.method === 'GET') return next();
  res.on('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    const path = String(req.path).replace(/^\/+/, '').replace(/^api\//, '');
    const authPath = path.startsWith('auth/');
    if (authPath && path !== 'auth/logout') return; // logins live in LoginReport
    (async () => {
      const segs = path.split('/').filter(Boolean);
      const byId = /:|id$/i.test(segs[segs.length - 1] || '') || req.params?.id;
      const moduleMap = {
        trips: 'Dispatch', users: 'Accounts', drivers: 'HR', trucks: 'Fleet',
        tails: 'Fleet', gate: 'Security', tracking: 'Tracking', expenses: 'Accounts',
        fuel: 'Fuel', lubricant: 'Lubricant', 'fuel-prices': 'Fuel', inventory: 'Inventory',
        'inventory-requisitions': 'Inventory', procurement: 'Procurement',
        'work-orders': 'Engineering', notifications: 'Comms', conversations: 'Comms',
        tenants: 'Platform', audit: 'Platform', 'login-reports': 'Platform',
      };
      const moduleName = moduleMap[segs[0]] || segs[0] || 'System';
      const verbMap = { POST: 'Created', PATCH: 'Updated', PUT: 'Updated', DELETE: 'Deleted' };
      const action = authPath
        ? 'Logged Out'
        : (verbMap[req.method] || req.method) + ' ' + moduleName;
      const recordRef =
        (req.body && (req.body.name || req.body.title || req.body.customerConsignee || req.body.defect)) ||
        (req.params && req.params.id) ||
        segs[segs.length - 1] ||
        req.path;
      await prisma.auditLog.create({
        data: {
          user: req.user?.name || req.user?.email || 'Anonymous',
          module: moduleName,
          action,
          record: String(recordRef).slice(0, 120),
          device: 'Web',
          ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '—').toString(),
        },
      }).catch(() => {});
    })().catch(() => {});
  });
  next();
});

// --- AUTH ---

// --- RATELIMIT:LOGIN -------------------------------------------------------------
// Hand-rolled login rate limiter: 6 attempts per minute per IP + username,
// applied to the credential-bearing auth routes. No new dependencies.
const __rlBuckets = new Map(); // key -> { count, resetAt }
const __RL_WINDOW_MS = 60_000;
const __RL_MAX = 6;
function __rlKey(req) {
  const ip =
    (req.headers["x-forwarded-for"] || "").toString().split(",")[0].trim() ||
    req.socket?.remoteAddress ||
    "unknown";
  const body = req.body || {};
  const who = String(body.email || body.username || body.identifier || "").toLowerCase().trim();
  return ip + "|" + who;
}
function __rlRateLimit(req, res, next) {
  const now = Date.now();
  const key = __rlKey(req);
  const bucket = __rlBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    __rlBuckets.set(key, { count: 1, resetAt: now + __RL_WINDOW_MS });
    return next();
  }
  bucket.count += 1;
  if (bucket.count > __RL_MAX) {
    const retry = Math.ceil((bucket.resetAt - now) / 1000);
    res.setHeader("Retry-After", String(retry));
    return res.status(429).json({ error: "Too many attempts. Try again in " + retry + "s." });
  }
  return next();
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of __rlBuckets) if (bucket.resetAt <= now) __rlBuckets.delete(key);
}, 120_000).unref();
// --- RATELIMIT:LOGIN:END ---------------------------------------------------------


// --- RATELIMIT:LOGIN:ROUTES ------------------------------------------------------
if (typeof app !== "undefined" && app) {
  const __credPaths = [
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/partner/login",
    "/api/auth/partner/register",
    "/api/auth/forgot-password",
    "/api/auth/reset-password",
    "/api/users/me/password",
    // AUTHSETUP:RATELIMITED — the bootstrap endpoint is unauthenticated by
    // design (it creates the first admin), so it needs the same attempt
    // throttle as every other credential-writing route.
    "/api/auth/setup",
  ];
  const __rlWrapped = new Set();
  for (const p of __credPaths) {
    if (__rlWrapped.has(p)) continue;
    app.post(p, __rlRateLimit);
    __rlWrapped.add(p);
  }
}
// --- RATELIMIT:LOGIN:ROUTES:END --------------------------------------------------

app.post('/api/auth/setup', async (_req, res) => {
  try {
    const existingAdmin = await prisma.user.findFirst({ where: { role: 'Platform Admin' } });
    if (existingAdmin) return res.status(400).json({ error: 'Admin already exists' });
    const hashedPassword = await bcrypt.hash('Admin@2026', 10);
    const admin = await prisma.user.create({
      data: { email: 'admin@fleetopsx.com', password: hashedPassword, name: 'System Admin', role: 'Platform Admin' },
    });
    res.json({ message: 'Admin created successfully', email: admin.email });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body?.email || req.body?.username || '').trim().toLowerCase();
  const { password } = req.body || {};
  try {
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    let user = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    // LOGIN:FAILED-REPORT — every refused sign-in goes into the LoginReport so
    // the audit trail shows probing, not just successes. Success and Logout
    // were recorded all along; the failed attempt was invisible, which is
    // exactly the blind spot an audit must not have.
    const __loginIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '—').toString().split(',')[0].trim() || '—';
    const __loginDevice = /android|iphone|ipad|mobile/i.test(String(req.headers['user-agent'] || '')) ? 'Mobile' : 'Web';
    const __reportFailed = (name: string, role: string, ip: string, device: string) =>
      void prisma.loginReport.create({
        data: { userId: '', name: String(name).slice(0, 120), role, status: 'Failed', ip, device },
      }).catch(() => {});
    // Partner portal Figma uses Username (local-part) — match email prefix when no @ provided.
    // Multiple accounts can share a local-part (e.g. s.ughojo@accessbank.com and
    // s.ughojo@sabasteel.com) — try the password against EVERY candidate.
    if (!user && !String(req.body?.email || req.body?.username || '').includes('@')) {
      // Username-only login: try the password against every name-match, but ONLY
      // Active ones — probing (or falling back to) a Deleted/Suspended account
      // made real users see "Account suspended" for a simple typo.
      // LOGIN_DEPT_V1 — the department picked on the sign-in form decides which
      // account a shared username opens. Candidates NOT holding the department
      // are excluded entirely: with the right password they are refused, so the
      // oldest same-username account can never answer for the newest one.
      const wantedDept = String(req.body?.department || '').trim();
      const wantedRoles = wantedDept ? departmentRoleKeys(wantedDept) : null;
      const candidates = await prisma.user.findMany({
        where: { email: { startsWith: `${email}@`, mode: 'insensitive' }, status: 'Active' },
        orderBy: { createdAt: 'asc' },
      });
      const holdsWanted = (u) => {
        const own = String(u.roles || '').split(',').map((r) => r.trim()).filter(Boolean).concat([u.role]);
        return wantedRoles ? own.some((r) => wantedRoles.includes(r)) : true;
      };
      const pool = wantedDept ? candidates.filter(holdsWanted) : candidates;
      if (wantedDept && pool.length === 0) {
        __reportFailed(email, 'No Department', __loginIp, __loginDevice);
        return res.status(403).json({ error: `None of the accounts using username "${email}" belong to ${wantedDept}. Pick the department on your credentials, or leave the department blank.` });
      }
      for (const candidate of pool) {
        if (await bcrypt.compare(password, candidate.password)) { user = candidate; break; }
      }
      if (!user && candidates.length > 0) {
        // Right username, wrong password — never impersonate another match.
        __reportFailed(email, 'Invalid Credentials', __loginIp, __loginDevice);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
    }
    if (!user) {
      __reportFailed(email, 'Unknown Account', __loginIp, __loginDevice);
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    if (user.status === 'Suspended') {
      __reportFailed(user.name, 'Suspended', __loginIp, __loginDevice);
      return res.status(401).json({ error: 'Your account has been suspended. Contact your administrator.' });
    }
    if (user.status === 'Deleted') {
      __reportFailed(user.name, 'Deleted Account', __loginIp, __loginDevice);
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      __reportFailed(user.name, 'Invalid Credentials', __loginIp, __loginDevice);
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    if (user.role === 'Customer Portals (External)' && !user.partnerCompanyName) {
      const derived = await partnerCompanyForUser(user.id, user.email, user.role);
      if (derived) {
        // Persist so company matching + canonical spelling work for legacy accounts.
        await prisma.user.update({ where: { id: user.id }, data: { partnerCompanyName: derived } }).catch(() => {});
        user = { ...user, partnerCompanyName: derived };
      }
    }
    const rolesArr = String(user.roles || '').split(',').map((r: string) => r.trim()).filter(Boolean);
    const allRoles = Array.from(new Set([user.role, ...rolesArr]));
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role, roles: allRoles, name: user.name }, JWT_SECRET, { expiresIn: '30d' });
    await prisma.loginReport.create({
      data: { userId: user.id, name: user.name, role: user.role, status: 'Success', ip: __loginIp, device: __loginDevice },
    });
    res.json({ token, user: userPayload(user) });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});


/**
 * HEAL A STALE SESSION.
 *
 * A 30-day token can outlive the account it was signed for: an account that had
 * no `roles` list, a seat whose role was corrected afterwards. The client calls
 * this once on boot, so a session that would otherwise scope the reader to
 * nothing (and leave the Transport Manager's bell empty while approvals wait)
 * re-signs itself from the account as it stands today. No password, no logout.
 */
app.post('/api/auth/refresh', authenticate, async (req: any, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: String(req.user?.id || '') } });
    if (!user || user.status !== 'Active') {
      return res.status(401).json({ error: 'This session is no longer valid — sign in again.' });
    }
    const rolesArr = String(user.roles || '').split(',').map((r: string) => r.trim()).filter(Boolean);
    const allRoles = Array.from(new Set([user.role, ...rolesArr]));
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, roles: allRoles, name: user.name },
      JWT_SECRET,
      { expiresIn: '30d' },
    );
    res.json({ token, user: userPayload(user) });
  } catch {
    res.status(500).json({ error: 'Could not refresh the session.' });
  }
});

app.post('/api/auth/logout', authenticate, async (req: any, res) => {
  try {
    await prisma.loginReport.create({
      data: {
        userId: req.user.id,
        name: req.user.name || '',
        role: req.user.role || '',
        status: 'Logout',
        ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '—').toString().split(',')[0].trim() || '—',
        device: /android|iphone|ipad|mobile/i.test(String(req.headers['user-agent'] || '')) ? 'Mobile' : 'Web',
      },
    });
  } catch {}
  res.json({ ok: true });
});

/*
 * AUDIT:SYS-HELPER — the trail for writes that never pass through HTTP.
 *
 * The middleware above sees requests; the self-heal sweeps below run on
 * timers and poke drivers, trucks, tails and dispatches with NO request
 * attached. Without this helper those writes are invisible to the platform:
 * a 3am sweep closing 20 dispatches leaves no entry anywhere. Now every such
 * act is recorded with System as the actor and Server as the device, so an
 * admin can tell at a glance which rows the machine wrote and which a person
 * did.
 */
async function sysTrail(module: string, action: string, record: string): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        user: 'System',
        module,
        action,
        record: String(record).slice(0, 240),
        device: 'Server',
        ip: 'internal',
      },
    });
  } catch {
    /* the trail must never break the sweep itself */
  }
}

app.get('/api/auth/me', authenticate, async (req: any, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (user && user.role === 'Customer Portals (External)' && !user.partnerCompanyName) {
    const derived = await partnerCompanyForUser(user.id, user.email, user.role);
    if (derived) await prisma.user.update({ where: { id: user.id }, data: { partnerCompanyName: derived } });
  }
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ user: userPayload(user) });
});

// --- USERS (admin) ---
app.get('/api/users', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (_req, res) => {
  const rows = await prisma.user.findMany({ orderBy: { createdAt: 'desc' } });
  // Spec: "Report tells you when a user logged in" — attach each user's latest
  // successful login timestamp from the login reports.
  const latestLogins = await prisma.loginReport.groupBy({ by: ['userId'], _max: { timestamp: true } });
  const lastLoginByUser = new Map(latestLogins.map((r) => [r.userId, r._max.timestamp]));
  res.json(rows.map((u) => ({
    ...userPayload(u),
    lastActive: lastLoginByUser.get(u.id) ? String(lastLoginByUser.get(u.id)) : 'Never',
  })));
});

app.post('/api/users', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (req, res) => {
  try {
    const b = req.body || {};
    // Accept both payload shapes: the admin UI sends firstName/surname/username/companyId,
    // legacy/mock data used name/email/tenantId.
    const firstName = String(b.firstName ?? '').trim();
    const surname = String(b.surname ?? '').trim();
    const name = String(b.name ?? [firstName, surname].filter(Boolean).join(' ')).trim();
    const username = String(b.username ?? '').trim();
    const email = String(b.email ?? (username ? `${username}@petrolline.fleetopsx.com` : '')).trim().toLowerCase();
    const rolesList: string[] = Array.isArray(b.roles) && b.roles.length ? b.roles.map((r: any) => String(r).trim()).filter(Boolean) : [];
    const role = b.role || rolesList[0] || 'Transport Manager';
    const password = b.password || 'ChangeMe@2026';
    const tenantId = b.tenantId || b.companyId || null;
    const isPartnerUser = role === 'Customer Portals (External)';
    // Persist the REAL company name/logo for partner accounts — the UI derives the
    // login email from the company name, but the company itself must not be guessed
    // back out of the email domain (that produced wrong customer details on trips).
    let partnerCompanyName = isPartnerUser ? (String(b.partnerCompanyName || b.company || b.companyName || b.name || '').trim().replace(/\s+/g, ' ') || null) : null;
    if (partnerCompanyName) {
      // Adopt the oldest account's exact company spelling (one company, one dashboard).
      const canonicalCompany = await prisma.user.findFirst({
        where: { role: 'Customer Portals (External)', partnerCompanyName: { equals: partnerCompanyName, mode: 'insensitive' } },
        orderBy: { createdAt: 'asc' },
        select: { partnerCompanyName: true },
      });
      if (canonicalCompany?.partnerCompanyName) partnerCompanyName = canonicalCompany.partnerCompanyName;
    }
    const companyLogo = isPartnerUser ? (typeof b.companyLogo === 'string' ? b.companyLogo : null) : null;
    if (!name || !email || !email.includes('@')) {
      return res.status(400).json({ error: 'Name and a valid email are required to create a user.' });
    }
    const __createProblem = __passwordProblem(password);
    if (__createProblem) return res.status(400).json({ error: __createProblem });
    // USERNAME_CONFLICT_V1 — an exact-email match is an error, but a SHARED
    // username (same local part, different domain) is only a warning: legal for
    // partner domains, confusing for sign-in. The TM is told AT CREATION.
    let usernameConflict = null;
    if (username) {
      const clash = await prisma.user.findMany({
        where: { email: { startsWith: `${username}@`, mode: 'insensitive' }, status: 'Active', NOT: { email: { equals: email, mode: 'insensitive' } } },
        select: { email: true, role: true, name: true }, take: 3,
      });
      if (clash.length) usernameConflict = clash;
    }
    const existing = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    // REVIVE_DELETED_V1 — removing a person is a SOFT delete (their trips, logs
    // and audits must survive), so the row lingers with status 'Deleted'. That
    // ghost used to block the email forever: the manager deleted the account and
    // still got "already exists". Re-creating the same address now re-arms that
    // same row with the new details instead of refusing.
    const existingIsDeleted = !!existing && String(existing.status || '').toLowerCase() === 'deleted';
    if (existing && !existingIsDeleted) {
      return res.status(409).json({ error: `A user with this email already exists${username ? ` — try a different username (e.g. ${username}2)` : ''}` });
    }
    const hashed = await bcrypt.hash(password, 10);
    const createData = {
      email,
      name,
      role,
      roles: rolesList.length ? rolesList.join(',') : null,
      password: hashed,
      phone: b.phone,
      tenantId,
      status: b.status || 'Active',
      passwordResetRequired: b.passwordResetRequired !== false,
      partnerCompanyName,
      companyLogo,
      // A Loading account may be bound to its yard at creation (the same list
      // the loading board and the phone read).
      loadingSites:
        b.loadingSites !== undefined
          ? joinSites(splitSites(Array.isArray(b.loadingSites) ? b.loadingSites.join(SITE_SEP) : b.loadingSites)) || null
          : null,
    };
    const user = existingIsDeleted
      ? await prisma.user.update({ where: { id: existing!.id }, data: createData })
      : await prisma.user.create({
        data: createData,
    });
    // A company that works from a known set of loading locations gets them with
    // its first account, so nobody has to type the yards in one by one.
    const seededLoadingSites = isPartnerUser
      ? await seedDefaultPartnerSites(partnerCompanyName).catch(() => [] as string[])
      : [];
    void notify('Compliance', 'New Staff Account', `Account created for ${user.name} (${user.role}). A first-login password reset is required.`, 'success', 'Transport Manager,Platform Admin,HR', { module: 'HR & Personnel', eventKey: 'staff.created', refId: user.id, refLabel: user.name });
    res.json({ ...userPayload(user), seededLoadingSites, usernameConflict });
  } catch (err: any) {
    const code = err?.code;
    if (code === 'P2002') {
      return res.status(409).json({ error: 'A user with this email already exists — try another username.' });
    }
    console.error('POST /api/users failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.patch('/api/users/:id', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (req, res) => {
  try {
    // Whitelist: only fields the User model stores may pass through to Prisma.
    // Prevents unknown UI fields from triggering PrismaClientValidationError (500).
    const ALLOWED_USER_FIELDS = ['name', 'role', 'roles', 'phone', 'tenantId', 'status', 'password', 'passwordResetRequired', 'partnerCompanyName', 'companyLogo', 'loadingSites'];
    const data: any = {};
    for (const key of ALLOWED_USER_FIELDS) {
      if (req.body?.[key] !== undefined) data[key] = req.body[key];
    }
    if (Array.isArray(data.roles)) data.roles = data.roles.join(',');
    // A loading site is a LIST stored on one column — accept the array the UI
    // sends and store it the way every reader splits it.
    if (data.loadingSites !== undefined) data.loadingSites = joinSites(splitSites(Array.isArray(data.loadingSites) ? data.loadingSites.join(SITE_SEP) : data.loadingSites));
    // GUARD-SELF-ROLES: nobody edits their own access. An HR account (or any
    // manager here) could otherwise grant themself Transport Manager, or
    // quietly demote a colleague — the privilege change would leave behind
    // nothing but the mutation notice, because every admin holds this route.
    const changingAccess =
      data.role !== undefined || data.roles !== undefined || data.status !== undefined;
    if (changingAccess && req.params.id === String(req.user?.id || '')) {
      return res.status(403).json({ error: "You cannot change your own role, roles or status on this account — ask another admin." });
    }
    let generatedTempPassword: string | undefined;
    if (req.body?.resetPassword === true) {
      const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: 'User not found' });
      // Human-shareable temp password (no ambiguous chars), policy-compliant (>=6 chars, not a default)
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
      let suffix = '';
      for (let i = 0; i < 10; i++) suffix += chars[crypto.randomInt(chars.length)];
      generatedTempPassword = `Fx-${suffix}!9`;
      data.password = generatedTempPassword;
      data.passwordResetRequired = true;
    }
  if (data.password) {
    const __resetProblem = __passwordProblem(data.password);
    if (__resetProblem) return res.status(400).json({ error: __resetProblem });
    const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (existing?.password && await bcrypt.compare(String(data.password), existing.password)) {
      return res.status(400).json({ error: 'New password must be different from your current password.' });
    }
    data.password = await bcrypt.hash(data.password, 10);
    // Admin reset / temp password → force Set New Password on next login
    if (data.passwordResetRequired === undefined) data.passwordResetRequired = true;
    void notify('Compliance', 'Password Reset', `A new temporary password was issued for ${existing?.name || 'your account'}. Please change it on next login.`, 'warning', 'Transport Manager,Platform Admin,HR', { module: 'Accounts', eventKey: 'account.password_reset' });
  }
  const user = await prisma.user.update({ where: { id: req.params.id }, data });
  if (data.status === 'Suspended') {
    void notify('Compliance', 'Account Suspended', ` ${user.name}'s account was suspended. Login access is revoked until reactivated.`, 'error', 'Transport Manager,Platform Admin,HR', { module: 'Accounts', eventKey: 'account.suspended' });
  }
  const payload: any = userPayload(user);
  if (generatedTempPassword) payload.tempPassword = generatedTempPassword;
  res.json(payload);
  } catch (err: any) {
    console.error(`PATCH /api/users/${req.params?.id} failed:`, err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * DELETE AN ACCOUNT — AND SAY WHO DID IT (17 Nov 2026).
 *
 * "Delete must leave no trace" met the Transport Manager's need to re-create an
 * address at once, but it also meant NOBODY could ever answer "who deleted this
 * account?": the row went, its sign-in reports went with it, and no audit line
 * was written. Shula has been chasing exactly that, and Module 8 is explicit —
 * the record must be append-only, never quietly erased.
 *
 * So the account still goes (the address is free again the same second), and:
 *   • an AuditLog row names the person who pressed delete, the account, its role,
 *     the browser and the IP;
 *   • the sign-in reports STAY. They are history, not the account.
 */
app.delete('/api/users/:id', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  try {
    const target: any = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true, email: true, role: true, roles: true },
    });
    if (!target) return res.status(404).json({ error: 'User not found' });
    const actor = String(req.user?.name || req.user?.email || 'Unknown');
    if (target.id === req.user?.id) {
      return res.status(400).json({ error: 'You cannot delete the account you are signed in with.' });
    }
    await prisma.auditLog
      .create({
        data: {
          user: actor,
          module: 'Accounts',
          action: 'Deleted Account',
          record: target.email + ' — ' + target.name + ' (' + target.role + ')',
          device: String(req.headers?.['user-agent'] || 'Web').slice(0, 180),
          ip: String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '—')
            .split(',')[0]
            .trim(),
        },
      })
      .catch(() => {});
    await prisma.user.delete({ where: { id: target.id } });
    res.status(204).end();
  } catch (e: any) {
    if (String(e?.code) === 'P2025') return res.status(404).json({ error: 'User not found' });
    throw e;
  }
});

/**
 * EXECUTIVE BROADCAST (Module 8, third bullet): a one-way announcement to every
 * active account at once. Not a thread — nobody replies to it; it lands in each
 * person's notification centre and is readable by partners too.
 */
app.post('/api/broadcasts', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  try {
    const title = String(req.body?.title || '').trim();
    const body = String(req.body?.body || '').trim();
    if (!title) return res.status(400).json({ error: 'An announcement needs a subject.' });
    if (!body) return res.status(400).json({ error: 'An announcement needs a message.' });
    // WHO SAID IT (17 Nov 2026). An executive broadcast is a person speaking to
    // the whole company; without a sender the recipient read an unattributed
    // pronouncement and had to guess whose word it was. The sender's own name is
    // stamped on the row and shown wherever the announcement is shown.
    const senderName =
      String(req.user?.name || req.user?.email || '').trim().slice(0, 120) || null;
    const row = await prisma.notification.create({
      data: {
        category: 'announcement',
        title: title.slice(0, 160),
        body: body.slice(0, 2000),
        time: 'Just now',
        severity: String(req.body?.severity || 'info'),
        module: 'Communication',
        eventKey: 'communication.broadcast',
        actionRequired: false,
        actionRoles: [],
        audience: null,
        senderName,
      } as any,
    });
    await prisma.auditLog
      .create({
        data: {
          user: String(req.user?.name || req.user?.email || 'Unknown'),
          module: 'Communication',
          action: 'Sent Broadcast',
          record: title.slice(0, 160),
          device: String(req.headers?.['user-agent'] || 'Web').slice(0, 180),
          ip: String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '—')
            .split(',')[0]
            .trim(),
        },
      })
      .catch(() => {});
    res.status(201).json(row);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Self-service password change — any authenticated user, own account only.
// USERNAME_CONFLICT_V1 — every shared username local-part among ACTIVE users.
// The Manage Account page shows this so same-username collisions are visible
// before they become sign-in surprises.
app.get('/api/users/username-conflicts', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (_req, res) => {
  const users = await prisma.user.findMany({ where: { status: 'Active' }, select: { name: true, email: true, role: true, roles: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
  const byLocal = new Map();
  for (const u of users) {
    const local = String(u.email || '').split('@')[0]?.toLowerCase();
    if (!local) continue;
    byLocal.set(local, [...(byLocal.get(local) || []), u]);
  }
  const conflicts = [...byLocal.entries()].filter(([, list]) => list.length > 1).map(([local, list]) => ({ username: local, accounts: list }));
  res.json({ conflicts });
});


// --- PASSWORDPOLICY:V1 --------------------------------------------------------------
// One password policy for every password-set site: at least 10 characters,
// not in the top blocked list, not dominated by a single repeated character.
const __BLOCKED = new Set([
  'password', 'password1', 'password123', '123456', '1234567', '12345678',
  '123456789', '1234567890', 'qwerty', 'qwerty123', 'abc123', 'abc123456',
  'letmein', 'welcome', 'welcome1', 'admin123', 'admin@2026', 'petroline',
  'petroline1', 'petroline@2026', 'iloveyou', 'monkey', 'dragon', 'football',
  'passw0rd', 'p@ssw0rd', 'trustno1', 'fleetopsx', 'karigo',
]);
function __passwordProblem(pw) {
  const value = String(pw ?? '');
  if (value.length < 10) return 'Password must be at least 10 characters long.';
  if (__BLOCKED.has(value.toLowerCase())) return 'That password is too common — choose a longer, less predictable one.';
  if (/(.)\1{3,}/.test(value)) return 'Password must not repeat the same character more than three times.';
  return null;
}
// --- PASSWORDPOLICY:V1:END ----------------------------------------------------------

app.patch('/api/users/me/password', authenticate, async (req: any, res) => {
  const { currentPassword, newPassword } = req.body || {};
  try {
    const __pwProblem = __passwordProblem(newPassword);
    if (__pwProblem) {
      return res.status(400).json({ error: __pwProblem });
    }
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    const sameAsCurrent = currentPassword && await bcrypt.compare(String(currentPassword), user.password);
    if (currentPassword && !sameAsCurrent) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    if (sameAsCurrent && String(newPassword) === String(currentPassword)) {
      return res.status(400).json({ error: 'New password must be different from your current password.' });
    }
    const hashed = await bcrypt.hash(String(newPassword), 10);
    await prisma.user.update({ where: { id: user.id }, data: { password: hashed, passwordResetRequired: false } });
    res.json({ ok: true });
  } catch (err: any) {
    console.error('PATCH /api/users/me/password failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- TENANTS ---
app.get('/api/tenants', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (_req, res) => {
  res.json(await prisma.tenant.findMany({ orderBy: { joinedAt: 'desc' } }));
});

app.get('/api/tenants/slug/:slug', async (req, res) => {
  const tenant = await prisma.tenant.findFirst({
    where: { OR: [{ tenantSlug: req.params.slug }, { domain: req.params.slug }] },
  });
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
  res.json(tenant);
});

app.post('/api/tenants', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req, res) => {
  const { name, domain, logo, tenantSlug, status } = req.body;
  const tenant = await prisma.tenant.create({
    data: {
      name,
      domain,
      logo,
      tenantSlug: tenantSlug || domain,
      status: status || 'Active',
    },
  });
  res.json(tenant);
});

app.patch('/api/tenants/:id', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req, res) => {
  // Whitelist: a tenant row is branding, never an arbitrary column write.
  const TENANT_FIELDS = ['name', 'logo', 'slug', 'primaryColor', 'address', 'phone', 'email'];
  const tenantData: any = {};
  for (const key of TENANT_FIELDS) {
    if ((req.body || {})[key] !== undefined) tenantData[key] = req.body[key];
  }
  res.json(await prisma.tenant.update({ where: { id: req.params.id }, data: tenantData }));
});

app.delete('/api/tenants/:id', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req, res) => {
  await prisma.tenant.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

// --- TRIPS ---
app.get('/api/trips', authenticate, async (req: any, res) => {
  const isPartner = req.user.role === 'Customer Portals (External)';
  let partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  if (isPartner && partnerName) {
    // One company = one dashboard: adopt the oldest account's exact spelling so
    // "Saba Steel" and "saba steel" accounts share one trip list.
    const canonical = await prisma.user.findFirst({
      where: { role: 'Customer Portals (External)', partnerCompanyName: { equals: partnerName, mode: 'insensitive' }, id: { not: req.user.id } },
      orderBy: { createdAt: 'asc' },
      select: { partnerCompanyName: true },
    });
    if (canonical?.partnerCompanyName) partnerName = canonical.partnerCompanyName;
  }
  const filter = isPartner && partnerName ? { customer: { equals: partnerName, mode: 'insensitive' } } : {};
  res.json(await prisma.trip.findMany({ where: filter, orderBy: { createdAt: 'desc' } }));
});

app.post('/api/trips', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Tracking', 'Customer Portals (External)'), async (req: any, res) => {
  const isPartner = req.user.role === 'Customer Portals (External)';
  const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  /*
   * PARTNER-ON-BEHALF: the Transport Manager (or Platform Admin / Fleet Ops)
   * raises the very same request FOR a partner. Silver Steel buys haulage from
   * the yard and phones it in; the paperwork should look exactly like a request
   * Silver Steel raised itself — same `customer`, same lifecycle, visible on
   * their own portal. `onBehalfOfPartner` (or `requestedForPartner`) names the
   * company, and the spelling already on file wins, so the partner's own
   * dashboard and this row can never disagree.
   */
  const onBehalfRaw = isPartner
    ? ''
    : String(req.body?.onBehalfOfPartner || req.body?.requestedForPartner || '').trim();
  const onBehalfCompany = onBehalfRaw ? await canonicalPartnerCompany(onBehalfRaw) : null;
  const raisedForPartner = !isPartner && !!onBehalfCompany;
  const raisedForCustomer = !isPartner && !raisedForPartner
    ? (String(req.body.customer || '').trim() || null)
    : null;

  // Prevent mass-assignment by explicitly picking allowed fields
  const data: any = {
    driverName: req.body.driverName || 'Unassigned',
    truckReg: req.body.truckReg || 'Unassigned',
    tailType: req.body.tailType || null,
    // Partner requests carry their own truck type — the assignment PATCH below
    // writes tailType and must never clobber what was requested.
    requestedTruckType:
      req.body.requestedTruckType || req.body.truckType || req.body.tailType || null,
    pickup: req.body.pickup || '',
    dropoff: req.body.dropoff || '',
    // Optional: the street address at the destination, as the partner typed it.
    dropoffAddress: req.body.dropoffAddress || null,
    customerConsignee: req.body.customerConsignee || '',
    customer: isPartner ? partnerName : (raisedForPartner ? onBehalfCompany : raisedForCustomer),
    cargo: req.body.cargo || '',
    loadingSite: req.body.loadingSite || null,
    tailNumber: req.body.tailNumber || null,
    // A request raised FOR a partner enters the lifecycle pending, exactly as
    // if the partner had raised it — it is a request, not a private draft.
    // PARTNER-LOCK (B6): a partner can never start its own dispatch lifecycle
    // however the client sends the payload — its request always enters as
    // 'Requested' and waits for the Transport Manager.
    status: isPartner ? 'Requested' : (req.body.status || (raisedForPartner ? 'Requested' : 'Draft')),
  };
  // THE CLOCK THE TRANSPORT MANAGER READS. `createdAt` is when the row was
  // first typed (by Fleet Ops, tracking, a partner or himself); what he needs is
  // when Fleet Ops SENT it to him. Stamped on every arrival in his queue.
  if (data.status === 'Awaiting Approval') data.tmRequestedAt = new Date();
  // Who raised it travels on the row's own cost sheet (the same JSON the
  // approvals live on), so the audit trail survives without a new column.
  if (raisedForPartner) {
    data.directCosts = {
      raisedOnBehalf: {
        company: onBehalfCompany,
        by: req.user?.name || req.user?.email || 'Transport Manager',
        role: req.user?.role || 'Transport Manager',
        at: new Date().toISOString(),
      },
    };
  }
  // CREATE-CARRIES-THE-COST-SHEET (found by the lifecycle E2E, 1 Nov 2026):
  // directCosts sent at creation was silently dropped — so a request raised
  // with a diesel/gas allocation never reached the fuel desk's board, and the
  // desk wondered where the truck's litres were. Staff callers may open a
  // request WITH its cost sheet; partners still never write one.
  if (!isPartner && req.body.directCosts && typeof req.body.directCosts === 'object') {
    data.directCosts = raisedForPartner
      ? { ...req.body.directCosts, ...(data.directCosts as any) }
      : req.body.directCosts;
  }
  if (!isPartner && req.body.revenue !== undefined) {
    const revenue = Number(req.body.revenue);
    if (Number.isFinite(revenue) && revenue >= 0) data.revenue = revenue;
  }
  // ONE-MAN-ONE-DISPATCH at creation: a dispatch opened directly with a driver
  // binds his roster identity here, and a man already held by an open dispatch
  // is refused — the same rule the assignment PATCH enforces.
  if (!isPartner && data.driverName && !/^unassigned$|^tbd$/i.test(String(data.driverName))) {
    // ROW-HINT (2 Nov 2026): same as the PATCH — a chosen roster row wins over
    // a name lookup, so a shared name binds the man the picker held, and the
    // row's own name becomes the stored truth.
    const createRowHint = String(req.body.driverId || '').trim();
    const hinted = createRowHint
      ? await prisma.driver.findUnique({ where: { id: createRowHint }, select: { staffId: true, name: true } })
      : null;
    const roster = hinted || (await prisma.driver.findFirst({
      where: { name: { equals: String(data.driverName).trim(), mode: 'insensitive' } },
      select: { staffId: true, name: true },
    }));
    if (roster && roster.name) data.driverName = roster.name;
    if (roster && roster.staffId) {
      const holder = await prisma.trip.findFirst({
        where: { driverStaffId: roster.staffId, status: { in: ['Awaiting Approval', 'Approved', 'Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] } },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, status: true, truckReg: true, driverName: true },
      });
      if (holder) {
        return res.status(409).json({
          error: 'Driver ' + roster.name + ' (' + roster.staffId + ') is already on an open dispatch — ' +
            dispatchRef(holder.id) + ' (' + holder.status + (holder.driverName ? ' · ' + holder.driverName : '') + ', ' + String(holder.truckReg || '—') + ').' +
            ' Reassign or close that dispatch before putting this man on another load.',
          conflict: [holder.id],
        });
      }
      data.driverStaffId = roster.staffId;
    }
  }
  const trip = await prisma.trip.create({ data });
  // partner-sites-optin-patch: auto-collector removed from POST /api/trips
  if (raisedForPartner) {
    // Both sides are told in ONE write: the partner sees the request on his own
    // dashboard (his bell is scoped to `Partner:<Company>`) and the Transport
    // Manager's queue carries it as work. Nobody re-types anybody's paperwork.
    void notify('Approvals', 'New Delivery Request',
      `${onBehalfCompany} requested a ${data.tailType || 'truck'} for ${data.customerConsignee || 'a customer'} to ${data.dropoff} (raised by ${req.user?.name || 'the Transport Manager'}).`,
      'info', `Partner:${onBehalfCompany},Transport Manager,Fleet Operations`,
      { module: 'Partners', eventKey: 'request.submitted_on_behalf', refId: trip.id, refLabel: dispatchRef(trip.id), actionRoles: ['Transport Manager', 'Fleet Operations'] });
  } else if (isPartner) {
    // A partner's request waits on the Transport Manager FIRST; Fleet Operations
    // is told it exists but has nothing to do until it is approved.
    void notify('Approvals', 'New Delivery Request', `${partnerName} requested a ${data.tailType || 'truck'} for ${data.customerConsignee || 'a customer'} to ${data.dropoff}.`, 'info', 'Transport Manager,Fleet Operations', { module: 'Partners', eventKey: 'request.submitted', refId: trip.id, refLabel: dispatchRef(trip.id), actionRoles: ['Transport Manager'] });
    // partner-received-notice: the partner gets the receipt TOO. Their follow-up
    // starts the moment they send: this lands in their bell immediately, and
    // every later move (approved, truck assigned, departed, checkpoint,
    // completed) rides the same channel.
    void notify('Approvals', 'Request Received', `We received your delivery request ${dispatchRef(trip.id)} — ${data.tailType || 'truck'} for ${data.customerConsignee || 'your customer'} to ${data.dropoff}. The Transport Manager will review it and you will be notified at every step.`, 'info', `Partner:${partnerName}`, { module: 'Partners', eventKey: 'request.received', refId: trip.id, refLabel: dispatchRef(trip.id) });
  } else {
    void notify('Operations', 'Dispatch Created', `Dispatch ${dispatchRef(trip.id)} created for ${data.customer || 'internal operations'} (${data.pickup} → ${data.dropoff}).`, 'info', 'Transport Manager,Fleet Operations', { module: 'Fleet Operations', eventKey: 'dispatch.created', refId: trip.id, refLabel: dispatchRef(trip.id) });
  }
  res.json(trip);
});

/* The Transport Manager's partner picker: every company the yard hauls for. */
app.get('/api/partners', authenticate, async (_req: any, res) => {
  try {
    res.json(await partnerCompanies());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/trips/:id', authenticate, async (req: any, res) => {
  const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
  if (!trip) return res.status(404).json({ error: 'Trip not found' });
  const isPartner = req.user.role === 'Customer Portals (External)';
  const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  if (isPartner && !samePartnerCompany(trip.customer, partnerName)) return res.status(403).json({ error: 'Forbidden' });
  res.json(trip);
});

app.patch('/api/trips/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Security', 'Tracking', 'Customer Portals (External)'), async (req: any, res) => {
  // A partner may amend its OWN pending request — and nothing else. These are the
  // only fields a request owns; status/tail/driver/costs stay with the operators.
  const isPartner = req.user.role === 'Customer Portals (External)';
  const PARTNER_EDITABLE_TRIP_FIELDS = [
    'requestedTruckType',
    'pickup',
    'dropoff',
    'customerConsignee',
    'cargo',
    'loadingSite',
    'dropoffAddress',
    // A partner may clear the TM's note once they have corrected the request.
    'partnerNote',
  ];
  // NOTHING PAST APPROVAL (owner word, 17 Nov 2026: "after approval no delete
  // or edit it instead the TM will return it back"). An approved request is the
  // yard's commitment; the partner's hands come off it. If it must change, the
  // Transport Manager returns it — it lands back as Requested with his note and
  // editing opens again.
  const PARTNER_EDITABLE_STATUSES = ['Requested', 'Draft', 'Awaiting Approval'];
  if (isPartner) {
    const existing = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Request not found' });
    const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
    if (!samePartnerCompany(existing.customer, partnerName)) {
      return res.status(403).json({ error: 'You can only modify requests raised by your own company.' });
    }
    if (!PARTNER_EDITABLE_STATUSES.includes(existing.status)) {
      return res.status(403).json({
        error: ['Requested', 'Draft', 'Awaiting Approval'].includes(existing.status)
          ? 'This request can no longer be modified.'
          : 'This request has already been approved — it can no longer be changed here. Ask the Transport Manager to return it to you, and then edit it.',
      });
    }
  }

  // Explicitly prevent overriding ID or timestamps; drop client-only fields the Trip model
  // does not store (headId/driverId/tailId are UI references — assignment persists via
  // driverName/truckReg/tailType/tailNumber/directCosts).
  const ALLOWED_TRIP_FIELDS = isPartner
    ? PARTNER_EDITABLE_TRIP_FIELDS
    : ['driverName', 'truckReg', 'requestedTruckType', 'tailType', 'pickup', 'dropoff', 'dropoffAddress', 'customerConsignee', 'customer', 'cargo', 'loadingSite', 'revenue', 'status', 'directCosts', 'tailNumber', 'sendBackReason', 'partnerNote', 'estimatedDate', 'startTime', 'estimatedDays', 'eta', 'gateOutBy', 'gateInBy'];
  const raw = { ...req.body };
  const data: any = {};
  for (const key of ALLOWED_TRIP_FIELDS) {
    if (raw[key] !== undefined) data[key] = raw[key];
  }
  // SENT, NOT CREATED: the instant the request enters the TM's queue. A
  // send-back and re-send stamps a new one, so he sees how long THIS version
  // has been waiting.
  if (data.status === 'Awaiting Approval') data.tmRequestedAt = new Date();
  // loadingSite is a String column; a list payload is joined, never rejected.
  if (Array.isArray(data.loadingSite)) {
    data.loadingSite = data.loadingSite.filter(Boolean).join(', ') || null;
  }
  const before = await prisma.trip.findUnique({ where: { id: req.params.id } });
  // A DECLINED request is CLOSED. No later action may move it back onto the
  // road: a gate departure, a tracking location, a fleet assignment and a
  // scheduling all write a live status, and without this check any one of them
  // turned a declined request back into "In transit" for the customer and for
  // the Transport Manager. The only accepted move away from Stopped is the
  // deliberate reversal — the Transport Manager (or Platform Admin) returning it
  // to the customer as "Requested" to correct.
  if (before && before.status === 'Stopped' && data.status !== undefined && data.status !== 'Stopped') {
    const mayReopen =
      !isPartner &&
      data.status === 'Requested' &&
      ['Transport Manager', 'Platform Admin'].includes(req.user.role);
    if (!mayReopen) {
      return res.status(409).json({
        error:
          'This request was declined and is closed — it cannot be set to "' +
          data.status +
          '". The Transport Manager can return it to the customer to re-raise instead.',
      });
    }
  }
  // GATE_ACTOR_V3 — the server derives WHO is stamping, never the client.
  // Security moving a dispatch to En Route is the Log Out stamp: sign it with
  // the account's own name so the Guard Activity Ledger shows the person.
  const gateActor = (() => {
    const direct = String(req.user?.name || '').trim();
    if (direct) return direct;
    const raw = String(req.user?.roles || req.user?.role || '').trim();
    const first = raw.split(',')[0]?.trim();
    return first ? first.replace(/\b\w/g, (c) => c.toUpperCase()) : 'Security';
  })();
  // RETURN-AUDIT (meeting: "can the back end show which user triggered
  // returns?") — EVERY transition to Completed is stamped by the server with
  // the authenticated account, on any path (the gate window, Tracking's
  // return action, a partner-visible closure). A client-supplied gateInBy no
  // longer decides who the record blames: the token does.
  const completingNow = data.status === 'Completed' && before && before.status !== 'Completed';
  if (completingNow) {
    data.gateInBy = gateActor;
    // RETURN-STAMP-ETA: the same rule the gate account path applies below — a
    // completed run must always carry its own return moment. A Transport
    // Manager (or Tracking) closing a run through the dispatch screen stamped
    // gateInBy but left eta null, so the dispatch history screens showed a
    // return with the name and no date+time (the "Completed but the return
    // went blank" rows the live probe found, 24 Oct 2026).
    if (!String((before as any).eta || data.eta || '').trim()) data.eta = data.eta || autoStamp(new Date());
    const dcAudit =
      data.directCosts && typeof data.directCosts === 'object'
        ? { ...(data.directCosts as any) }
        : before.directCosts && typeof before.directCosts === 'object'
          ? { ...(before.directCosts as any) }
          : {};
    dcAudit.returnedBy = {
      by: gateActor,
      role: req.user?.role || '',
      at: new Date().toISOString(),
      via: 'trip-status-change',
    };
    data.directCosts = dcAudit;
    void notify('Security', 'Return logged outside the gate',
      dispatchRef(before.id) + ' was completed (' + gateActor + ', ' + String(req.user?.role || '') +
      '). If the truck is not physically back, restore it from this dispatch.',
      'warning', 'Transport Manager,Platform Admin,Security',
      { module: 'Gate Security', eventKey: 'gate.remote_return', refId: before.id, refLabel: dispatchRef(before.id), actionRoles: ['Transport Manager'] });
  }
  const isGateAccount = ['Security', 'Gate Security', 'Gate'].includes(String(req.user?.role || ''))
    || /(^|,)(security|gate)(,|$)/i.test(String(req.user?.roles || ''));
  /*
   * ONE-MAN-ONE-DISPATCH (server identity — 1 Nov 2026): the roster row is the
   * man's identity (driverStaffId, server-derived from the roster, never
   * accepted from the wire). When a save CHANGES the driver, that identity is
   * resolved here: if another open dispatch already holds the same staffId the
   * save is refused with the holder named — shared names can no longer borrow
   * another man's dispatch, and a roster-matched man cannot be double-booked.
   * Unrostered names stay unbound (they cannot be told apart, so they are
   * never guarded on identity). A release clears the stale binding.
   */
  const DRIVER_HOLDING = ['Awaiting Approval', 'Approved', 'Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'];
  if (!isPartner && before && data.driverName !== undefined) {
    const newDriver = String(data.driverName ?? '').trim();
    const driverChanged = newDriver.toLowerCase() !== String(before.driverName ?? '').trim().toLowerCase();
    if (driverChanged) {
      if (!newDriver || /^unassigned$|^tbd$/i.test(newDriver)) {
        data.driverStaffId = null; // released — drop the stale binding
      } else {
        // ROW-HINT (2 Nov 2026): six roster names are shared ("Mohammed" ×3),
        // so a name-only lookup would grab an ARBITRARY row's staffId. When the
        // caller carries the roster row its picker chose (driverId), THAT row
        // decides — validated against the roster, so the wire can never stamp
        // an identity the roster does not own, and the row's own name corrects
        // the typed text as the 30 Oct identity rule did. No hint: the name
        // stands (unambiguous names resolve; a shared name binds the row
        // findFirst reaches — the desktop and mobile pickers always send the row).
        const rowHint = String(req.body?.driverId || '').trim();
        const hinted = rowHint
          ? await prisma.driver.findUnique({ where: { id: rowHint }, select: { staffId: true, name: true } })
          : null;
        const roster = hinted || (await prisma.driver.findFirst({
          where: { name: { equals: newDriver, mode: 'insensitive' } },
          select: { staffId: true, name: true },
        }));
        if (roster && roster.name) data.driverName = roster.name;
        if (roster && roster.staffId) {
          const holder = await prisma.trip.findFirst({
            where: { id: { not: before.id }, driverStaffId: roster.staffId, status: { in: DRIVER_HOLDING } },
            orderBy: { updatedAt: 'desc' },
            select: { id: true, status: true, truckReg: true, driverName: true },
          });
          if (holder) {
            return res.status(409).json({
              error: 'Driver ' + roster.name + ' (' + roster.staffId + ') is already on an open dispatch — ' +
                dispatchRef(holder.id) + ' (' + holder.status + (holder.driverName ? ' · ' + holder.driverName : '') + ', ' + String(holder.truckReg || '—') + ').' +
                ' Reassign or close that dispatch before putting this man on another load.',
              conflict: [holder.id],
            });
          }
          data.driverStaffId = roster.staffId;
        } else {
          data.driverStaffId = null;
        }
      }
    }
  }
  if (isGateAccount && before && before.status !== data.status) {
    if (data.status === 'En Route') {
      data.gateOutBy = gateActor;
      // The gate's Log Out is also the readable departure stamp — without it
      // the departure column had only the status word and no date+time.
      if (!String(before.startTime || '').trim()) data.startTime = data.startTime || autoStamp(new Date());
    }
    if (data.status === 'Completed') {
      data.gateInBy = gateActor;
      // The gate's Log In is the return: stamp `eta` if the run never wrote
      // one, so the return column shows the real moment instead of the bare
      // word "Returned".
      if (!String(before.eta || '').trim()) data.eta = data.eta || autoStamp(new Date());
    }
  }
  // ONE-TERRITORY GUARD (Fortune/Adyems, 26 Oct 2026): one truck, one open
  // dispatch — full stop. The legacy auto-flip built SCHEDULED SIBLINGS on its
  // own, and a re-approval could double-book a rig that already carries a load.
  // Any move that schedules a truck in gets checked against the fleet's
  // dispatch truth first: if another open dispatch names the same truck (exact
  // cap/plate tokens, the GATERETURN:V5 doctrine), the scheduling is refused
  // with the blocking dispatch named, and the Transport Manager resolves it —
  // return the old load or reassign — instead of the gate discovering two
  // drivers drawn to the same rig at 06:00.
  if (data.status === 'Scheduled' && before) {
    const ownReg = String(data.truckReg ?? before.truckReg ?? '').trim();
    if (ownReg) {
      const ownKeys = truckKeysOf({ truckReg: ownReg, tailNumber: String(data.tailNumber ?? before.tailNumber ?? '') });
      const openSiblings = await prisma.trip.findMany({
        where: {
          id: { not: before.id },
          status: { in: ['Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] },
        },
        select: { id: true, truckReg: true, driverName: true, status: true, tailNumber: true },
      });
      const clash = openSiblings.filter((t) => truckKeysOf(t).some((k) => ownKeys.includes(k)));
      if (clash.length) {
        const listing = clash
          .map((t) => dispatchRef(t.id) + ' (' + t.status + (t.driverName ? ' · ' + t.driverName : '') + ', ' + String(t.truckReg) + ')')
          .join('; ');
        // SPEAK THE BLOCKING ASSET (Fortune, 29 Oct: "this error is wrong"): a
        // clash on the TAIL reads as "this truck" and sends the TM hunting a
        // truck that is fine — the head is free, the BODY is out on another
        // load. Name which one it is and the way out: the tail goes back via
        // Send Back to Fleet Ops for a re-pick, the truck via closing that
        // dispatch if it is physically home.
        const ownHead = TRUCK_KEY(String(ownReg).split('/')[0] || '');
        const ownTail = TRUCK_KEY(String(data.tailNumber ?? before.tailNumber ?? '') || String(ownReg).split('/')[1] || '');
        const tailClash = clash.some((t) => {
          if (!ownTail || ownTail.length < 4) return false;
          const theirs = [t.tailNumber, String(t.truckReg || '').split('/')[1]].map((v) => TRUCK_KEY(v));
          return theirs.includes(ownTail);
        });
        const headClash = clash.some((t) => ownHead && ownHead.length >= 4 && truckKeysOf(t).includes(ownHead));
        const what = tailClash && !headClash
          ? 'The tail ' + (String(data.tailNumber ?? before.tailNumber ?? '').trim() || String(ownReg).split('/')[1] || '').trim() + ' on this request is already out on an open dispatch'
          : 'This truck already carries an open dispatch';
        const wayOut = tailClash && !headClash
          ? 'Send this request back to Fleet Operations to pick another tail, or close that dispatch if the body is physically back.'
          : 'Send this request back to Fleet Operations for a re-assignment, or close that dispatch if the truck is physically back in the yard.';
        return res.status(409).json({
          error:
            what + ' — ' + listing + '. ' + wayOut,
          conflict: clash.map((t) => t.id),
        });
      }
    }
  }
  // ASSET-BUSY-AT-ASSIGNMENT (Daniel/Fortune, 29 Oct 2026): the one-truck rule
  // was only enforced at FINAL APPROVAL, so Fleet Ops could hang a tail that is
  // already in transit onto a fresh request — and the refusal surfaced a day
  // later on the TM's desk as "Failed to approve", with trucks queued at the
  // gate and nobody able to say why. The yard rule is enforced WHERE the choice
  // is made now: the moment a truck head or tail body is (re)assigned, any open
  // dispatch that already holds that exact head or body refuses the save and
  // names itself. Registry-resolved: only a REAL Truck row blocks a head and
  // only a REAL Tail row blocks a body, so a tail TYPE word ("Flat") or a test
  // string can never freeze an assignment.
  if (!isPartner && before && (data.truckReg !== undefined || data.tailNumber !== undefined)) {
    const newReg = String(data.truckReg ?? before.truckReg ?? '').trim();
    const newTail = String(data.tailNumber ?? before.tailNumber ?? '').trim();
    const regChanged = Boolean(newReg) && newReg !== String(before.truckReg ?? '').trim();
    const tailChanged = Boolean(newTail) && newTail !== String(before.tailNumber ?? '').trim();
    if (regChanged || tailChanged) {
      const regHeadToken = TRUCK_KEY(String(newReg).split('/')[0] || '');
      const regTailToken = TRUCK_KEY(String(newReg).includes('/') ? String(newReg).split('/')[1] : '');
      const tailToken = TRUCK_KEY(newTail);
      const [trucks, tails] = await Promise.all([prisma.truck.findMany(), prisma.tail.findMany()]);
      const headRow = regHeadToken
        ? trucks.find((t) => TRUCK_KEY(t.cabId) === regHeadToken || TRUCK_KEY(t.registration) === regHeadToken)
        : undefined;
      const tailRow = (tailToken || regTailToken)
        ? tails.find((t) => TRUCK_KEY(t.number) === (tailToken || regTailToken))
        : undefined;
      if (headRow || tailRow) {
        const openSiblings = await prisma.trip.findMany({
          where: {
            id: { not: before.id },
            status: { in: ['Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] },
          },
          select: { id: true, truckReg: true, driverName: true, status: true, tailNumber: true },
        });
        const heldKeys = new Set<string>();
        if (headRow) {
          heldKeys.add(TRUCK_KEY(headRow.cabId));
          heldKeys.add(TRUCK_KEY(headRow.registration));
        }
        const tailHeldKey = tailRow ? TRUCK_KEY(tailRow.number) : '';
        const tailHeldBy = (t: any) => {
          if (!tailHeldKey) return false;
          const own = [t.tailNumber, String(t.truckReg || '').split('/')[1]]
            .map((v) => TRUCK_KEY(v))
            .filter(Boolean);
          return own.includes(tailHeldKey);
        };
        const headHeldBy = (t: any) =>
          Boolean(headRow) && truckKeysOf(t).some((k) => heldKeys.has(k));
        const blocking = openSiblings.filter((t) => headHeldBy(t) || tailHeldBy(t));
        if (blocking.length) {
          // Name the asset the open dispatch ACTUALLY holds — when both the head
          // and the tail resolve, the message must blame the held one, not the
          // first that matched the registry.
          const headBlocked = blocking.some((t) => headHeldBy(t));
          const who = headBlocked
            ? 'Truck ' + String(headRow.cabId || headRow.registration) + (headRow.registration ? ' (' + headRow.registration + ')' : '')
            : 'Tail ' + String(tailRow.number);
          const listing = blocking
            .slice(0, 3)
            .map((t) => dispatchRef(t.id) + ' (' + t.status + (t.driverName ? ' · ' + t.driverName : '') + ', ' + String(t.truckReg) + ')')
            .join('; ');
          return res.status(409).json({
            error:
              who + ' is already held by an open dispatch — ' + listing + '. Close or reassign that dispatch first, or pick another ' + (headBlocked ? 'truck' : 'tail') + '. The assignment was not saved.',
            conflict: blocking.map((t) => t.id),
          });
        }
      }
    }
  }
  // SECURITY NO-SHOW OVERRIDE — the gate refuses a truck the TM released when
  // the physical asset/crew is wrong or absent: the dispatch goes to Stopped,
  // the release stamps are cleared, and the TM is told to re-approve.
  if (isGateAccount && data.status === 'Stopped' && before && ['Scheduled', 'En Route', 'Loaded'].includes(before.status)) {
    data.gateOutBy = gateActor;
    data.gateInBy = null;
    data.eta = null;
    void notify('Security', 'Truck Stopped At Gate', `Dispatch ${dispatchRef(before.id)} was stopped at the gate by ${gateActor} (asset/crew problem). The Transport Manager must re-approve before it can leave.`, 'warning', 'Transport Manager,Platform Admin,Fleet Operations', {
      module: 'Gate Security',
      eventKey: 'gate.stopped',
      refId: before.id,
      refLabel: dispatchRef(before.id),
      actionRoles: ['Transport Manager'],
    });
  }
  // SECURITY RETURN-TO-YARD — a truck already on the road that the gate pulls
  // back is stamped as a return by the same account, so the ledger never loses
  // who ended the movement.
  if (isGateAccount && data.status === 'Delayed' && before && ['En Route', 'Loaded'].includes(before.status)) {
    data.gateInBy = gateActor;
  }
  const trip = await prisma.trip.update({ where: { id: req.params.id }, data });
  /*
   * ASSIGNMENT-COUPLES-THE-REGISTRY (server-derived truth, 31 Oct 2026): when
   * a save CHANGES the head, tail or driver on a pre-departure dispatch, the
   * registry rows follow in the same write — the new rig/body claim as
   * Assigned, the new driver goes On Trip, and whatever the dispatch RELEASED
   * (a re-assignment's previous rig/body/driver) goes back on the board only
   * if no other open dispatch still holds it. Before this, the coupling lived
   * in the calling client's bookkeeping (claimAssets), so an API caller — or
   * one failed best-effort fetch — left the register lying: trucks "Assigned"
   * to nothing, bodies stranded Out of Yard, the exact stranded rows the
   * audits kept finding. Never runs once the truck is moving or home — the
   * departure and return couplings own those words.
   */
  try {
    const assignmentChanged =
      before &&
      (['truckReg', 'tailNumber', 'driverName'] as const).some(
        (k) =>
          data[k] !== undefined &&
          String(data[k] ?? '').trim() !== String((before as any)[k] ?? '').trim(),
      );
    const PRE_DEPARTURE = ['Requested', 'Awaiting Approval', 'Approved', 'Approved for Dispatch', 'Scheduled'];
    if (assignmentChanged && PRE_DEPARTURE.includes(String(trip.status))) {
      const HOLDING_STATUSES = [...PRE_DEPARTURE, 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'];
      const openOthers = await prisma.trip.findMany({
        where: { id: { not: trip.id }, status: { in: HOLDING_STATUSES } },
        select: { truckReg: true, tailNumber: true, driverName: true },
      });
      const heldByOther = (tokv: string) =>
        Boolean(tokv) && openOthers.some((o) => truckKeysOf(o).includes(tokv));
      const heldByName = (name: string) =>
        Boolean(name) &&
        openOthers.some((o) => String(o.driverName || '').trim().toLowerCase() === name.toLowerCase());

      // RELEASE what this dispatch let go — the previous rig, body and driver.
      const oldHead = TRUCK_KEY(String(before.truckReg || '').split('/')[0] || '');
      const oldTail = TRUCK_KEY(String(before.tailNumber || '') || String(before.truckReg || '').split('/')[1] || '');
      const oldDriver = String(before.driverName || '').trim();
      if (oldHead && !heldByOther(oldHead)) {
        const rows = await prisma.truck.findMany();
        for (const row of rows) {
          if ((TRUCK_KEY(row.cabId) === oldHead || TRUCK_KEY(row.registration) === oldHead) && String(row.status) === 'Assigned') {
            await prisma.truck.update({ where: { id: row.id }, data: { status: 'Available' } });
          }
        }
      }
      if (oldTail && !heldByOther(oldTail)) {
        const rows = await prisma.tail.findMany();
        for (const row of rows) {
          if (TRUCK_KEY(row.number) === oldTail && String(row.status) === 'Assigned') {
            await prisma.tail.update({ where: { id: row.id }, data: { status: 'Available' } });
          }
        }
      }
      if (oldDriver && !/^unassigned$|^tbd$/i.test(oldDriver) && !heldByName(oldDriver)) {
        await prisma.driver.updateMany({
          where: { name: oldDriver, status: 'On Trip' },
          data: { status: 'Active' },
        });
      }

      // CLAIM what this dispatch now holds — the new rig, body and driver.
      const newHead = TRUCK_KEY(String(trip.truckReg || '').split('/')[0] || '');
      const newTail = TRUCK_KEY(String(trip.tailNumber || '') || String(trip.truckReg || '').split('/')[1] || '');
      const newDriver = String(trip.driverName || '').trim();
      if (newHead) {
        const rows = await prisma.truck.findMany();
        for (const row of rows) {
          if ((TRUCK_KEY(row.cabId) === newHead || TRUCK_KEY(row.registration) === newHead) && String(row.status) === 'Available') {
            await prisma.truck.update({ where: { id: row.id }, data: { status: 'Assigned' } });
          }
        }
      }
      if (newTail) {
        const rows = await prisma.tail.findMany();
        for (const row of rows) {
          if (TRUCK_KEY(row.number) === newTail && String(row.status) === 'Available') {
            await prisma.tail.update({ where: { id: row.id }, data: { status: 'Assigned' } });
          }
        }
      }
      if (newDriver && !/^unassigned$|^tbd$/i.test(newDriver)) {
        await prisma.driver.updateMany({
          where: { name: newDriver, status: { in: ['Available', 'Active'] } },
          data: { status: 'On Trip' },
        });
      }
    }
  } catch (e: any) {
    console.error('[assignment-couple] failed:', e?.message || e);
  }
  /*
   * THE RETURN STAMP FREES THE DRIVER (return-frees-driver).
   *
   * A dispatch that came back must not leave its driver committed: availability
   * is derived from the LIVE dispatch list, so a Completed trip with the man
   * still marked 'On Trip' is a driver the fleet desk can never offer again —
   * which is exactly how men ended up stranded. The client closes the trip and
   * the truck; the driver is released HERE, in the same write that records the
   * return, so no half-finished return can strand anyone.
   */
  /* A MOVEMENT MOVES THE TRUCK. Leaving the gate puts it out of the yard; a
     * logged return sends it to engineering. Nobody types this again. */
    // lifecycle-coupling-v2: the yard follows the TRANSITION, not the fields the
    // client happened to send — the server derives gate stamps for gate accounts,
    // so keying on raw.* left those trucks 'Available' while dispatched.
    const movingHome = String(trip.status) === 'Completed';
    const movingOut =
      ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'].includes(String(trip.status));
    if (movingHome) {
      void coupleTruckRegistry(trip, 'home');
      // The TAIL rode in with the truck — it follows the head home to Check Up
      // in the same transition, so no return can strand a body out of yard.
      void coupleTailRegistry(trip, 'home');
    } else if (movingOut) {
      void coupleTruckRegistry(trip, 'out');
      void coupleTailRegistry(trip, 'out');
      // DEPARTURE-DISPATCHES-THE-DRIVER (Fortune, 31 Oct 2026): the gate logs
      // the truck out — the man riding it goes On Trip in the SAME write, on
      // every surface, not only where the client remembered to ask. The gate
      // book path already did this (gateCycleDriverOnTrip); the trip-level
      // departure does it here now, so "dispatch the truck and then dispatch
      // the driver" is one motion the server guarantees.
      const outDriver = String(trip.driverName || '').trim();
      if (outDriver && !/^unassigned$|^tbd$/i.test(outDriver)) {
        void prisma.driver
          .updateMany({
            where: { name: outDriver, status: { in: ['Available', 'Active'] } },
            data: { status: 'On Trip' },
          })
          .catch((e: any) => console.error('departure could not claim the driver:', e?.message || e));
      }
    }
    // lifecycle-coupling-v2: a COMPLETED dispatch frees its driver — full stop.
  // The old check demanded gateInBy in the request body, which a tracking-leg
  // completion never carries, stranding the man as 'On Trip' with no load.
  if (String(trip.status) === 'Completed' && before && before.status !== 'Completed' && trip.driverName) {
    try {
      // FREE-THE-BOUND-MAN-FIRST (2 Nov 2026): the trip's own driverStaffId is
      // the man who rode it — every assignment path stamps it and roster
      // staffIds are unique. Six roster names are shared ("Mohammed" ×3), so a
      // plain name-free releases ALL rows under the word and flips a namesake
      // off his own live dispatch's On Trip. A trip with NO binding falls back
      // to the name — and only when exactly one roster row carries it.
      const boundSid = String((trip as any).driverStaffId || '').trim();
      const freedWhere = boundSid
        ? { staffId: boundSid, status: { in: ['On Trip', 'Active'] } }
        : (await prisma.driver.count({ where: { name: trip.driverName } })) === 1
          ? { name: trip.driverName, status: { in: ['On Trip', 'Active'] } }
          : null;
      if (freedWhere) {
        await prisma.driver.updateMany({ where: freedWhere, data: { status: 'Active' } });
      }
    } catch (e: any) {
      console.error('return could not free the driver:', e?.message || e);
    }
  }
  // Stamp first dispatch (final TM approval -> Scheduled) for the Date Dispatched column.
  if (trip.status === 'Scheduled' && !trip.dispatchedAt) {
    const stamped = await prisma.trip.update({ where: { id: trip.id }, data: { dispatchedAt: new Date() } });
    trip.dispatchedAt = stamped.dispatchedAt;
  }
  // First TM approval = "Seen" for the partner; stamp it for the timeline.
  if (trip.status === 'Approved' && !trip.approvedAt) {
    const stamped = await prisma.trip.update({ where: { id: trip.id }, data: { approvedAt: new Date() } });
    trip.approvedAt = stamped.approvedAt;
  }
  /*
   * SUPERSEDE-ON-DEPARTURE (the permanent fix, 29 Oct 2026): a rig cannot be on
   * two loads. The moment the gate logs a truck OUT — this dispatch moves to En
   * Route — any OLDER open moving dispatch naming the same head or tail is
   * provably already over: the yard just physically sent that rig out again on
   * this one. Those stale rows are what blocked approvals with "this truck
   * already carries an open dispatch" for days while the desk waited on a human
   * to close them. They close themselves here — status Completed, the departing
   * stamp as the end of the run, an honest note on the record, a System row in
   * the audit trail and a notice to the Transport Manager. The registry is NOT
   * sent home (the rig is out on the new load — the departure's own coupling
   * already said so), and drivers are left to the duty-sync, which frees anyone
   * the live dispatch list no longer holds.
   */
  // NO-AUTO-CLOSE:N2 (4 Nov 2026) — a departure never closes ANOTHER dispatch.
  // The older run naming the same head/tail is reported to the Transport
  // Manager to close by hand. ALLOW_AUTO_SUPERSEDE=1 restores the self-close.
  if (process.env.ALLOW_AUTO_SUPERSEDE !== '1' && String(trip.status) === 'En Route' && before && before.status !== 'En Route') {
    try {
      const depKeys = truckKeysOf(trip);
      if (depKeys.length) {
        const older = await prisma.trip.findMany({
          where: { id: { not: trip.id }, status: { in: ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] } },
        });
        for (const o of older) {
          if (!(new Date(o.createdAt).getTime() < new Date(trip.createdAt).getTime() && truckKeysOf(o).some((k) => depKeys.includes(k)))) continue;
          void notify('Transport Manager', 'Same rig on two open dispatches',
            dispatchRef(trip.id) + ' just left the gate with ' + String(trip.truckReg || '—') + ', which ' + dispatchRef(o.id) +
            ' still names as on the road. Nothing was closed automatically — close ' + dispatchRef(o.id) + ' if that run is over.',
            'warning', 'Transport Manager,Platform Admin,Fleet Operations',
            { module: 'Dispatch', eventKey: 'dispatch.rig_conflict', refId: o.id, refLabel: dispatchRef(o.id), actionRoles: ['Transport Manager'] });
        }
      }
    } catch (e: any) {
      console.error('[supersede] warn failed:', e?.message || e);
    }
  }
  if (process.env.ALLOW_AUTO_SUPERSEDE === '1' && String(trip.status) === 'En Route' && before && before.status !== 'En Route') {
    try {
      const depKeys = truckKeysOf(trip);
      if (depKeys.length) {
        const older = await prisma.trip.findMany({
          where: {
            id: { not: trip.id },
            status: { in: ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] },
          },
        });
        const superseded = older.filter(
          (o) =>
            // Date objects compare by moment — String(Date) drops milliseconds
            // and two trips created in the same second compared EQUAL, skipping
            // the supersede (found live: the 7a95c/a950e pair, 10ms apart).
            new Date(o.createdAt).getTime() < new Date(trip.createdAt).getTime() &&
            truckKeysOf(o).some((k) => depKeys.includes(k)),
        );
        for (const o of superseded) {
          const dc = o.directCosts && typeof o.directCosts === 'object' ? { ...(o.directCosts as any) } : {};
          dc.returnedBy = {
            by: gateActor || 'S.1 Petroline',
            role: req.user?.role || '',
            at: new Date().toISOString(),
            confirmed: true,
            note: 'Superseded: the yard dispatched the same rig on ' + dispatchRef(trip.id) +
              ' — this run was already over. Closed automatically; the registry was left as the new departure set it.',
          };
          await prisma.trip.update({
            where: { id: o.id },
            data: {
              status: 'Completed',
              eta: o.eta || autoStamp(new Date()),
              directCosts: dc,
            },
          });
          void sysTrail(
            'Dispatch',
            'System Closed',
            dispatchRef(o.id) + ' (' + String(o.truckReg || '—') + ') superseded by ' + dispatchRef(trip.id) +
              ' — the gate logged the same head/tail out on the newer load, so the older run was closed.',
          );
          void notify('Transport Manager', 'Stale dispatch closed',
            dispatchRef(o.id) + ' (' + String(o.truckReg || '—') + ') named a rig the gate just dispatched on ' +
            dispatchRef(trip.id) + ' — it was closed automatically. Restore it from this notice if that is wrong.',
            'warning', 'Transport Manager,Platform Admin,Fleet Operations', {
              module: 'Dispatch', eventKey: 'dispatch.superseded', refId: o.id, refLabel: dispatchRef(o.id),
              actionRoles: ['Transport Manager'],
            });
        }
        if (superseded.length) {
          console.log('[supersede] departure of ' + dispatchRef(trip.id) + ' closed ' + superseded.length + ' older dispatch(es) naming the same rig.');
        }
      }
    } catch (e: any) {
      console.error('[supersede] failed:', e?.message || e);
    }
  }
  // Fleet Ops assignment (driver/truck written) — stamp the first assignment.
  const assignmentWritten =
    raw.driverName !== undefined || raw.truckReg !== undefined || raw.tailNumber !== undefined;
  if (assignmentWritten && !trip.assignedAt && trip.status !== 'Requested' && trip.status !== 'Draft') {
    const stamped = await prisma.trip.update({ where: { id: trip.id }, data: { assignedAt: new Date() } });
    trip.assignedAt = stamped.assignedAt;
  }
  const notice = TRIP_STATUS_NOTICES[trip.status];
  // `module` and `action` travel WITH the catalogue entry, so the module that
  // owns the transition is named rather than guessed from the wording.
  const noticeMeta = notice as any;
  if (notice && before && before.status !== trip.status) {
    // Partner notices are additionally tagged with THIS trip's company
    // (Partner:<Company>) so each partner only sees its own cargo alerts.
    const audience = notice.audience.includes('Partner') && trip.customer
      ? notice.audience + ',Partner:' + trip.customer
      : notice.audience;
    void notify(notice.category, notice.title, notice.body(trip), notice.severity, audience, {
      module: noticeMeta.module,
      eventKey: 'dispatch.' + String(trip.status).toLowerCase(),
      refId: trip.id,
      refLabel: dispatchRef(trip.id),
      // The catalogue names its roles `actionRoles`; reading `action` here handed
      // notify() an empty array every time, so no dispatch notice was ever an
      // actionable task (actionRequired stayed false and the Approve affordance
      // never appeared). Read what the catalogue actually sets.
      actionRoles: noticeMeta.actionRoles ?? noticeMeta.action ?? [],
    });
  }
  res.json(trip);
});

app.delete('/api/trips/:id', authenticate, async (req: any, res) => {
  const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
  if (!trip) return res.status(404).json({ error: 'Trip not found' });
  const isPartner = req.user.role === 'Customer Portals (External)';
  if (isPartner) {
    // A PARTNER WITHDRAWS; IT DOES NOT ERASE (owner word, 17 Nov 2026). The row
    // used to be deleted outright, so the Transport Manager's list simply lost
    // the request with no trace of who pulled it. It now stays, marked "Deleted
    // by Partner", and only while the ask is still un-approved — once the TM has
    // approved it, the partner may not delete it either (he returns it instead).
    const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
    if (!samePartnerCompany(trip.customer, partnerName)) {
      return res.status(403).json({ error: 'You can only withdraw requests raised by your own company.' });
    }
    // A PARTNER MAY PULL AN ORDER UNTIL A TRUCK IS ON IT (Fortune, 20 Nov 2026,
    // on Saba's order): the hold used to end at the Transport Manager's first
    // read, so an acknowledged request with no vehicle yet could only be
    // cancelled by staff. Seen requests are now the partner's to withdraw too —
    // but the moment Fleet Ops assigns a truck or a driver the request belongs
    // to the yard, and only the TM can cancel it.
    // A DECLINED one can always be cleared off their list: already closed, not
    // an approval being undone.
    const status = String(trip.status);
    if (!['Requested', 'Draft', 'Approved', 'Approved for Dispatch', 'Awaiting Approval', 'Stopped'].includes(status)) {
      return res.status(403).json({
        error: 'This request is already on the road — ask the Transport Manager to cancel it.',
      });
    }
    // A fresh request is written with truckReg/driverName = 'Unassigned', so a
    // placeholder is an empty slot — not an assignment. Trip has no headId
    // column; the crew lives in these three fields.
    const placeholder = (v: any) => !v || /^(unassigned|tbd)$/i.test(String(v).trim());
    const crewed = Boolean(trip.driverId) ||
      !placeholder(trip.truckReg) || !placeholder(trip.driverName);
    if (status !== 'Stopped' && crewed) {
      return res.status(403).json({
        error: 'A truck or driver is already assigned to this request — ask the Transport Manager to cancel it.',
      });
    }
    const withdrawn = await prisma.trip.update({
      where: { id: trip.id },
      data: {
        status: 'Deleted by Partner',
        partnerNote: trip.partnerNote ? trip.partnerNote : null,
      },
    });
    // The Transport Manager hears it, so a request that disappears from the
    // partner's desk is a visible withdrawal on his, never a missing row.
    try {
      await notify('Partners', 'Request withdrawn by partner',
        dispatchRef(trip.id) + ' • ' + (trip.customer || 'Partner') + ' withdrew ' +
          (trip.cargo || 'the request') + (trip.dropoff ? ' to ' + trip.dropoff : '') +
          ' before a truck was assigned.',
        'info', 'Transport Manager,Fleet Operations,Platform Admin',
        { module: 'Partners', eventKey: 'partner.request_withdrawn', refId: trip.id, refLabel: dispatchRef(trip.id) });
    } catch (_) { /* the withdrawal stands even if the alert fails */ }
    res.json(withdrawn);
    return;
  }
  if (req.user.role !== 'Platform Admin') {
    return res.status(403).json({ error: 'Forbidden: Insufficient privileges' });
  }
  await prisma.trip.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

// --- EXPENSES ---
app.get('/api/expenses', authenticate, async (_req, res) => {
  res.json(await prisma.expense.findMany({ orderBy: { createdAt: 'desc' } }));
});
app.post('/api/expenses', authenticate, authorize('Transport Manager', 'Platform Admin', 'Accounts', 'Fleet Operations', 'HR'), async (req, res) => {
  // Whitelist the Expense columns the board actually edits. Straying client
  // fields used to 500 the write, and `amount` arrived as text half the time.
  const ALLOWED_EXPENSE_FIELDS = ['requester', 'department', 'type', 'category', 'amount', 'description', 'status'];
  const data: any = {};
  for (const key of ALLOWED_EXPENSE_FIELDS) if (req.body?.[key] !== undefined) data[key] = req.body[key];
  const amount = Number(data.amount);
  if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: 'amount must be a non-negative number' });
  data.amount = amount;
  res.json(await prisma.expense.create({ data }));
});
app.patch('/api/expenses/:id', authenticate, authorize('Transport Manager', 'Platform Admin', 'Accounts', 'Fleet Operations', 'HR'), async (req, res) => {
  const existing = await prisma.expense.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: 'Expense not found' });
  const ALLOWED_EXPENSE_FIELDS = ['requester', 'department', 'type', 'category', 'amount', 'description', 'status'];
  const data: any = {};
  for (const key of ALLOWED_EXPENSE_FIELDS) if (req.body?.[key] !== undefined) data[key] = req.body[key];
  if (data.amount !== undefined) {
    const amount = Number(data.amount);
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: 'amount must be a non-negative number' });
    data.amount = amount;
  }
  res.json(await prisma.expense.update({ where: { id: req.params.id }, data }));
});

// --- WORK ORDERS ---
app.get('/api/work-orders', authenticate, async (_req, res) => {
  res.json(await prisma.workOrder.findMany({ orderBy: { createdAt: 'desc' } }));
});
app.post('/api/work-orders', authenticate, authorize('Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager', 'Platform Admin', 'Transport Manager', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  // Validate before writing: `truckReg` is the record's identity (the fleet
  // audit matches it against the registry) and an empty defect produced a job
  // no workshop could act on.
  const truckReg = String(req.body?.truckReg || '').trim();
  const defect = String(req.body?.defect || '').trim();
  if (!truckReg) return res.status(400).json({ error: 'Name the truck this job is for.' });
  if (!defect) return res.status(400).json({ error: 'Log the defect the workshop must fix.' });
  const ALLOWED_WO_FIELDS = ['truckReg', 'defect', 'category', 'priority', 'mechanic', 'reportedBy', 'cost', 'notes', 'status', 'severity', 'inspectedBy', 'startedAt', 'estimatedReadyAt', 'completedAt', 'odometer', 'diagnosis', 'actionTaken', 'qaSignedOff', 'qaBy', 'qaAt'];
  const data: any = {};
  for (const key of ALLOWED_WO_FIELDS) if (req.body?.[key] !== undefined) data[key] = req.body[key];
  res.json(await prisma.workOrder.create({ data }));
});
/**
 * TWO CONTROLS ON ONE RECORD, NOT ONE CONTROL DUPLICATED.
 *
 * The repair and the truck's availability are different decisions owned by
 * different desks, even though both land on the same work order and the same
 * truck row:
 *
 *   "the repair is finished"  → the DEPARTMENT (workshop + its managers).
 *   "the truck may go out"    → the TRANSPORT MANAGER (fleet availability).
 *
 * Maintenance closing a repair never puts a truck back on the road by itself;
 * it hands the truck over. The TM releases it, and his release is the only
 * thing that writes Available.
 */
const ENGINEERING_REPAIR_DONE_ROLES = [
  'Engineering',
  'Engineering & Maintenance',
  'Engineering and Maintenance',
  'Head of Engineering',
  'Engineering Manager',
  'Platform Admin',
];
/** Writing a truck/tail back to Available is the fleet side's act, not the workshop's. */
const ENGINEERING_RELEASE_ROLES = [
  // The workshop frees its own trucks through "Make Available" — that is the one
  // button on a grounded truck, for the floor and for the Head alike.
  'Engineering',
  'Engineering & Maintenance',
  'Engineering and Maintenance',
  'Head of Engineering',
  'Engineering Manager',
  'Transport Manager',
  'Platform Admin',
  'Fleet Operations',
  'Fleet Field Ops',
  'Fleet Field Operations',
];

app.patch('/api/work-orders/:id', authenticate, authorize('Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager', 'Platform Admin', 'Transport Manager', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  // Same whitelist as create — an unknown field in an update payload must
  // correct the job, not kill the save with a Prisma 500.
  const ALLOWED_WO_FIELDS = ['truckReg', 'defect', 'category', 'priority', 'mechanic', 'reportedBy', 'cost', 'notes', 'status', 'severity', 'inspectedBy', 'startedAt', 'estimatedReadyAt', 'completedAt', 'odometer', 'diagnosis', 'actionTaken', 'qaSignedOff', 'qaBy', 'qaAt'];
  if (req.body?.cost !== undefined && (!Number.isFinite(Number(req.body.cost)) || Number(req.body.cost) < 0)) {
    return res.status(400).json({ error: 'cost must be a non-negative number' });
  }
  if (req.body?.status !== undefined && !["Reported", "Diagnosing", "Awaiting Parts", "Repairing", "Testing", "Completed", "Cancelled"].includes(String(req.body.status))) {
    return res.status(400).json({ error: 'Unknown work-order status: ' + String(req.body.status) });
  }
  const data: any = {};
  if (req.body?.status === 'Completed' && !req.body?.completedAt) data.completedAt = new Date();
  /**
   * THE QA SIGN-OFF, WRITTEN BY THE SERVER.
   *
   * A repair that closes carries the name of whoever signed it and the moment
   * they did - the last line of the maintenance log. A Transport Manager
   * override is not a repair verdict, so it does not stamp one.
   */
  if (req.body?.status === 'Completed') {
    // THE WORKSHOP'S SIGNATURE, whoever pressed the button. "Make Available"
    // frees the truck and closes the repair in one act, with or without parts
    // behind it — so a forced release by the floor still carries its QA line.
    // The Transport Manager's own override is not a repair verdict and does not.
    const stampHeld: string[] = Array.isArray((req.user as any).roles)
      ? (req.user as any).roles
      : [req.user.role];
    const signedByWorkshop = stampHeld.some((r) => ENGINEERING_REPAIR_DONE_ROLES.includes(r));
    if (signedByWorkshop) {
      data.qaSignedOff = true;
      data.qaBy = actingUser(req);
      data.qaAt = new Date();
    }
  }
  for (const key of ALLOWED_WO_FIELDS) if (req.body?.[key] !== undefined) data[key] = req.body[key];

  /**
   * THE SIGN-OFF GATE.
   *
   * "Ready to Go" is the Head of Engineering saying the repair is finished and
   * the parts are on the truck. A part still in the chain (his desk, the TM's,
   * the store's, or a delivery not yet received) means the repair is not
   * finished, whatever the button said — so the refusal lives here, where every
   * client meets it, not only on one card.
   *
   * The one way past it is the Transport Manager's override: an operational
   * call that the truck earns money now and the parts wait. That defers the
   * requisitions instead of quietly dropping them, so the workshop knows what
   * still has to go on at the next yard visit.
   */
  if (req.body?.status === 'Completed') {
    const held: string[] = Array.isArray((req.user as any).roles) ? (req.user as any).roles : [req.user.role];
    const mayOverride =
      held.includes('Transport Manager') ||
      held.includes('Platform Admin') ||
      // The floor frees the truck; the parts do not disappear — they are put to
      // the Transport Manager for approval through Procurement.
      held.some((r) => ENGINEERING_REPAIR_DONE_ROLES.includes(r));
    /**
     * MAINTENANCE DOES NOT RELEASE A TRUCK.
     *
     * Closing a job is "Ready to Go" — the repair is finished, the parts are on
     * and the truck may leave the workshop. The workshop/Engineering seat
     * finishes the repair and hands the truck over; the signature that frees it
     * is the Head of Engineering's. His own account used to be on the list that
     * let Engineering close a job, so a maintainer could put a truck back on the
     * road without anyone deciding it was safe. Refused here, before the parts
     * gate, for every client. The Transport Manager's recorded override still
     * closes a job — it is an operational call with a reason on the record, not
     * a repair verdict.
     */
    const mayCloseRepair = held.some((r) => ENGINEERING_REPAIR_DONE_ROLES.includes(r));
    const overrideRequested = mayOverride && req.body?.force === true;
    if (!mayCloseRepair && !overrideRequested) {
      return res.status(403).json({
        // The workshop (and its managers) close the repair. Keeping the fleet
        // side out of it is the point: closing a job is the department's work,
        // and releasing the truck is the Transport Manager's, with a recorded
        // override when parts are being deferred.
        error: 'Only the workshop closes a repair. The Transport Manager releases the truck — an override must defer the outstanding parts with a reason.',
      });
    }
    const wo = await prisma.workOrder.findUnique({ where: { id: req.params.id } });
    /** Set only when a recorded override actually deferred parts — that IS the TM's way through. */
    let overrode = false;
    const outstanding = wo
      ? await prisma.inventoryRequisition.findMany({
          where: {
            truckReg: wo.truckReg,
            // Pending is the pre-HOE status older tickets still carry: a part
            // nobody has acted on is no less outstanding.
            status: { in: ['Pending', 'Awaiting HOE Review', 'Awaiting Admin Approval', 'Awaiting Pickup', 'Awaiting Procurement', 'Released'] },
          },
        })
      : [];
    if (outstanding.length > 0) {
      const reason = String(req.body?.overrideReason || '').trim();
      if (!mayOverride || req.body?.force !== true) {
        return res.status(409).json({
          error: `${outstanding.length} part${outstanding.length === 1 ? '' : 's'} still outstanding on ${wo?.truckReg}: ` +
            outstanding.map((r: any) => r.part).join(', '),
          outstanding: outstanding.map((r: any) => r.part),
        });
      }
      if (!reason) return res.status(400).json({ error: 'An override needs a reason on the record.' });
      // THE PARTS DO NOT VANISH WITH THE TRUCK. They stay in the chain: raised
      // for the Transport Manager's approval, so Procurement is told what the
      // workshop still needs while the truck earns.
      await prisma.inventoryRequisition.updateMany({
        where: { id: { in: outstanding.map((r: any) => r.id) } },
        data: {
          status: 'Awaiting Admin Approval',
          decisionNote: `${req.user?.name || 'The workshop'} freed the truck ahead of these parts — ${reason}`,
        },
      });
      await notify(
        'Inventory',
        'Parts needed for a released truck',
        `${outstanding.map((r: any) => r.part).join(', ')} on ${wo?.truckReg}: the workshop freed the truck and sent these to the Transport Manager for approval.`,
        'warning',
        'Procurement,Head of Inventory,Transport Manager,Engineering',
        {
          module: 'Inventory',
          eventKey: 'inventory.parts_after_release',
          refId: outstanding[0]?.requestGroup || outstanding[0]?.id,
          refLabel: wo?.truckReg,
          actionRoles: ['Transport Manager', 'Procurement'],
        },
      );
      const stamp = `Truck freed ahead of ${outstanding.length} part${outstanding.length === 1 ? '' : 's'} (${outstanding.map((r: any) => r.part).join(', ')} sent to Procurement for the Transport Manager): ${reason}`;
      data.notes = [wo?.notes, stamp].filter(Boolean).join('\n');
      overrode = true;
    }
    // Past the parts gate and still without the signature: the Transport Manager
    // asked to force a clean repair. There is nothing to defer, so there is no
    // override to record — that is the Head of Engineering's call alone.
    if (!mayCloseRepair && !overrode) {
      return res.status(403).json({
        error: 'Nothing is outstanding to override — maintenance closes the repair; the Transport Manager releases the truck.',
      });
    }
  }

  res.json(await prisma.workOrder.update({ where: { id: req.params.id }, data }));
});
// Incorrect records (e.g. sent back) can be removed entirely — Engineering /
// TM only, so the workshop board keeps its audit trail by default.
app.delete('/api/work-orders/:id', authenticate, authorize('Engineering', 'Platform Admin', 'Transport Manager'), async (req, res) => {
  await prisma.workOrder.delete({ where: { id: req.params.id } });
  res.json({ ok: true });
});

/**
 * The check-up verdict, exactly as the approved design inspects it.
 *
 * No issues  → the truck returns to Available (and any open job closes).
 * Issues     → the truck goes Under Maintenance, a work order carries the
 *               defect + severity + inspector, and any listed spare parts land
 *               on the Head of Engineering's desk as one grouped request.
 */
/** The seats that are maintenance personnel — the roster must name only these. */
const ENGINEERING_STAFF_ROLES = [
  'Engineering',
  'Engineering & Maintenance',
  'Engineering and Maintenance',
  'Head of Engineering',
  'Engineering Manager',
];
app.get('/api/engineering/technicians', authenticate, async (req: any, res) => {
  try {
    const users = await prisma.user.findMany({
      where: {
        status: 'Active',
        // EXACT SEATS, NOT A SUBSTRING. `roles contains 'Engin'` matched any
        // account whose roles string mentioned Engineering — including an
        // all-roles test login that carried every department at once — and
        // printed it in Maintenance Personnel as if it were an engineer.
        OR: [
          { role: { in: ENGINEERING_STAFF_ROLES } },
          ...ENGINEERING_STAFF_ROLES.map((r) => ({ roles: { contains: r } })),
        ],
      },
      select: { name: true },
      orderBy: { name: 'asc' },
    });
    res.json(users.map((u: any) => u.name).filter(Boolean));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/*
 * Inspecting a returning truck is the DEPARTMENT's SHOP FLOOR work: the workshop
 * and the yard crew walk it, and the Engineering Manager signs a check-up. The
 * Head of Engineering oversees the workshop — he does not inspect trucks, so he
 * is not on this list and his portal does not carry a Check-up Queue. The
 * Transport Manager used to be on this list, which is why his board offered an
 * Inspect button on all 43 returning trucks; oversight reads the verdict, it
 * does not produce one.
 */
// HOE-RUNS-CHECKUP: the Head of Engineering runs check-ups and closes repairs too.
app.post('/api/engineering/inspections', authenticate, authorize('Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager', 'Platform Admin', 'Fleet Field Ops', 'Fleet Field Operations'), async (req: any, res) => {
  const headId = String(req.body?.headId || '').trim() || null;
  const tailId = String(req.body?.tailId || '').trim() || null;
  const truckReg = String(req.body?.truckReg || '').trim();
  const result = String(req.body?.result || '').trim();
  const defect = String(req.body?.defect || '').trim();
  const severity = String(req.body?.severity || '').trim();
  const inspectedBy = String(req.body?.inspectedBy || req.user?.name || '').trim();
  // ASSIGN-ENGINEER: a defect is rarely one pair of hands, so the dialog sends a
  // crew — each engineer with the work they own. `mechanic` is the field every
  // surface already prints, so the crew lands there as "Name — work; Name — work"
  // and a single-name payload (older clients) still stores exactly as before.
  const rawCrew = Array.isArray(req.body?.assignments) ? req.body.assignments : [];
  const crew = rawCrew
    .map((a: any) => ({ name: String(a?.name || '').trim(), task: String(a?.task || '').trim() }))
    .filter((a: { name: string }) => a.name);
  const assignedTo = crew.length
    ? crew
        .map((a: { name: string; task: string }) => (a.task ? `${a.name} — ${a.task}` : a.name))
        .join('; ')
    : String(req.body?.assignedTo || '').trim();
  // EXTERNAL-LABOUR: work an outside workshop does on THIS truck. The charge
  // becomes the work order's `cost` — the line Accounts books as External
  // Labour against the truck's plate — so the money is always tied to one
  // truck instead of floating free of the fleet.
  const rawExternal =
    req.body?.externalLabour && typeof req.body.externalLabour === 'object'
      ? req.body.externalLabour
      : {};
  const externalWorkshop = String(rawExternal.workshop || '').trim();
  const externalCost = Number(rawExternal.cost ?? 0);
  if (!Number.isFinite(externalCost) || externalCost < 0) {
    return res.status(400).json({ error: 'The external labour cost must be a non-negative number.' });
  }
  const parts = Array.isArray(req.body?.parts) ? req.body.parts : [];
  if (!headId && !tailId) return res.status(400).json({ error: 'Choose the truck that was inspected.' });
  if (!['no-issues', 'issues'].includes(result)) return res.status(400).json({ error: 'result must be no-issues or issues.' });
  if (result === 'issues' && !defect) return res.status(400).json({ error: 'Log the defect that was found.' });
  try {
    const by = actingUser(req);
    if (result === 'no-issues') {
      if (headId) await prisma.truck.updateMany({ where: { id: headId }, data: { status: 'Available' } });
      if (tailId) await prisma.tail.updateMany({ where: { id: tailId }, data: { status: 'Available' } });
      const open = await prisma.workOrder.findMany({ where: { truckReg, status: { notIn: ['Completed', 'Cancelled'] } }, orderBy: { createdAt: 'desc' }, take: 1 });
      if (open.length) {
        await prisma.workOrder.update({ where: { id: open[0].id }, data: { status: 'Completed', completedAt: new Date(), inspectedBy: inspectedBy || by } });
      }
      await notify('Engineering', 'Check-up passed — truck available', `${truckReg} passed inspection by ${inspectedBy || by} and is back to Available.`, 'success', 'Engineering,Fleet Operations,Transport Manager,Platform Admin', { module: 'Engineering', eventKey: 'engineering.checkup_passed', refLabel: truckReg });
      return res.json({ ok: true, result, truckReg });
    }
    if (headId) await prisma.truck.updateMany({ where: { id: headId }, data: { status: 'Maintenance' } });
    if (tailId) await prisma.tail.updateMany({ where: { id: tailId }, data: { status: 'Maintenance' } });
    const job = await prisma.workOrder.create({
      data: {
        truckReg,
        defect,
        category: 'General',
        priority: severity === 'Critical (Grounded)' ? 'Critical' : severity.startsWith('Major') ? 'High' : 'Medium',
        mechanic: assignedTo || '',
        reportedBy: inspectedBy || by,
        cost: externalCost,
        notes: `Check-up: ${defect}${
          externalCost > 0
            ? ` · External labour: ${externalWorkshop || 'outside workshop'} (₦${Math.round(externalCost).toLocaleString('en-NG')})`
            : ''
        }`,
        status: 'Reported',
        severity: severity || null,
        inspectedBy: inspectedBy || by,
        // The odometer read at the check-up, when the workshop noted it.
        odometer:
          Number.isFinite(Number(req.body?.odometer)) && Number(req.body?.odometer) > 0
            ? Math.trunc(Number(req.body.odometer))
            : null,
      },
    });
    let group: string | null = null;
    const validParts = parts.filter((p: any) => String(p?.part || '').trim() && Math.trunc(Number(p?.quantity)) > 0);
    if (validParts.length) {
      group = 'EG-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      for (const p of validParts) {
        await prisma.inventoryRequisition.create({
          data: {
            workOrder: job.id,
            truckReg,
            mechanic: inspectedBy || by,
            part: String(p.part).trim(),
            itemId: String(p.itemId || '') || null,
            quantity: Math.trunc(Number(p.quantity)),
            reason: defect,
            unitCost: Number(p.unitCost) || 0,
            // Parts found at a check-up walk the same chain as any other
            // request: raised by maintenance, decided by the Head of
            // Engineering, authorized by the Transport Manager.
            status: 'Awaiting HOE Review',
            requestGroup: group,
            description: defect,
            targetType: tailId && !headId ? 'Truck Tail' : 'Truck Head',
          },
        });
      }
    }
    const crewLine = crew.length
      ? ` Assigned to ${crew.map((a: { name: string }) => a.name).join(', ')}.`
      : '';
    const externalLine =
      externalCost > 0
        ? ` External labour ₦${Math.round(externalCost).toLocaleString('en-NG')}${
            externalWorkshop ? ` (${externalWorkshop})` : ''
          } booked to ${truckReg}.`
        : '';
    await notify('Engineering', 'Defect logged — truck under maintenance', `${truckReg}: ${defect} (${severity || 'severity not set'}) — inspected by ${inspectedBy || by}.${crewLine}${externalLine}${group ? ` Parts ${group} awaiting HOE review.` : ''}`, 'warning', 'Engineering,Transport Manager,Platform Admin', { module: 'Engineering', eventKey: 'engineering.defect_logged', refId: job.id, refLabel: truckReg });
    res.status(201).json({ ok: true, result, job, group });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// --- GATE ---
// ---- Gate backfill: record trucks that left BEFORE the app went live ------
//
// Security ran the yard on paper until Tuesday. A truck already on the road
// has no dispatch to stamp, so its return could never be logged and it sat
// 'out of yard' forever. One endpoint, Security-only: it files a minimal
// dispatch marked En Route (the departure it never got), so the return flow —
// Log Return → Completed, tail to Check Up, driver freed — works unchanged.
app.post('/api/gate/backfill', authenticate, authorize('Security', 'Platform Admin', 'Transport Manager'), async (req: any, res) => {
  const plate = String(req.body?.plate || '').trim();
  if (!plate) return res.status(400).json({ error: 'plate (cap number or registration) is required' });
  const driverName = String(req.body?.driverName || '').trim() || 'Unassigned (pre-app trip)';
  const head = String(req.body?.head || '').trim();
  const tailNumber = String(req.body?.tailNumber || '').trim() || null;
  const tailType = String(req.body?.tailType || '').trim() || null;
  const note = String(req.body?.note || '').trim();
  const consignee = String(req.body?.customer || '').trim() || 'Pre-app dispatch';
  const when = req.body?.leftAt ? new Date(req.body.leftAt) : new Date();
  const stamp = isNaN(when.getTime())
    ? new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : when.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  try {
    const trip = await prisma.trip.create({
      data: {
        driverName,
        truckReg: head ? (plate.toUpperCase().startsWith(head.toUpperCase() + ' (') ? plate : head + ' (' + plate + ')') : plate,
        tailNumber,
        tailType,
        pickup: 'Yard',
        dropoff: String(req.body?.dropoff || '').trim() || note || 'Pre-app movement (backfilled)',
        customerConsignee: consignee,
        customer: String(req.body?.customer || '').trim() || null,
        cargo: 'Backfilled — departed before go-live',
        status: 'En Route',
        startTime: stamp,
        gateOutBy: (req.user?.name || 'Security') + ' (backfill)',
      },
    });
    res.json({ ok: true, tripId: trip.id, reference: dispatchRef(trip.id) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- The yard keeps itself true -------------------------------------------
//
// A truck's movement state is not an opinion someone types; it follows the
// dispatch. These helpers match a truck's own numbers (cap, plate) against the
// ones a dispatch carries — Trip.truckReg holds them TOGETHER, as
// "P062 (GGE98YK)", which is why matching is by containment rather than equality.
const TRUCK_KEY = (v: any) => String(v || '').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();

function truckKeysOf(trip: any): string[] {
  // "P062 (GGE98YK)" is TWO keys, not one combined: the cap AND the plate, and
  // either must match EXACTLY (GATERETURN:V5). A string match against the join
  // ("P062GGE98YK".includes(key)) is how one truck's plate closed other
  // trucks' dispatches. So the field is split into its whole tokens; the
  // joined key is kept as well — under EQUALITY only, never containment.
  const out = new Set<string>();
  for (const v of [trip?.truckReg, trip?.tailNumber]) {
    const whole = TRUCK_KEY(v);
    if (whole.length > 3) out.add(whole);
    // SEGMENT-KEYS (1 Nov 2026): the registry rows key on the STRIPPED WHOLE
    // field (TRUCK_KEY of the entire plate or tail as typed), so a hyphenated
    // plate "E2E-PLATE-91" lives there as E2EPLATE91 — while this function's
    // sub-tokens only ever produced E2E / PLATE / 91, and the coupling could
    // never meet the row it owned (the truck stayed Assigned through its own
    // departure). Each '/'-segment's stripped whole joins the set: the same
    // key the row carries, under the same exact-equality rule.
    for (const segment of String(v || '').split('/')) {
      const sk = TRUCK_KEY(segment);
      if (sk && sk.length > 3) out.add(sk);
    }
    for (const token of String(v || '').split(/[^0-9a-zA-Z]+/)) {
      const k = TRUCK_KEY(token);
      // TOKEN:FLOOR-4 (29 Oct 2026, the "wrong error" ticket): identity in this
      // fleet is never shorter than four characters — caps are P0xx, tails
      // B0xx, plates longer. A 3-char fragment is a hyphen artifact ("ABC" out
      // of TEST-ABC-123 and ABC-GRA-67 alike) and under exact equality it
      // made two DIFFERENT trucks clash on approval. Four or more, or not at all.
      if (k && k.length > 3) out.add(k);
    }
  }
  return Array.from(out);
}

function truckMatches(truck: any, keys: string[]): boolean {
  const own = [TRUCK_KEY(truck?.registration), TRUCK_KEY(truck?.cabId)].filter((k) => k.length > 3);
  // TRUCKMATCH:V2 (29 Oct 2026) — EXACT token equality only. The bidirectional
  // containment arm ("k.includes(o) || o.includes(k)") is how cap and plate
  // families moved each other: key "P062" contains "P06" and "B1001"
  // contains "B100", so stamping one dispatch could drag a NEIGHBOUR truck
  // to Out of Yard or Check Up. truckKeysOf() already hands in the whole
  // tokens (cap and plate split apart), so equality is all that is needed —
  // the same rule the gate return and the gate book now run.
  return own.some((o) => keys.includes(o));
}

/**
 * Move the trucks a dispatch names to the state the movement implies.
 * "out" = it has left the yard; "home" = it has come back to engineering.
 * Engineering's own verdicts (Maintenance, Accident) are never overwritten by
 * a movement; everything else follows the yard.
 */
async function coupleTruckRegistry(trip: any, movement: 'out' | 'home'): Promise<number> {
  try {
    const keys = truckKeysOf(trip);
    if (!keys.length) return 0;
    const trucks = await prisma.truck.findMany();
    const named = trucks.filter((t) => truckMatches(t, keys));
    let moved = 0;
    for (const truck of named) {
      const current = String(truck.status || '');
      if (movement === 'out') {
        if (current === 'Out of Yard') continue;
        await prisma.truck.update({ where: { id: truck.id }, data: { status: 'Out of Yard' } });
        moved += 1;
      } else {
        if (current === 'Check Up' || current === 'Maintenance' || current === 'Accident') continue;
        await prisma.truck.update({ where: { id: truck.id }, data: { status: 'Check Up' } });
        moved += 1;
      }
    }
    return moved;
  } catch (e: any) {
    console.error('[yard] couple failed:', e?.message || e);
    return 0;
  }
}

/**
 * RETURN-COUPLES-TAIL — the tail rode out with the truck, so the tail follows
 * the truck's movement too. "home" = the body came back with the head: it
 * goes to Check Up beside the head, never left 'Assigned'/'Out of Yard' to a
 * completed run. Engineering's own verdicts (Maintenance, Accident) are never
 * overwritten. Every return path funnels through here (trip completion and
 * the truck-level gate return), so no return can strand a body out of yard.
 */
async function coupleTailRegistry(trip: any, movement: 'out' | 'home'): Promise<number> {
  try {
    const code = String(trip.tailNumber || (String(trip.truckReg || '').split('/')[1] || '')).trim();
    const key = TRUCK_KEY(code);
    if (!key || key.length < 3) return 0;
    const tails = await prisma.tail.findMany();
    const tail = tails.find((t) => TRUCK_KEY(t.number) === key);
    if (!tail) return 0;
    const current = String(tail.status || '');
    if (movement === 'out') {
      if (current === 'Out of Yard') return 0;
      await prisma.tail.update({ where: { id: tail.id }, data: { status: 'Out of Yard' } });
    } else {
      if (current === 'Check Up' || current === 'Maintenance' || current === 'Accident') return 0;
      await prisma.tail.update({ where: { id: tail.id }, data: { status: 'Check Up' } });
    }
    return 1;
  } catch (e: any) {
    console.error('[yard] tail couple failed:', e?.message || e);
    return 0;
  }
}

// ---- A truck comes home, dispatch or not -----------------------------------
app.post('/api/gate/return', authenticate, authorize('Security', 'Platform Admin', 'Transport Manager'), async (req: any, res) => {
  const raw = String(req.body?.truck || req.body?.plate || '').trim();
  if (!raw) return res.status(400).json({ error: 'truck (cap number or plate) is required' });
  // CONFIRM-RETURN: the meeting's "someone triggers return while the truck is
  // still outside" — a server flag forces the client to have put the operator
  // through an explicit confirmation step. One careless click can no longer
  // close dispatches, strand a driver in transit and send wrong assets to Check Up.
  if (!req.body?.confirmed) {
    return res.status(428).json({ error: 'Confirm the truck is physically back in the yard before logging the return (send confirmed: true).' });
  }
  // RETURN-ACTOR-V2: the stamp IS the authenticated account — not a name the
  // client typed. "Which user triggered this return?" is answered from the
  // row's own gateInBy / directCosts.returnedBy, readable on every dispatch it closed.
  const actor = req.user?.name || req.user?.email || 'Security';
  const stamp = new Date().toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  try {
    const key = TRUCK_KEY(raw);
    const SAFE_MIN_KEY = 4;
    // GATERETURN:V3 (B4): a combined stamp "GGE95YK / B055" is split into its
    // whole tokens, and a fragment shorter than four characters is REFUSED — a
    // 2-3 char text is a substring of half the fleet's plates and tails, and
    // matching on it closed whole families of dispatches in one request. One
    // return closes one truck's trips, exactly.
    const tokens = raw.split(/[\s/]+/).map((v) => TRUCK_KEY(v)).filter((k) => k.length >= SAFE_MIN_KEY);
    if (key.length < SAFE_MIN_KEY) {
      return res.status(400).json({ error: 'That input is too short to match a truck safely — type the full cap number or plate.' });
    }
    const trucks = await prisma.truck.findMany();
    const ownKeys = (t: any) => [TRUCK_KEY(t.registration), TRUCK_KEY(t.cabId)].filter((k: string) => k.length >= SAFE_MIN_KEY);
    const truck = trucks.find((t) => [...tokens, key].some((m) => ownKeys(t).includes(m))) || null;
    // GATERETURN:V4 — match on the RESOLVED truck, not only the typed text. A
    // guard who logs "071" names the cap number; the dispatch's truckReg may
    // carry the plate ("GGE95YK / B055") or vice versa, and the typed-token
    // match above then finds nothing and the returned truck stayed "in transit"
    // with its driver held. Once the register row is known, its own two keys
    // (registration + cabId) describe the truck completely — match those too.
    const matchKeys = truck ? [...tokens, key, ...ownKeys(truck)] : [...tokens, key];

    // Any dispatch still naming this truck is over — the truck is at the gate.
    // RETURN-ONLY-MOVING (Fortune/Adyems, 26 Oct 2026): a SCHEDULED trip never
    // left the yard — a plate typed at the gate completed unstarted dispatches
    // and handed trucks to Diesel without the fuel ever being drawn (the
    // ticketed "auto-returns" at 10:39). Only a dispatch the gate itself sent
    // out (En Route and beyond) can be closed by a return; a Scheduled trip is
    // called back or reassigned, never Completed from here.
    const open = await prisma.trip.findMany({
      where: {
        status: { in: ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] },
      },
    });
    // GATERETURN:V5 (Fortune/Adyems, 26 Oct 2026) — EXACT match ONLY. The old
    // containment arm ("k.includes(m)" for 4+ char keys) is what made a plate
    // typed at the gate close OTHER trucks' dispatches: plate families share
    // long prefixes (GGE102/GGE107, B1001/B1006). A return closes the
    // dispatches THIS truck row (cap + plate, both resolved above) owns —
    // nothing else.
    const stillOpen = open.filter((t) => {
      const keys = truckKeysOf(t);
      return keys.some((k) => matchKeys.includes(k));
    });
    if (stillOpen.length > 3) {
      // FLEET-GUARD (B4): several open dispatches on the SAME truck are
      // expected (re-baked siblings), but matching most of the fleet is a bug.
      return res.status(409).json({ error: stillOpen.length + ' dispatches matched "' + raw + '" — too many to close on one return. Type the exact cap number or plate.' });
    }
    // OPEN-BOOK-BUSY (Daniel, 27 Oct 2026) — gate-book rule carried to the
    // truck endpoint: a truck still BOOKED on an open dispatch that this
    // return does NOT close (a Scheduled load waiting on it) is not free to
    // go to engineering. The booking owns the truck's word. Its authority is
    // the same exact token match the closure above runs (GATERETURN:V5).
    const openAny = await prisma.trip.findMany({
      where: { status: { in: ['Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] } },
      select: { id: true, truckReg: true, tailNumber: true },
    });
    const closedIds = new Set(stillOpen.map((t) => String(t.id)));
    const stillBookedTruck = openAny.some(
      (t2) => !closedIds.has(String(t2.id)) && truckKeysOf(t2).some((k) => matchKeys.includes(k)),
    );
    // And the booking's OWN tail: a Scheduled dispatch waiting on a body
    // keeps that body too — the return may not stamp Check Up over a booking.
    const stillBookedTailKeys = new Set<string>();
    for (const t2 of openAny) {
      if (closedIds.has(String(t2.id))) continue;
      for (const v of [t2.tailNumber, String(t2.truckReg || '').split('/')[1]]) {
        const k = TRUCK_KEY(v);
        if (k.length > 3) stillBookedTailKeys.add(k);
      }
    }

    let closed = 0;
    const freed: string[] = [];
    let tailsReleased = 0;
    for (const trip of stillOpen) {
      const dc = trip.directCosts && typeof trip.directCosts === 'object' ? { ...(trip.directCosts as any) } : {};
      // RETURN-AUDIT-TRAIL: who closed it, from where, and whether the truck was
      // still shown out of the yard at that moment — the record the Transport
      // Manager needs when he asks why a driver is standing "in transit".
      dc.returnedBy = {
        by: actor,
        role: req.user?.role || '',
        at: new Date().toISOString(),
        confirmed: true,
        note: closed === 0 && stillOpen.length === 1 ? 'Gate return logged' : `Part of ${stillOpen.length} dispatch(es) closed by this return`,
      };
      await prisma.trip.update({
        where: { id: trip.id },
        data: { status: 'Completed', eta: trip.eta || stamp, gateInBy: trip.gateInBy || actor, directCosts: dc },
      });
      closed += 1;
      // RETURN-COUPLES-TAIL — the TAIL rode in with the truck; it cannot stay
      // 'Assigned'/'Out of Yard' to a completed run while the head stands on
      // Check Up. Same rule the dispatch-level return (completeTripReturn)
      // already applies.
      const tailCode = String(trip.tailNumber || (String(trip.truckReg || '').split('/')[1] || '')).trim();
      if (tailCode) {
        const tk = TRUCK_KEY(tailCode);
        const tails = await prisma.tail.findMany();
        const tailRow = tails.find((t) => TRUCK_KEY(t.number) === tk);
        // STILL-BOOKED-TAIL: a Scheduled dispatch booked on this body keeps it —
        // the return never stamps Check Up over a booking's tail.
        if (tailRow && !stillBookedTailKeys.has(tk) &&
            !['Check Up', 'Maintenance', 'Accident'].includes(String(tailRow.status))) {
          await prisma.tail.update({ where: { id: tailRow.id }, data: { status: 'Check Up' } });
          tailsReleased += 1;
        }
      }
      if (trip.driverName && trip.driverName !== 'Unassigned') {
        // FREE-THE-BOUND-MAN-FIRST: same rule the dispatch-level return runs —
        // the binding frees the man who rode; an unbound trip frees only a
        // UNIQUE name. A shared name freed wholesale is the Mohammed hostage.
        const boundSid = String((trip as any).driverStaffId || '').trim();
        const freedWhere = boundSid
          ? { staffId: boundSid, status: { in: ['On Trip', 'Active'] } }
          : (await prisma.driver.count({ where: { name: trip.driverName } })) === 1
            ? { name: trip.driverName, status: { in: ['On Trip', 'Active'] } }
            : null;
        if (freedWhere) {
          await prisma.driver.updateMany({
            where: freedWhere,
            data: { status: 'Active' },
          });
          freed.push(boundSid || trip.driverName);
        }
      }
    }

    // The truck itself goes to engineering, exactly as a returned truck should.
    if (truck && !['Check Up', 'Maintenance', 'Accident'].includes(String(truck.status))) {
      // RETURN-COUPLES-TAIL (truck level) — the tail the gate was told about (or
      // the one any closed dispatch carried) comes home with the head, even when
      // no open dispatch named it (a legacy truck logged in by plate alone).
      try {
        const tailCandidates = [raw, ...stillOpen.map((t) => String(t.tailNumber || (String(t.truckReg || '').split('/')[1] || '')))]
          .map((v) => TRUCK_KEY(v)).filter((k) => k.length > 2);
        if (tailCandidates.length) {
          const tails = await prisma.tail.findMany();
          // TAIL:EXACT (27 Oct 2026, Daniel) — equality on the whole key only.
          // The old containment both ways ("k.includes(tn) || tn.includes(k)")
          // is exactly what cross-closed plate-sibling families before; a tail
          // is named by its OWN code, never by a prefix of another's.
          for (const tailRow of tails) {
            const tn = TRUCK_KEY(tailRow.number);
            if (tailCandidates.some((k) => k === tn) &&
                !stillBookedTailKeys.has(tn) &&
                !['Check Up', 'Maintenance', 'Accident'].includes(String(tailRow.status))) {
              await prisma.tail.update({ where: { id: tailRow.id }, data: { status: 'Check Up' } });
              tailsReleased += 1;
              break;
            }
          }
        }
      } catch (_) { /* best-effort: the head's return stands */ }
      // OPEN-BOOK-BUSY: a Scheduled booking keeps the truck in its own word —
      // it stays whatever the register said, ready for the load that is
      // waiting on it. Only a FREE truck goes to engineering.
      if (!stillBookedTruck) {
        await prisma.truck.update({ where: { id: truck.id }, data: { status: 'Check Up' } });
      }
    }

    try {
      await notify('Security', 'Truck returned',
        (truck ? truck.cabId + ' (' + truck.registration + ')' : raw) + ' was logged back into the yard by ' + actor +
          (closed ? '. ' + closed + ' open dispatch' + (closed === 1 ? '' : 'es') + ' closed with it.' : '.'),
        'success', 'Transport Manager,Security,Fleet Operations,Engineering',
        { module: 'Gate Security', eventKey: 'gate.truck_returned' });
    } catch (_) { /* the movement stands even if the alert fails */ }

    res.json({
      ok: true,
      // The word the register actually wears at the end of this return: when a
      // Scheduled booking keeps the truck, the response reports THAT, not a
      // Check Up that was never written true.
      truck: truck ? { id: truck.id, capId: truck.cabId, registration: truck.registration, status: stillBookedTruck ? String(truck.status || 'Booked') : 'Check Up' } : null,
      dispatchClosed: closed,
      driversFreed: freed,
      tailsReleased,
      stamp,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- The gate log heals itself (auto-reconcile) ----------------------------
//
// A truck is out if a dispatch says it is moving. If the gate never stamped its
// departure — the pre-go-live fleet, or any movement the gate house was unable
// to write — the stamp is filled in from the dispatch's own dates, and the
// record says so. No one has to notice, remember or type anything.
const AUTO_OPEN_MOVING = ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'];

function autoStamp(value: any): string {
  const date = value ? new Date(value) : new Date();
  const when = isNaN(date.getTime()) ? new Date() : date;
  return when.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function autoReconcileGateDepartures(): Promise<number> {
  // NO-AUTO-CLOSE:N4 (4 Nov 2026): the first movement of a load belongs to
  // Security's Log Out. This never runs unless ALLOW_AUTO_DEPARTURE=1.
  if (process.env.ALLOW_AUTO_DEPARTURE !== '1') return 0;
  try {
    const moving = await prisma.trip.findMany({ where: { status: { in: AUTO_OPEN_MOVING } } });
    let stamped = 0;
    for (const trip of moving) {
      if (String(trip.startTime ?? '').trim()) continue; // already logged by the gate
      const costs = trip.directCosts && typeof trip.directCosts === 'object' ? { ...(trip.directCosts as any) } : {};
      if (costs.autoReconciledDeparture) continue;
      costs.autoReconciledDeparture = true;
      costs.autoReconciledAt = new Date().toISOString();
      await prisma.trip.update({
        where: { id: trip.id },
        data: {
          // The best evidence of when it really left, in that order of trust.
          startTime: autoStamp(trip.dispatchedAt || trip.assignedAt || trip.approvedAt || trip.createdAt),
          gateOutBy: 'Auto-reconciled (departure predates the gate log)',
          directCosts: costs,
        },
      });
      stamped += 1;
    }
    if (stamped) {
      console.log('[gate-reconcile] departure stamped on ' + stamped + ' moving dispatch' + (stamped === 1 ? '' : 'es') + ' that had none.');
    }
    return stamped;
  } catch (e: any) {
    console.error('[gate-reconcile] failed:', e?.message || e);
    return 0;
  }
}

// DISABLED (B5): the self-heal invented departures — and their author — for
// the gate without the gate logging anything. A departure now exists only when
// the gate window, "Return a truck" or the department screens write it with
// their own account stamped on it. POST /api/gate/backfill still covers
// pre-go-live history by hand.
// void autoReconcileGateDepartures();
// setInterval(() => void autoReconcileGateDepartures(), 3 * 60 * 1000);


/*
 * DRIVER-DUTY SYNC (safety net) — the roster follows the live dispatch list
 * unconditionally, so no missed code path can ever strand a man "On Trip"
 * after his truck is home. This is deliberately NOT the old auto-sweep: it
 * never closes a dispatch and never moves a truck or tail — it only corrects
 * a driver's status word when the dispatch list proves he is out of work.
 */
async function syncDriverDuty(): Promise<number> {
  try {
    // DUTY-SYNC-HOLDS-ASSIGNED (31 Oct 2026): the pre-approval states hold a
    // claimed driver too — Fleet Operations assigned him and the TM's final
    // approval is pending. Without these, the sync freed a man ten minutes
    // after his assignment (the On Trip → Active churn the notifications
    // showed all day) while his truck sat assigned in the queue.
    const OPEN_TRIP_STATUSES = ['Awaiting Approval', 'Approved', 'Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed', 'Stopped'];
    const openTrips = await prisma.trip.findMany({
      where: { status: { in: OPEN_TRIP_STATUSES } },
      select: { driverName: true, driverStaffId: true, truckReg: true, tailNumber: true },
    });
    const headKeyOf = (v: any) => {
      const k = TRUCK_KEY(String(v || '').split(/[/\s]+/)[0]);
      return k && k.length >= 3 ? k : null;
    };
    const onTrip = await prisma.driver.findMany({
      where: { status: 'On Trip' },
      select: { id: true, name: true, staffId: true, truckReg: true, truckReg2: true },
    });
    let flipped = 0;
    const freedNames: string[] = [];
    for (const d of onTrip) {
      if (['Suspended', 'Off Duty', 'Deleted'].includes(String(d.status))) continue;
      const nameKey = String(d.name || '').trim().toLowerCase();
      const own = [d.truckReg, d.truckReg2].map((v) => headKeyOf(v)).filter(Boolean);
      const stillOn = openTrips.some((t: any) => {
        // BOUND-DUTY-FIRST (2 Nov 2026): a dispatch bound by staffId can only
        // hold THAT man — a namesake never hangs on another's word.
        const tSid = String((t as any).driverStaffId || '').trim();
        if (tSid && String(d.staffId || '').trim()) return tSid === String(d.staffId).trim();
        if (String(t.driverName || '').trim().toLowerCase() === nameKey) return true;
        const headKey = headKeyOf(String(t.truckReg || '').trim());
        const tailKey = headKeyOf(String(t.tailNumber || '').trim());
        return own.includes(headKey) || own.includes(tailKey);
      });
      if (!stillOn) {
        await prisma.driver.update({ where: { id: d.id }, data: { status: 'Active' } });
        flipped++;
        freedNames.push(String(d.name || '').trim());
      }
    }
    if (flipped) {
      console.log('[driver-duty] freed ' + flipped + ' driver(s) the dispatch list no longer holds.');
      // AUDIT:SYSTEM — the sweep is a server write with no HTTP request, so it
      // records itself here; otherwise duty flips were invisible to the trail.
      void sysTrail(
        'HR',
        'System Freed',
        'Auto duty-sync released ' + flipped + ' driver(s) no longer on an open dispatch: ' + freedNames.join(', ')
      );
    }
    return flipped;
  } catch (e: any) {
    console.error('[driver-duty] sync failed:', e?.message || e);
    return 0;
  }
}
void syncDriverDuty();
setInterval(() => void syncDriverDuty(), 10 * 60 * 1000);

// --- GATERETURN:V4 — RETURNED-TRUCK SWEEP: the rule made PERMANENT ----------
// ONE TRUTH, re-checked every 5 minutes: a truck the gate has sent home (its
// register row is on Check Up) can have NO open dispatch left. Whatever path
// logged the return — the gate log, "Return a truck", a dispatch page, even a
// half-failed write from an older run — anything still open that names that
// truck is closed here with the self-heal stamp on the record, its drivers
// freed and its tail brought home. This is the difference between fixing a
// screen and fixing the system: no missed edge case can ever again leave a
// returned truck showing "in transit" (the P109/071 case, 15 Oct 2026).
//
// GATERETURN:V5 GUARD (21 Oct 2026): "Check Up" is NOT proof by itself —
// engineering also parks healthy trucks there mid-flow, and the yard coupling
// can lag a fresh departure. Closing a truck's dispatches wholesale on a stale
// word made live runs vanish from the Tracking board with no gate action
// anywhere. The distinguishing signal is TRACKING FRESHNESS: a run that is
// genuinely moving has a checkpoint (or a birth) inside the last 12 hours —
// one closed-and-forgotten behind the gate does not. Only dormant dispatches
// are swept; anything with recent tracking activity is left exactly as it is.
async function sweepReturnedTrucks(): Promise<number> {
  try {
    const trucks = await prisma.truck.findMany();
    const homeKeys = new Set<string>();
    for (const t of trucks) {
      if (String(t.status || '') !== 'Check Up') continue;
      for (const v of [t.registration, t.cabId]) {
        const k = TRUCK_KEY(v);
        if (k.length >= 4) homeKeys.add(k);
      }
    }
    if (homeKeys.size === 0) return 0;
    // SWEEP-NEEDS-GATE-RETURN (Daniel, 27 Oct 2026): quiet hours alone were no
    // proof the truck came HOME — a truck that LEFT while reading Check Up
    // kept that word all trip (Departure only moved Active/Available/Assigned
    // out of the yard), and 12 silent hours then closed a genuinely out
    // dispatch. So a sweep may close only on BOTH signals now: the truck
    // reads Check Up AND the gate logged a RETURN stamp for it after the trip
    // set out. Latest Return stamp per truck key wins ('Return' entries only).
    const gateReturns = await prisma.gateEntry.findMany({ where: { type: 'Return' } });
    const homeStampBy = new Map<string, number>();
    for (const ge of gateReturns) {
      const stamp = new Date(ge.timestamp).getTime();
      if (isNaN(stamp)) continue;
      for (const k of String(ge.truckReg || '')
        .split(/[^0-9a-zA-Z]+/)
        .map((v) => TRUCK_KEY(v))
        .filter((k) => k.length > 3)) {
        const cur = homeStampBy.get(k);
        if (!cur || stamp > cur) homeStampBy.set(k, stamp);
      }
    }
    // SWEEP-ONLY-MOVING (Fortune/Adyems, 26 Oct 2026): a Scheduled trip is
    // unstarted work — the sweep used to complete Scheduled dispatches whose
    // truck row happened to sit in Check Up (engineering parks healthy trucks
    // there mid-flow), which is the "truck auto-returned out of Diesel" ticket.
    const open = await prisma.trip.findMany({
      where: { status: { in: ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] } },
    });
    const ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000; // 12 hours of tracked life
    const now = Date.now();
    const doomed = [];
    for (const t of open) {
      if (!truckKeysOf(t).some((k) =>
        Array.from(homeKeys).some((h) => k === h))) continue; // EXACT match — a plate's suffix never owns another truck's load
      // DORMANT-ONLY (V5B, 24 Oct 2026): a dispatch the lifecycle touched
      // inside the window is live work, whatever the registry word says.
      // The born check alone left a hole the front office caught — long
      // raised requests approved and departed TODAY have no checkpoints
      // yet, so the sweep still closed them at one identical timestamp and
      // stamped a fake guard name. updatedAt is the trip's last lifecycle
      // write (re-approval edit, approval, assignment, departure); a
      // record no path has written to in 12 hours is the only kind the
      // sweep may close.
      const born = new Date(t.createdAt || 0).getTime();
      const touched = new Date(t.updatedAt || '').getTime();
      if (!isNaN(born) && now - born < ACTIVE_WINDOW_MS) continue;
      if (!isNaN(touched) && now - touched < ACTIVE_WINDOW_MS) continue;
      const lastCp = await prisma.trackingCheckpoint.findFirst({
        where: { tripId: t.id },
        orderBy: { at: 'desc' },
      });
      if (lastCp) {
        const seen = new Date(lastCp.at).getTime();
        if (!isNaN(seen) && now - seen < ACTIVE_WINDOW_MS) continue;
      }
      // THE GATE'S OWN PROOF (the second half of SWEEP-NEEDS-GATE-RETURN): a
      // Return stamp for this truck AFTER the trip set out. The gate stamps
      // start times in its own en-GB words ("27 Oct 2026, 10:39"), which
      // Date() does not always read — so the parse falls back through the
      // same field formats the yard itself writes. No readable stamp after
      // a readable departure = no proof anyone brought this load home.
      const setOut = (function () {
        for (const v of [t.startTime, t.createdAt]) {
          if (!v) continue;
          const d = new Date(String(v).replace(', ', ' ')).getTime();
          if (!isNaN(d)) return d;
          const dRaw = new Date(v).getTime();
          if (!isNaN(dRaw)) return dRaw;
        }
        return 0;
      })();
      let gateHomeAfterDeparture = false;
      for (const k of truckKeysOf(t)) {
        const home = homeStampBy.get(k);
        if (home !== undefined && (!setOut || home > setOut)) {
          gateHomeAfterDeparture = true;
          break;
        }
      }
      if (!gateHomeAfterDeparture) continue;
      doomed.push(t);
    }
    // NO-AUTO-CLOSE:N1 (4 Nov 2026) — the sweep REPORTS, it never closes.
    // Trucks kept "returning by themselves"; every version of this guard still
    // closed something a person had not. The dispatches it would have closed
    // are sent to the Transport Manager once each, to close by hand if they
    // really are finished. ALLOW_AUTO_RETURN=1 restores the old self-close.
    if (process.env.ALLOW_AUTO_RETURN !== '1') {
      const seen: Set<string> = ((globalThis as any).__noAutoCloseWarned ||= new Set<string>());
      for (const trip of doomed) {
        if (seen.has(trip.id)) continue;
        seen.add(trip.id);
        void notify('Dispatch', 'Dispatch looks finished — close it if so',
          dispatchRef(trip.id) + ' (' + String(trip.truckReg || '—') + (trip.driverName ? ' · ' + trip.driverName : '') +
          ') has had no activity for 12 hours and the gate logged its truck home. It was NOT closed automatically — ' +
          'close it from the dispatch if the run is over.',
          'warning', 'Transport Manager,Platform Admin,Fleet Operations',
          { module: 'Dispatch', eventKey: 'dispatch.dormant_review', refId: trip.id, refLabel: dispatchRef(trip.id), actionRoles: ['Transport Manager'] });
      }
      if (doomed.length) console.log('[return-sweep] report-only: ' + doomed.length + ' dormant dispatch(es) flagged, none closed.');
      return 0;
    }
    let closed = 0;
    for (const trip of doomed) {
      try {
        const dc = trip.directCosts && typeof trip.directCosts === 'object' ? { ...(trip.directCosts as any) } : {};
        dc.returnedBy = {
          by: 'Return self-heal',
          role: 'System',
          at: new Date().toISOString(),
          confirmed: true,
          note: 'Gate already logged this truck home — the open dispatch was closed automatically.',
        };
        await prisma.trip.update({
          where: { id: trip.id },
          data: {
            status: 'Completed',
            eta: trip.eta || autoStamp(new Date()),
            // S.1-PETROLINE-STAMP (24 Oct 2026, owner instruction): the desk stamp
            // is the STATION, never a person — the front office must never read
            // a phantom guard or a confusing system note. The truthful audit
            // stays on the record's directCosts.returnedBy object; the readable
            // stamp reads the desk:
            gateInBy: trip.gateInBy || 'S.1 Petroline',
            directCosts: dc,
          },
        });
        closed += 1;
        // AUDIT:SYSTEM — a self-heal close is a server write with no HTTP
        // request; it records itself here so the trail shows WHO closed a
        // dispatch the human never touched ('System', device 'Server').
        void sysTrail(
          'Dispatch',
          'System Closed',
          (String(trip.driverName || '').trim() || 'unassigned') + ' · ' + (trip.truckReg || '—') + ' · dispatch ' + dispatchRef(trip.id) +
            ' closed by the auto-return sweep (gate return proof + 12h dormant).'
        );
        // The tail rode in with the truck — home to Check Up beside the head.
        const tailCode = String(trip.tailNumber || (String(trip.truckReg || '').split('/')[1] || '')).trim();
        if (tailCode) {
          const tk = TRUCK_KEY(tailCode);
          const tails = await prisma.tail.findMany();
          const tailRow = tails.find((t) => TRUCK_KEY(t.number) === tk);
          if (tailRow && ['Out of Yard', 'Assigned', 'Available'].includes(String(tailRow.status))) {
            await prisma.tail.update({ where: { id: tailRow.id }, data: { status: 'Check Up' } });
            void sysTrail('Fleet', 'System Updated', 'Tail ' + tailCode + ' returned to Check Up by the auto-return sweep after ' + dispatchRef(trip.id) + ' closed.');
          }
        }
      } catch (e: any) {
        console.error('[return-sweep] could not close a stale dispatch:', e?.message || e);
      }
    }
    if (closed) {
      // Free the drivers the sweep just unburdened — but only those the LIVE
      // dispatch list no longer holds anywhere (the same guard every path uses).
      try {
        const remaining = await prisma.trip.findMany({
          where: { status: { in: ['Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed', 'Stopped'] } },
          select: { driverName: true },
        });
        const held = new Set(remaining.map((t: any) => String(t.driverName || '').trim().toLowerCase()).filter(Boolean));
        const names = Array.from(new Set(doomed.map((t: any) => String(t.driverName || '').trim()).filter((n: string) => n && !/^unassigned$/i.test(n))));
        for (const name of names) {
          if (held.has(name.toLowerCase())) continue;
          await prisma.driver.updateMany({
            where: { name, status: { in: ['On Trip', 'Active'] } },
            data: { status: 'Active' },
          });
        }
        void sysTrail('HR', 'System Freed', 'Auto-return sweep released driver(s) back to Active: ' + (names.length ? names.join(', ') : 'none'));
      } catch (e: any) {
        console.error('[return-sweep] driver release failed:', e?.message || e);
      }
      console.log('[return-sweep] closed ' + closed + ' stale dispatch(es) naming a truck already sent home.');
    }
    return closed;
  } catch (e: any) {
    console.error('[return-sweep] failed:', e?.message || e);
    return 0;
  }
}
void sweepReturnedTrucks();
setInterval(() => void sweepReturnedTrucks(), 5 * 60 * 1000);

// --- GATECYCLE:V1:HELPERS ------------------------------------------------------
// The gate's stamps name the truck; the register holds the rest. One matcher
// for both directions: a GateEntry's plate/tail text vs a Trip's truckReg/tail,
// compared by stripped keys ("GML368XX" vs "GML368XX / B1001" must match).
function gatePlateKey(v) {
  return String(v || '').trim().toUpperCase().split(/[\s/]+/)[0] || '';
}
async function gateCycleAssetsOut(truckReg, tailNumber) {
  const norm = (v) => String(v || '').trim().toUpperCase();
  try {
    if (norm(truckReg)) {
      const trucks = await prisma.truck.findMany();
      const truck = trucks.find((t) => norm(t.registration) === norm(truckReg) || norm(t.cabId) === norm(truckReg));
      // DEPARTURE-FOLLOWS-THE-GATE (Daniel, 27 Oct 2026): Departure used to
      // move only Active/Available/Assigned trucks out of the yard, so a
      // truck that rolled off while still reading Check Up kept that word
      // for the whole trip — and the returned-truck sweep, whose rule is
      // "Check Up = home", then closed its dispatch from the wrong end
      // after 12 quiet hours. A gate Departure stamp is the yard's own
      // proof the truck LEFT, and Out of Yard is the word for that;
      // Engineering's harder verdicts (Maintenance, Accident) are still
      // untouched — only the release state follows the gate.
      if (truck && ['Active', 'Available', 'Assigned', 'Check Up'].includes(String(truck.status))) {
        await prisma.truck.update({ where: { id: truck.id }, data: { status: 'Out of Yard' } });
      }
    }
    if (norm(tailNumber)) {
      const tails = await prisma.tail.findMany();
      const tail = tails.find((t) => norm(t.number) === norm(tailNumber));
      if (tail && ['Available', 'Assigned'].includes(String(tail.status))) {
        await prisma.tail.update({ where: { id: tail.id }, data: { status: 'Out of Yard' } });
      }
    }
  } catch (e) {
    console.error('gate cycle (out) bookkeeping failed:', e?.message || e);
  }
}
async function gateCycleDriverOnTrip(driverName) {
  const name = String(driverName || '').trim();
  if (!name || /^unassigned$/i.test(name)) return;
  try {
    await prisma.driver.updateMany({
      where: { name, status: { in: ['Available', 'Active'] } },
      data: { status: 'On Trip' },
    });
  } catch (e) {
    console.error('gate cycle (driver out) failed:', e?.message || e);
  }
}
// --- GATECYCLE:V1:HELPERS:END --------------------------------------------------

app.get('/api/gate', authenticate, async (_req, res) => {
  res.json(await prisma.gateEntry.findMany({ orderBy: { timestamp: 'desc' } }));
});
app.post('/api/gate', authenticate, authorize('Security', 'Gate Security', 'Gate', 'Platform Admin', 'Transport Manager'), async (req: any, res) => {
  // An unvalidated body used to reach Prisma and answer 500 (missing purpose),
  // which reads to the guard as "the gate is broken" with no way forward.
  const body = req.body || {};
  const type = String(body.type || '').trim();
  const truckReg = String(body.truckReg || body.truck || '').trim();
  const driver = String(body.driver || '').trim();
  const purpose = String(body.purpose || '').trim();
  if (!type) return res.status(400).json({ error: 'Say whether this is an Entry or a Departure.' });
  if (!truckReg) return res.status(400).json({ error: 'The truck plate or cap number is required.' });
  if (!driver) return res.status(400).json({ error: 'The driver is required.' });
  const entry = await prisma.gateEntry.create({
    data: {
      type,
      truckReg,
      driver,
      purpose,
      status: String(body.status || 'Logged'),
      ...(body.timestamp ? { timestamp: new Date(body.timestamp) } : {}),
    },
  });
  /*
   * CYCLE END. The gate's Return stamp is the one moment a trip is provably
   * over: the truck is physically back in the yard. Nothing used to read it, so
   * dispatches sat in 'Returning' for ever, the tracking board never let them go,
   * and their drivers stayed committed — invisible to the fleet desk and unable
   * to be handed another truck. Closing it here ends the cycle for the truck,
   * the board and the driver at the same instant.
   */

// --- GATECYCLE:V1:DEPARTURE ----------------------------------------------------
// CYCLE OPEN. The gate's Departure stamp is the moment the truck physically
// left: the trip moves (if the stamp did not already carry it), the ASSET rows
// follow (truck and tail to Out of Yard — what the TM/Fleet availability
// boards read), and the driver goes On Trip. Without this, the boards kept
// saying "in the yard" while the gate had the truck on the road.
if (entry.type === 'Departure' && (entry.truckReg || entry.driver)) {
  try {
    // GATECYCLE:V2 (owner word, 26 Oct 2026) — the gate book is a HUMAN stamp:
    // it moves exactly the truck Security typed, exactly the load it carries.
    // The old matcher ran on substring containment ("GGE10" typed matched
    // GGE102YK AND GGE107YE; B1001 matched B1006's trip) and a driver-name
    // fallback that grabbed ANY open trip naming the man — the last of the
    // "auto-something flipped it" family: a Departure stamped for one truck
    // sent ANOTHER truck's Scheduled load to En Route with no gate log on it.
    // Whole tokens, EXACT equality — the same rule /api/gate/return now runs.
    const stampTokens = new Set(
      String(entry.truckReg || '')
        .split(/[^0-9a-zA-Z]+/)
        .map((v) => TRUCK_KEY(v))
        .filter((k) => k.length > 3),
    );
    const stampDriver = String(entry.driver || '').trim().toUpperCase();
    const OPEN_TRIP_STATUSES = ['Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'];
    const candidates = await prisma.trip.findMany({ where: { status: { in: OPEN_TRIP_STATUSES } } });
    const trip = stampTokens.size
      ? candidates.find((t) => truckKeysOf(t).some((k) => stampTokens.has(k))) || null
      : // The driver-name fallback ONLY when the stamp ran without a readable
        // truck — a guard names the truck first, so a plate in hand must never
        // let a name sweep other trucks' dispatches.
        (candidates.find((t) =>
          Boolean(stampDriver) &&
          String(t.driverName || '').trim().toUpperCase() === stampDriver,
        ) || null);
    if (trip) {
      await prisma.trip.update({
        where: { id: trip.id },
        data: {
          status: 'En Route',
          startTime: trip.startTime || autoStamp(entry.timestamp),

        },
      });
    }
    const tailKey = String(trip?.tailNumber || '').trim() ||
      (String(entry.truckReg || '').includes('/') ? String(entry.truckReg).split('/')[1].trim() : '');
    await gateCycleAssetsOut(entry.truckReg, tailKey);
    await gateCycleDriverOnTrip(entry.driver);
  } catch (e) {
    console.error('gate departure cycle failed:', e?.message || e);
  }
}
// --- GATECYCLE:V1:DEPARTURE:END ------------------------------------------------
  if (entry.type === 'Return' && (entry.truckReg || entry.driver)) {
    try {
      /*
       * The stamp names the TRUCK and the GUARD-READ DRIVER — GateEntry has no
       * trip column. So the open dispatch is found by the plate on the stamp,
       * falling back to the driver's name: the gate reads both off the windscreen,
       * and either is enough to end the cycle that man and machine are on.
       */
      // RETURN-ONLY-MOVING (the rule /api/gate/return got, applied to the gate
      // book too, 26 Oct 2026): a Scheduled trip never left the yard and a
      // Stopped one was DECLINED by the TM — a return stamp completes neither.
      // Only loads the gate itself sent out can be ended here; the Scheduled
      // dispatch is called back or reassigned, never Completed.
      const OPEN_TRIP_STATUSES: string[] = ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'];
      const returnTokens = new Set(
        String(entry.truckReg || '')
          .split(/[^0-9a-zA-Z]+/)
          .map((v) => TRUCK_KEY(v))
          .filter((k) => k.length > 3),
      );
      const driverName = String(entry.driver || '').trim().toUpperCase();
      const openTrips = await prisma.trip.findMany({ where: { status: { in: OPEN_TRIP_STATUSES } } });
      const matches = openTrips.filter((t: any) => {
        if (returnTokens.size && truckKeysOf(t).some((k) => returnTokens.has(k))) return true;
        // Driver-name fallback ONLY when the stamp ran without a readable
        // truck — the guard names the truck first at the barrier, so a plate
        // in hand must never let the name sweep unrelated dispatches in.
        return !returnTokens.size && Boolean(driverName) &&
          String(t.driverName || '').trim().toUpperCase() === driverName;
      });
      const trip = matches[0] || null;
      if (trip) {
        const actor = (req as any).user?.name || (req as any).user?.email || 'Security';
        let lastClosed: any = null;
        for (const mt of matches) {
          lastClosed = await prisma.trip.update({
            where: { id: mt.id },
            // return-stamp-on-gate-return: the return stamp the gate log shows is
            // `eta` — leaving it empty made the board print the bare word
            // "Returned" where every other row shows a real date+time.
            data: { status: 'Completed', eta: mt.eta || autoStamp(entry.timestamp), gateInBy: mt.gateInBy || actor },
          });
        }
        const closed = lastClosed || trip;
        /* THE DRIVERS' CYCLE ENDS WITH THE TRUCK'S. Whoever the closed dispatches
         * named — by exact roster name or by the truck he is registered on (the
         * "UMAR"/"ali"-style fragment names cannot be resolved to one man, his
         * truck can) — goes Active again, unless a sibling dispatch still holds
         * him or HR already decided otherwise: Suspended / Off Duty / Deleted
         * are never quietly overwritten.
         */
        const plateKeyOf = (v: any) => {
          const k = String(v || '').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
          return k.length >= 3 ? k : null;
        };
        const closedNames = new Set(
          matches.map((mt: any) => String(mt.driverName || '').trim().toUpperCase()).filter(Boolean),
        );
        const closedPlates = new Set(
          matches.flatMap((mt: any) => [plateKeyOf(String(mt.truckReg || '').split(/[\s/]+/)[0]), plateKeyOf(mt.tailNumber)]).filter(Boolean),
        );
        const remaining = openTrips.filter((t: any) => !matches.some((m: any) => m.id === t.id));
        const remainingNames = new Set(remaining.map((t: any) => String(t.driverName || '').trim().toUpperCase()).filter(Boolean));
        const remainingPlates = new Set(
          remaining.flatMap((t: any) => [plateKeyOf(String(t.truckReg || '').split(/[\s/]+/)[0]), plateKeyOf(t.tailNumber)]).filter(Boolean),
        );
        const roster = await prisma.driver.findMany({
          select: { id: true, name: true, status: true, truckReg: true, truckReg2: true },
        });
        for (const d of roster) {
          const status = String(d.status || '');
          if (status !== 'On Trip') continue;
          if (['Suspended', 'Off Duty', 'Deleted'].includes(status)) continue;
          const nameKey = String(d.name || '').trim().toUpperCase();
          const dPlates = [plateKeyOf(d.truckReg), plateKeyOf(d.truckReg2)].filter(Boolean);
          const onThisReturn = closedNames.has(nameKey) || dPlates.some((k) => closedPlates.has(k));
          if (!onThisReturn) continue;
          const stillOut = remainingNames.has(nameKey) || dPlates.some((k) => remainingPlates.has(k));
          if (!stillOut) {
            await prisma.driver.update({ where: { id: d.id }, data: { status: 'Active' } });
          }
        }
        // The TRUCK came back with the stamp — take the asset rows off the road
        // too (the availability boards read them): head and tail to Check Up,
        // exactly as the "Return a truck" quick action does.
        try {
          if (returnTokens.size) {
            const trucks = await prisma.truck.findMany();
            // GATERETURN:V5 exactness carried into the book: equality on whole
            // tokens — a prefix never owns another truck's load.
            const truckRow = trucks.find((t) =>
              [t.registration, t.cabId]
                .flatMap((v) => String(v || '').split(/[^0-9a-zA-Z]+/))
                .map((w) => TRUCK_KEY(w))
                .filter((k) => k.length > 2)
                .some((k) => returnTokens.has(k)),
            );
            let truckBusyElsewhere = false;
            if (truckRow) {
              const openTripsForTruck = await prisma.trip.findMany({
                where: { status: { in: ['Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] } },
                select: { id: true, truckReg: true },
              });
              truckBusyElsewhere = openTripsForTruck.some((t2) => t2.id !== closed.id &&
                String(t2.truckReg || '').trim().toUpperCase() === String(truckRow.registration || '').trim().toUpperCase());
            }
            if (truckRow && !truckBusyElsewhere && !['Check Up', 'Maintenance', 'Accident'].includes(String(truckRow.status))) {
              await prisma.truck.update({ where: { id: truckRow.id }, data: { status: 'Check Up' } });
            }
            const tailCode = String(closed.tailNumber || '').trim();
            if (tailCode) {
              const tailRow = await prisma.tail.findUnique({ where: { number: tailCode } });
              if (tailRow && ['Out of Yard', 'Assigned', 'Available'].includes(String(tailRow.status))) {
                await prisma.tail.update({ where: { id: tailRow.id }, data: { status: 'Check Up' } });
              }
            }
          }
        } catch (e2) {
          console.error('gate return asset cycle failed:', e2?.message || e2);
        }
        // RECIPIENT-FIX: "TransportManager" (no space) matches no role — every
        // gate-closed dispatch silently skipped the Transport Manager's bell.
        void notify('Gate Security', 'Dispatch Completed', 'Truck ' + closed.truckReg + ' is back in the yard — dispatch ' + dispatchRef(closed.id) + ' closed and the driver freed.', 'info', 'Transport Manager,Fleet Operations,Security,Tracking', { module: 'Gate Security', eventKey: 'dispatch.completed', refId: closed.id, refLabel: dispatchRef(closed.id) });
      }
    } catch (e: any) {
      // A failed closure must never lose the gate stamp itself.
      console.error('gate return could not close the dispatch:', e?.message || e);
    }
  }
    // The gate logged this itself, so it is a record for everyone else — nobody
    // is being asked to act.
    // partner-gate-notice: tagged like every other notice — the trip's own
    // company (Partner:<Company>) instead of the bare 'Partner' word, so the
    // partner sees its truck's gate departures and returns. Transport Manager
    // regains its space (TransportManager matched nobody).
    // THE GATE ENTRY IS THE RECORD. Security logged it, the gate log holds it,
    // and the trip's own status notice already fires. Re-announcing every
    // departure and return put 250 routine rows in Security's bell. The partner
    // still hears about its own truck, because it has no gate screen to watch.
    const gateTrip = entry.tripId ? await prisma.trip.findUnique({ where: { id: entry.tripId }, select: { customer: true } }).catch(() => null) : null;
    if (gateTrip?.customer) {
      void notify('Security', entry.type === 'Return' ? 'Gate Return Logged' : 'Gate Departure Logged', `Truck ${entry.truckReg} (${entry.driver}) — ${entry.type} logged at the gate.`, 'info', 'Partner:' + gateTrip.customer, { module: 'Gate Security', eventKey: entry.type === 'Return' ? 'gate.return' : 'gate.departure', refId: entry.tripId ?? entry.id, refLabel: entry.truckReg });
    }
  res.json(entry);
});


// --- PARTNER LOADING SITES ---
// Each partner COMPANY keeps its own loading sites. The list used to be global,
// so every partner saw Saba Steel's yards. Stored on the company's own user rows
// ('|'-separated, because a site name may contain a comma) so every account of
// one company shares ONE list — one source of truth, no per-login copies.
const SITE_SEP = '|';
function splitSites(raw) {
  const list = [];
  for (const part of String(raw || '').split(SITE_SEP)) {
    const v = part.trim().replace(/\s+/g, ' ');
    if (v && !list.some((s) => s.toLowerCase() === v.toLowerCase())) list.push(v);
  }
  return list;
}
function joinSites(list) {
  return list.join(SITE_SEP);
}
function siteKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}
async function readPartnerSites(company) {
  if (!company) return [];
  const rows = await prisma.$queryRawUnsafe('SELECT "loadingSites" FROM "User" WHERE "partnerCompanyName" ILIKE $1', company);
  const merged = [];
  for (const row of rows) {
    for (const site of splitSites(row.loadingSites)) {
      if (!merged.some((m) => m.toLowerCase() === site.toLowerCase())) merged.push(site);
    }
  }
  return merged;
}
async function writePartnerSites(company, sites) {
  if (!company) return;
  await prisma.$executeRawUnsafe('UPDATE "User" SET "loadingSites" = $1 WHERE "partnerCompanyName" ILIKE $2', joinSites(sites), company);
}
// partner-site-defaults-patch
/**
 * Loading locations a company starts with.
 *
 *   Petroline — Apapa: ENL, Eco Support, Dangote
 *               Tincan: Port and Cargo, Niger Dock, Joseph Dam
 *               (Kirikiri: none recorded yet)
 */
const DEFAULT_PARTNER_SITES: Record<string, string[]> = {
  petroline: ['ENL', 'Eco Support', 'Dangote', 'Port and Cargo', 'Niger Dock', 'Joseph Dam'],
};

function defaultPartnerSites(company: string | null): string[] {
  const key = String(company || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!key) return [];
  const exact = DEFAULT_PARTNER_SITES[key];
  if (exact) return exact;
  // The form may carry the full legal name ("Petroline Transport Ltd") rather
  // than the short one the list is keyed by — a leading match still applies.
  for (const [name, sites] of Object.entries(DEFAULT_PARTNER_SITES)) {
    if (name.length >= 6 && key.startsWith(name)) return sites;
  }
  return [];
}

/**
 * Give a company its known loading locations — but only when it has none.
 * Returns the list the company now holds, so the caller can report it.
 */
async function seedDefaultPartnerSites(company: string | null): Promise<string[]> {
  const seed = defaultPartnerSites(company);
  if (!company || seed.length === 0) return [];
  const existing = await readPartnerSites(company);
  if (existing.length > 0) return existing;
  await writePartnerSites(company, seed);
  return seed;
}
// partner-site-defaults-patch-end
async function addPartnerSites(company, names) {
  if (!company) return [];
  const sites = await readPartnerSites(company);
  let changed = false;
  for (const name of names) {
    const v = String(name || '').trim().replace(/\s+/g, ' ');
    if (!v) continue;
    if (!sites.some((s) => s.toLowerCase() === v.toLowerCase())) {
      sites.push(v);
      changed = true;
    }
  }
  if (changed) await writePartnerSites(company, sites);
  return sites;
}
/** Whose site list a call is about: a partner's own company, or one a manager names. */
async function resolveSiteCompany(req) {
  const own = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  if (own) return own;
  const held = Array.isArray(req.user.roles) ? req.user.roles : [req.user.role];
  const canCurate = held.some((r) => ['Transport Manager', 'Platform Admin', 'HR'].includes(r));
  if (!canCurate) return null;
  const asked = String(req.query?.company || req.body?.company || '').trim();
  return asked || null;
}

/**
 * Every yard in the company's book — the list an admin picks from when binding
 * a Loading account to its site. Admin only: a loading officer does not get to
 * browse other people's yards.
 */
app.get('/api/loading-sites', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (req, res) => {
  try {
    res.json({ sites: await allLoadingPartnerSites() });
  } catch (err) {
    console.error('GET /api/loading-sites failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/partner-sites', authenticate, async (req, res) => {
  try {
    const company = await resolveSiteCompany(req);
    if (!company) return res.json({ company: null, sites: [] });
    res.json({ company, sites: await readPartnerSites(company) });
  } catch (err) {
    console.error('GET /api/partner-sites failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/partner-sites', authenticate, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
    if (!name) return res.status(400).json({ error: 'A loading site name is required.' });
    const company = await resolveSiteCompany(req);
    if (!company) return res.status(400).json({ error: 'No partner company to attach this loading site to.' });
    const before = await readPartnerSites(company);
    const sites = await addPartnerSites(company, [name]);
    res.json({ company, sites, added: sites.length !== before.length });
  } catch (err) {
    console.error('POST /api/partner-sites failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/partner-sites', authenticate, async (req, res) => {
  try {
    const name = String(req.query?.name || req.body?.name || '').trim();
    const company = await resolveSiteCompany(req);
    if (!company) return res.status(400).json({ error: 'No partner company to update.' });
    const sites = (await readPartnerSites(company)).filter((s) => s.toLowerCase() !== name.toLowerCase());
    await writePartnerSites(company, sites);
    res.json({ company, sites });
  } catch (err) {
    console.error('DELETE /api/partner-sites failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});
// --- THE LOADING SITE'S OWN BOARD (one yard, the trucks coming to it) ---
// A yard's crew — a partner account created as a Loader (Add Partner → Loader),
// or our own Loading department — works ONE loading site. It sees the trucks
// coming there today, tomorrow and later, and the button that says the truck
// is loaded. It is NOT the partner's request list: a loader raises nothing and
// reads no other company's request, only what is due at its own yard.
const LOADING_SITE_ROLES = ['Loading', 'Loading Operations', 'Partner Loader', 'Customer Portals (External)', 'Platform Admin', 'Transport Manager', 'Fleet Operations'];
/** Statuses that still owe a load at the yard. */
const LOADING_WAITING = ['Scheduled', 'En Route', 'Delayed'];
const LOADING_TZ = 'Africa/Lagos';
const lagosDay = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: LOADING_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
function parseLoadingStamp(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const d = new Date(raw.replace(/, /, ' '));
  return Number.isNaN(d.getTime()) ? null : d;
}
/**
 * Is this stamp on the yard's calendar day as `now`?
 *
 * The diesel figures used to answer "today" with the SERVER's midnight
 * (`setHours(0,0,0,0)`), so a UTC box started the day at 01:00 in Lagos and the
 * module, the dashboard and the wall could each count a different day's pours.
 * One rule, the yard's: compare Lagos calendar keys.
 */
const isLagosToday = (value: any, now: Date = new Date()) => {
  if (!value) return false;
  const d = value instanceof Date ? value : new Date(value);
  return !Number.isNaN(d.getTime()) && lagosDay(d) === lagosDay(now);
};
/** The yard's calendar day: an evening arrival is today in Lagos, not UTC's tomorrow. */
function loadingDayOf(value) {
  const d = value instanceof Date ? value : parseLoadingStamp(value);
  return d ? lagosDay(d) : null;
}
function heldRoles(req) {
  // A TOKEN CAN ARRIVE WITH NOTHING IN `roles` — or with it as a string, from an
  // older sign-in. Reading only the array left the seat with no roles at all,
  // which is how the Transport Manager's bell came back empty while the desk
  // had 22 alerts waiting (17 Nov 2026). The single `role` is always carried.
  const raw: any = req?.user?.roles;
  const roles: string[] = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [])
    .map((r: any) => String(r || '').trim())
    .filter(Boolean);
  const single = String(req?.user?.role || '').trim();
  return single && !roles.includes(single) ? [...roles, single] : roles;
}

/**
 * WHO DECIDES A REQUEST — stated ONCE.
 *
 * Procurement kept breaking because this rule was re-typed at every route: a
 * decide-list here, an inline array there, a screen-side condition somewhere
 * else. The copies drifted, so a fix to one left the others deciding.
 *
 * The chain is: a desk RAISES, the Head of Engineering VALIDATES the ask, the
 * Transport Manager AUTHORIZES the spend, the store EXECUTES the handover. Only
 * the authorization step is money, and it is the Transport Manager's (with the
 * Platform Admin as the platform owner). Every authorize/reject route asks this
 * function instead of writing its own list.
 */
const REQUEST_AUTHORIZE_ROLES = ['Transport Manager', 'Platform Admin'];
const canAuthorizeRequest = (req: any) => heldRoles(req).some((r) => REQUEST_AUTHORIZE_ROLES.includes(r));
function isPartnerLoader(req) {
  return heldRoles(req).includes('Partner Loader');
}
/** Every partner's yards — the list a staff Loading account picks its site from. */
async function allLoadingPartnerSites() {
  const rows: any[] = await prisma.$queryRawUnsafe('SELECT "loadingSites" FROM "User" WHERE "loadingSites" IS NOT NULL AND "loadingSites" <> \'\'');
  const merged: string[] = [];
  for (const row of rows) {
    for (const site of splitSites(row.loadingSites)) {
      if (!merged.some((m) => m.toLowerCase() === site.toLowerCase())) merged.push(site);
    }
  }
  return merged;
}
/**
 * The sites this account runs.
 *
 * An account is bound to its own yard. It used to fall back to EVERY partner's
 * yards when nothing was assigned, so a Saba Factory officer saw "Mark as
 * Loaded" on Happy Home too and could stamp a load at a yard he never visited.
 * Now: its own assigned list, else its company's yards (a partner loader), else
 * the single yard its own name names, else nothing at all — never every yard.
 */
async function loadingSitesFor(req) {
  const roles = heldRoles(req);
  const external = roles.includes('Customer Portals (External)');
  const company = external ? ((await partnerCompanyForUser(req.user.id, req.user.email, req.user.role)) || null) : null;
  const rows: any[] = await prisma.$queryRawUnsafe('SELECT "loadingSites" FROM "User" WHERE "id" = $1', String(req.user.id));
  const own = splitSites(rows[0]?.loadingSites);
  if (own.length > 0) return { sites: own, company };
  if (company) return { sites: await readPartnerSites(company), company };
  const guess = ownLoadingSite(req.user, await allLoadingPartnerSites());
  return { sites: guess ? [guess] : [], company };
}
/** The yard named in the request, when it is one this account runs. */
function pickLoadingSite(asked, sites: string[]) {
  const key = siteKey(asked);
  if (!key) return '';
  return sites.find((s) => siteKey(s) === key) || '';
}
/**
 * The yard an account opens on. Its own name first ("ENL" → the ENL account),
 * then the longest site name found inside the account's name or username.
 */
function ownLoadingSite(user, sites: string[]) {
  const names = [user?.name, String(user?.email || '').split('@')[0]].map(siteKey).filter(Boolean);
  if (names.length === 0) return '';
  const exact = sites.find((s) => names.includes(siteKey(s)));
  if (exact) return exact;
  let best = '';
  for (const s of sites) {
    const k = siteKey(s);
    if (k.length >= 3 && names.some((n) => n.includes(k)) && k.length > siteKey(best).length) best = s;
  }
  return best;
}
/** A trip loads at a yard when its loadingSite list (or its pickup) names it. */
function tripLoadsAt(trip, key: string) {
  if (!key) return false;
  const parts = String(trip?.loadingSite || '')
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (trip?.pickup) parts.push(String(trip.pickup));
  return parts.some((p) => siteKey(p) === key);
}
async function driverPhoneBy() {
  const drivers = await prisma.driver.findMany({ select: { name: true, phone: true } });
  return (name) => {
    const k = String(name || '').trim().toLowerCase();
    if (!k) return null;
    const d = drivers.find((x: any) => String(x.name || '').trim().toLowerCase() === k);
    return d?.phone || null;
  };
}
/**
 * The load is on the truck: write the same "Loading" checkpoint POST /api/tracking
 * writes, so Tracking, the Transport Manager and the partner all read one truth.
 * A dispatch Security has not logged out yet is NOT moved by a yard click — the
 * gate owns the departure — but the load is recorded either way.
 */
async function moveLoadedAtSite(trip, site: string, loggedBy?: string) {
  const key = siteKey(site);
  const siblings = await prisma.trackingCheckpoint.findMany({ where: { tripId: trip.id } });
  const already: any = siblings.find((cp: any) => String(cp.leg).trim().toLowerCase() === 'loading' && siteKey(cp.location) === key);
  if (!already)
    await prisma.trackingCheckpoint.create({
      data: { tripId: trip.id, location: site, leg: 'Loading', loggedBy: loggedBy || null },
    });
  const undispatched = String(trip.status || '').trim() === 'Scheduled';
  const next = undispatched ? null : statusFromLeg(trip.status, 'Loading');
  if (!next) return { status: trip.status, statusMoved: false, undispatched };
  await prisma.trip.update({ where: { id: trip.id }, data: { status: next } });
  void coupleTruckRegistry({ ...trip, status: next }, 'out');
  return { status: next, statusMoved: true, undispatched: false };
}
async function loadingPickupsAt(siteKeyValue: string, company: string | null) {
  if (!siteKeyValue) return [];
  const rows: any[] = company
    ? await prisma.$queryRawUnsafe(
        'SELECT * FROM "LoadingPickup" WHERE "siteKey" = $1 AND "company" ILIKE $2 ORDER BY "confirmedAt" DESC LIMIT 200',
        siteKeyValue,
        company,
      )
    : await prisma.$queryRawUnsafe(
        'SELECT * FROM "LoadingPickup" WHERE "siteKey" = $1 ORDER BY "confirmedAt" DESC LIMIT 200',
        siteKeyValue,
      );
  return rows;
}

/** The board: trucks due at THIS yard today / tomorrow / later, and what loaded here. */
app.get('/api/loading-site', authenticate, authorize(...LOADING_SITE_ROLES), async (req, res) => {
  try {
    const { sites, company } = await loadingSitesFor(req);
    if (heldRoles(req).includes('Customer Portals (External)') && !company) {
      return res.status(400).json({ error: 'No partner company for this account.' });
    }
    const loader = isPartnerLoader(req);
    const asked = String(req.query?.site || '').trim();
    // No assigned yard: an empty board, never somebody else's sites.
    const site = pickLoadingSite(asked, sites) || ownLoadingSite(req.user, sites) || sites[0] || '';
    if (!site) {
      return res.json({
        company,
        sites: [],
        site: '',
        needsSite: true,
        loader,
        waiting: [],
        pickedUp: [],
        counts: { waiting: 0, today: 0, tomorrow: 0, upcoming: 0, pickedUp: 0, loadedToday: 0 },
        generatedAt: new Date().toISOString(),
      });
    }
    const key = siteKey(site);
    // Only a requesting partner's own dispatches are cut to its company; a yard
    // loads whoever the fleet sends.
    const ownTrucksOnly = !!company && !loader;

    const trips = await prisma.trip.findMany({
      where: {
        status: { in: LOADING_WAITING },
        ...(ownTrucksOnly ? { customer: { equals: company, mode: 'insensitive' } } : {}),
      },
    });
    const here = trips.filter((t: any) => tripLoadsAt(t, key));
    const pickups = await loadingPickupsAt(key, ownTrucksOnly ? company : null);
    const signedOrDone = new Set(pickups.map((p: any) => String(p.tripId)));
    // Loaded here already through the tracking board (no yard record): not waiting either.
    const checkpoints = here.length
      ? await prisma.trackingCheckpoint.findMany({ where: { tripId: { in: here.map((t: any) => t.id) } } })
      : [];
    const loadedHere = new Set(
      checkpoints
        .filter((c: any) => String(c.leg).trim().toLowerCase() === 'loading' && siteKey(c.location) === key)
        .map((c: any) => String(c.tripId)),
    );

    const now = new Date();
    const today = lagosDay(now);
    const tomorrow = lagosDay(new Date(now.getTime() + 86400000));
    const waiting = here
      .filter((t: any) => !signedOrDone.has(String(t.id)) && !loadedHere.has(String(t.id)) && LOADING_WAITING.includes(String(t.status)))
      .map((t: any) => {
        // Once the gate has stamped the departure the truck is on its way here —
        // due now, however long the road took. Before that, the Transport
        // Manager's planned dispatch date is what the yard plans around, so a
        // truck promised for tomorrow sits in tomorrow's list, not today's.
        const departed = parseLoadingStamp(t.startTime);
        const planned = parseLoadingStamp(t.estimatedDate);
        const sent = departed || planned || parseLoadingStamp(t.createdAt);
        const day = loadingDayOf(departed) || loadingDayOf(planned);
        const bucket = !day || day <= today ? 'today' : day === tomorrow ? 'tomorrow' : 'upcoming';
        return {
          tripId: t.id,
          reference: dispatchRef(t.id),
          status: t.status,
          truckReg: t.truckReg || null,
          tailNumber: t.tailNumber || null,
          tailType: t.tailType || null,
          driverName: t.driverName || null,
          driverPhone: null,
          dropoff: t.dropoff || null,
          customer: t.customer || null,
          scheduledFor: sent ? sent.toISOString() : null,
          day: bucket,
          _sort: sent ? sent.getTime() : 0,
        };
      })
      .sort((a: any, b: any) => a._sort - b._sort)
      .map(({ _sort, ...row }: any) => row);

    const phoneOf = await driverPhoneBy();
    for (const row of waiting) row.driverPhone = phoneOf(row.driverName);
    // LOADING-CAP-LABEL (27 Nov 2026): the yard names a truck head by its cap
    // number, like every other board — "P039 (RJA345XA)", not the bare plate or
    // "plate / tail" (the tail has its own line). Done here so every app version
    // shows it without a client-side truck lookup.
    {
      const capKey = (v: string) => String(v ?? '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      const trucks = await prisma.truck.findMany({ select: { registration: true, cabId: true } });
      const capOf = new Map<string, string>();
      for (const t of trucks) if (t.registration && t.cabId) capOf.set(capKey(t.registration), String(t.cabId).trim());
      const label = (reg: any) => {
        const plate = String(reg ?? '').split('/')[0].trim();
        if (!plate) return reg;
        if (/^\S+\s*\(.+\)$/.test(plate)) return plate;
        const cap = capOf.get(capKey(plate));
        return cap && capKey(cap) !== capKey(plate) ? `${cap} (${plate})` : plate;
      };
      for (const row of waiting as any[]) row.truckReg = label(row.truckReg);
      for (const row of pickups as any[]) row.truckReg = label(row.truckReg);
    }



    const counts = {
      waiting: waiting.length,
      today: waiting.filter((w: any) => w.day === 'today').length,
      tomorrow: waiting.filter((w: any) => w.day === 'tomorrow').length,
      upcoming: waiting.filter((w: any) => w.day === 'upcoming').length,
      pickedUp: pickups.length,
      loadedToday: pickups.filter((p: any) => loadingDayOf(p.confirmedAt) === today).length,
    };
    res.json({
      company,
      sites,
      site,
      loader,
      waiting,
      pickedUp: pickups.map((p: any) => ({ ...p, reference: dispatchRef(p.tripId), signed: !!p.signature })),
      counts,
      generatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('GET /api/loading-site failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

/** One yard record — the receipt behind a row (signature included). */
app.get('/api/loading-site/pickups/:id', authenticate, authorize(...LOADING_SITE_ROLES), async (req, res) => {
  try {
    const rows: any[] = await prisma.$queryRawUnsafe('SELECT * FROM "LoadingPickup" WHERE "id" = $1', String(req.params.id));
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Pickup not found.' });
    const { sites, company } = await loadingSitesFor(req);
    if (heldRoles(req).includes('Customer Portals (External)')) {
      const mine = isPartnerLoader(req)
        ? sites.some((s) => siteKey(s) === row.siteKey)
        : samePartnerCompany(row.company, company);
      if (!mine) return res.status(404).json({ error: 'Pickup not found.' });
    }
    res.json({ ...row, reference: dispatchRef(row.tripId), signed: !!row.signature });
  } catch (err: any) {
    console.error('GET /api/loading-site/pickups/:id failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

/** The truck is loaded — one click at the yard. No signature is needed to move it on. */
app.post('/api/loading-site/loaded', authenticate, authorize(...LOADING_SITE_ROLES), async (req, res) => {
  try {
    const tripId = String(req.body?.tripId || '').trim();
    const site = String(req.body?.site || '').trim().replace(/\s+/g, ' ');
    if (!tripId || !site) return res.status(400).json({ error: 'A dispatch and a loading site are required.' });
    const { sites, company } = await loadingSitesFor(req);
    const key = siteKey(site);
    if (!sites.some((s) => siteKey(s) === key)) {
      return res.status(403).json({ error: 'That is not one of your loading sites.' });
    }
    const trip: any = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) return res.status(404).json({ error: 'Dispatch not found.' });
    if (!tripLoadsAt(trip, key)) return res.status(403).json({ error: 'This dispatch does not load at your site.' });
    if (heldRoles(req).includes('Customer Portals (External)') && !isPartnerLoader(req) && !samePartnerCompany(trip.customer, company)) {
      return res.status(403).json({ error: 'This dispatch belongs to another company.' });
    }
    const existing = await loadingPickupsAt(key, null);
    const already = existing.find((p: any) => String(p.tripId) === tripId);
    if (already) {
      return res.json({ ...already, reference: dispatchRef(tripId), signed: !!already.signature, duplicate: true, status: trip.status, statusMoved: false });
    }
    const phoneOf = await driverPhoneBy();
    const actor = String(req.user?.name || req.user?.email || 'Loading site');
    const inserted: any[] = await prisma.$queryRawUnsafe(
      'INSERT INTO "LoadingPickup" ("id", "tripId", "site", "siteKey", "company", "truckReg", "tailNumber", "driverName", "driverPhone", "signature", "confirmedBy", "confirmedById", "confirmedAt") ' +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, (now() AT TIME ZONE 'UTC')) " +
        'ON CONFLICT ("tripId", "siteKey") DO NOTHING RETURNING *',
      crypto.randomUUID(),
      tripId,
      site,
      key,
      trip.customer || company || null,
      trip.truckReg || null,
      trip.tailNumber || null,
      trip.driverName || null,
      phoneOf(trip.driverName),
      '',
      actor,
      String(req.user.id),
    );
    const row = inserted[0] || (await loadingPickupsAt(key, null)).find((p: any) => String(p.tripId) === tripId);
    const moved = await moveLoadedAtSite(trip, site, actor);
    void notify(
      'Operations',
      'Load Picked Up',
      `${dispatchRef(tripId)}: ${trip.truckReg || 'the truck'} is loaded at ${site}${row?.driverName ? ` — driver ${row.driverName}` : ''}. Marked by ${actor}.`,
      'success',
      `Transport Manager,Fleet Operations,Tracking,Loading${trip.customer ? `,Partner:${trip.customer}` : ''}`,
      { module: 'Loading', eventKey: 'loading.pickup', refId: tripId, refLabel: dispatchRef(tripId) },
    );
    res.status(201).json({ ...row, reference: dispatchRef(tripId), signed: false, duplicate: false, status: moved.status, statusMoved: moved.statusMoved, undispatched: moved.undispatched });
  } catch (err: any) {
    console.error('POST /api/loading-site/loaded failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

/** The driver signs too: the same load, with a receipt attached. */
app.post('/api/loading-site/pickups', authenticate, authorize(...LOADING_SITE_ROLES), async (req, res) => {
  try {
    const tripId = String(req.body?.tripId || '').trim();
    const site = String(req.body?.site || '').trim().replace(/\s+/g, ' ');
    const signature = String(req.body?.signature || '');
    if (!tripId || !site) return res.status(400).json({ error: 'A dispatch and a loading site are required.' });
    if (!/^data:image\//.test(signature)) {
      return res.status(400).json({ error: 'The driver must sign before the pickup is confirmed.' });
    }
    if (signature.length > 400000) {
      return res.status(413).json({ error: 'The signature is too large — clear it and sign again.' });
    }
    const { sites, company } = await loadingSitesFor(req);
    const key = siteKey(site);
    if (!sites.some((s) => siteKey(s) === key)) {
      return res.status(403).json({ error: 'That is not one of your loading sites.' });
    }
    const trip: any = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) return res.status(404).json({ error: 'Dispatch not found.' });
    if (!tripLoadsAt(trip, key)) return res.status(403).json({ error: 'This dispatch does not load at your site.' });
    if (heldRoles(req).includes('Customer Portals (External)') && !isPartnerLoader(req) && !samePartnerCompany(trip.customer, company)) {
      return res.status(403).json({ error: 'This dispatch belongs to another company.' });
    }
    const phoneOf = await driverPhoneBy();
    const driverName = String(req.body?.driverName || trip.driverName || '').trim() || null;
    const driverPhone = String(req.body?.driverPhone || '').trim() || phoneOf(driverName);
    const actor = String(req.user?.name || req.user?.email || 'Loading site');
    // A yard marked loaded on its phone first, then the driver signed: the same
    // row takes the signature — never a second record for one truck at one site.
    const existing = (await loadingPickupsAt(key, null)).find((p: any) => String(p.tripId) === tripId);
    let row = existing;
    if (existing) {
      if (existing.signature) {
        return res.json({ ...existing, reference: dispatchRef(tripId), signed: true, duplicate: true });
      }
      const updated: any[] = await prisma.$queryRawUnsafe(
        'UPDATE "LoadingPickup" SET "signature" = $1, "driverName" = COALESCE($2, "driverName"), "driverPhone" = COALESCE($3, "driverPhone"), "confirmedBy" = $4 WHERE "id" = $5 RETURNING *',
        signature,
        driverName,
        driverPhone,
        actor,
        existing.id,
      );
      row = updated[0] || existing;
    } else {
      const inserted: any[] = await prisma.$queryRawUnsafe(
        'INSERT INTO "LoadingPickup" ("id", "tripId", "site", "siteKey", "company", "truckReg", "tailNumber", "driverName", "driverPhone", "signature", "confirmedBy", "confirmedById", "confirmedAt") ' +
          "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, (now() AT TIME ZONE 'UTC')) " +
          'ON CONFLICT ("tripId", "siteKey") DO NOTHING RETURNING *',
        crypto.randomUUID(),
        tripId,
        site,
        key,
        trip.customer || company || null,
        trip.truckReg || null,
        trip.tailNumber || null,
        driverName,
        driverPhone,
        signature,
        actor,
        String(req.user.id),
      );
      row = inserted[0] || (await loadingPickupsAt(key, null)).find((p: any) => String(p.tripId) === tripId);
    }
    const moved = await moveLoadedAtSite(trip, site, actor);
    void notify(
      'Operations',
      'Load Picked Up',
      `${dispatchRef(tripId)}: ${trip.truckReg || 'the truck'} collected its load at ${site}. Driver ${driverName || '—'} signed; confirmed by ${actor}.`,
      'success',
      `Transport Manager,Fleet Operations,Tracking,Loading${trip.customer ? `,Partner:${trip.customer}` : ''}`,
      { module: 'Loading', eventKey: 'loading.pickup', refId: tripId, refLabel: dispatchRef(tripId) },
    );
    res.status(201).json({ ...row, reference: dispatchRef(tripId), signed: true, duplicate: false, status: moved.status, statusMoved: moved.statusMoved, undispatched: moved.undispatched });
  } catch (err: any) {
    console.error('POST /api/loading-site/pickups failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});
// --- end the loading site's own board ---

// checkpoint-departure-patch
/**
 * The trip status each tracking leg moves a dispatch to, and how far along that
 * is. A leg can only ever push the status FORWARD: a truck that has been logged
 * "In Transit" can never fall back to "Loaded" because someone re-logged an
 * earlier stop.
 */
const LEG_STATUS: Record<string, string> = {
  loading: 'Loaded',
  'in transit': 'En Route',
  'at destination': 'Offloading',
  offloaded: 'Offloading',
  // NO 'return' MAPPING (Fortune/Daniel, 21 Oct 2026): Tracking logging a
  // "Return" checkpoint used to flip the dispatch to Returning — which the
  // gate log reads as the truck already home, so Security lost the track while
  // the truck was still on the road. Tracking now STOPS at Offloading; only
  // Security's gate (or the TM) closes the circle to Completed.
};
const ON_ROAD_RANK: Record<string, number> = {
  Scheduled: 0,
  Loaded: 1,
  'En Route': 2,
  Offloading: 3,
  Returning: 4,
  Completed: 5,
};

/** Advance a dispatch along the road from a logged leg (forward only). */
function statusFromLeg(current: string, leg: string): string | null {
  const target = LEG_STATUS[String(leg || '').trim().toLowerCase()];
  if (!target) return null;
  const from = ON_ROAD_RANK[String(current || '').trim()];
  const to = ON_ROAD_RANK[target];
  if (from === undefined || to === undefined) return null; // not on the road yet
  return to > from ? target : null;
}
// checkpoint-departure-patch-end

// --- TRACKING ---
/*
 * TRACKING:RECENT — the live board feed (1 Nov 2026): every truck the gate has
 * dispatched, with its LAST REAL REPORT — the newest checkpoint the tracking
 * crew logged, or "no report yet" for a load moving silently. Each row carries
 * the age in minutes so the board can flag the trucks that have gone quiet.
 * This is reported truth with timestamps, not status words.
 */
app.get('/api/tracking/recent', authenticate, async (_req, res) => {
  try {
    const open = await prisma.trip.findMany({
      where: { status: { in: ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'] } },
      select: {
        id: true, truckReg: true, driverName: true, status: true,
        startTime: true, updatedAt: true,
      },
      orderBy: { updatedAt: 'desc' },
    });
    const ids = open.map((t) => t.id);
    const cps = ids.length
      ? await prisma.trackingCheckpoint.findMany({ where: { tripId: { in: ids } }, orderBy: { at: 'desc' } })
      : [];
    const latest = new Map<string, { location: string; leg: string; at: Date }>();
    for (const cp of cps) if (!latest.has(cp.tripId)) latest.set(cp.tripId, cp);
    const now = Date.now();
    const rows = open.map((t) => {
      const cp = latest.get(t.id) || null;
      const lastAt = cp ? new Date(cp.at).getTime() : NaN;
      const departure = t.startTime ? new Date(String(t.startTime).replace(', ', ' ')).getTime() : NaN;
      const refMoment = Number.isFinite(lastAt) ? lastAt : departure;
      const ageMinutes = Number.isFinite(refMoment) ? Math.max(0, Math.round((now - refMoment) / 60000)) : null;
      return {
        tripId: t.id,
        reference: dispatchRef(t.id),
        truckReg: t.truckReg || '',
        driverName: t.driverName || '',
        status: t.status,
        last: cp ? { location: cp.location, leg: cp.leg, at: cp.at } : null,
        ageMinutes,
      };
    });
    rows.sort((a, b) => (b.last ? new Date(b.last.at).getTime() : 0) - (a.last ? new Date(a.last.at).getTime() : 0));
    res.json(rows);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/tracking/:tripId', authenticate, async (req: any, res) => {
  // A partner follows ITS OWN dispatch's road — never another company's.
  if (isExternalAccount(req.user)) {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.tripId }, select: { customer: true } });
    const company = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
    if (!trip || !samePartnerCompany(trip.customer, company)) {
      return res.status(404).json({ error: 'Dispatch not found.' });
    }
  }
  const checkpoints = await prisma.trackingCheckpoint.findMany({
    where: { tripId: req.params.tripId },
    orderBy: { at: 'desc' }
  });
  res.json(checkpoints);
});

app.post('/api/tracking', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Security', 'Tracking', 'Loading', 'Partner Loader'), async (req, res) => {
  const { tripId, location, leg } = req.body;
  if (!tripId || !location || !leg) return res.status(400).json({ error: 'Missing required fields' });
  // LOADER-CHECKPOINT: a Partner Loader confirms collection at its own site —
  // the Loading leg only. Every other leg stays with the staff roles above.
  {
    const held: string[] = Array.isArray((req as any).user?.roles) ? (req as any).user.roles : [String((req as any).user?.role || '')];
    const staff = ['Platform Admin', 'Transport Manager', 'Fleet Operations', 'Security', 'Tracking', 'Loading'].some((r) => held.includes(r));
    if (!staff && String(leg).trim().toLowerCase() !== 'loading') {
      return res.status(403).json({ error: 'A loading site can only confirm loading.' });
    }
  }
  // TRACKING CANNOT CLOSE THE TRIP (Fortune/Daniel, 21 Oct 2026): a "Return"
  // leg flipped the dispatch to Returning — the gate log then read the truck
  // as already home and Security lost the track while it was still on the
  // road. The return is Security's gate (+ check-up) flow, so the leg is
  // REFUSED here outright — not just hidden in the UI — so even a stale open
  // client, an old cached bundle or a hand-rolled API call can never flip a
  // truck to Return from the Tracking board again.
  const legTrim = String(leg || '').trim().toLowerCase();
  if (legTrim === 'return' || legTrim === 'returning') {
    return res.status(400).json({
      error: 'Tracking stops at Offloading — the return is logged by Security at the gate, not here.',
    });
  }
  // Tracking AND Loading both log loading — one source of truth, never a second row.
  const siteKeyOf = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const siblings = await prisma.trackingCheckpoint.findMany({ where: { tripId } });
  const already = siblings.find(
    (cp) => String(cp.leg).trim().toLowerCase() === String(leg).trim().toLowerCase() && siteKeyOf(cp.location) === siteKeyOf(location),
  );
  if (already) {
    return res.json({ ...already, duplicate: true, loggedBy: already.loggedBy || null });
  }
  // WHO CONFIRMED IT (25 Nov 2026): every logged movement carries its author,
  // so the trip history can say who confirmed the load, and when, instead of
  // showing a time with no name against it.
  const checkpoint = await prisma.trackingCheckpoint.create({
    data: { tripId, location, leg, loggedBy: actingUser(req) }
  });
  // FIRST MOVEMENT = DEPARTURE (checkpoint-departure-patch).
  // Security's gate page is the intended departure stamp, but in the field the
  // tracking crew's first checkpoint is what actually gets logged. Without this
  // the board's Dispatched Date, the delay clock, the partner's timeline and
  // Fleet Ops' "In Transit" all stayed empty on a truck that was plainly out.
  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (trip) {
      // GATE-FIRST DEPARTURE (Fortune/Adyems, 26 Oct 2026): a checkpoint must
      // NOT dispatch a truck. On a SCHEDULED trip — approved but never logged
      // out by Security — a tracking leg used to write the departure stamp,
      // advance the trip to Loaded/En Route and mark the head and tail Out of
      // Yard. That is exactly the trucks the gate log showed "automatically
      // dispatched" (046, 116, 078, 093…) without the gate having done
      // anything. A checkpoint recorded while the truck is still undispatched
      // is stored and announced, and NOTHING in this block is moved: the
      // first movement of a load belongs to Security's Log Out. Once the gate
      // has stamped a departure the convoy keeps logging legs as before —
      // those trips are already moving.
      const undispatched = String(trip.status || '').trim() === 'Scheduled';
      if (!undispatched) {
      const data: Record<string, any> = {};
      if (!trip.startTime || !String(trip.startTime).trim()) {
        data.startTime = (checkpoint.at instanceof Date ? checkpoint.at : new Date()).toISOString();
      }
      const next = statusFromLeg(trip.status, leg);
      if (next) data.status = next;
      // return-stamp-on-offload REMOVED (21 Oct 2026): this used to write the
      // offload checkpoint's time into `eta`, and `eta` IS the gate log's
      // RETURN stamp — so Tracking logging Offloaded made the gate log show
      // the truck as Returned (and it left Security's "still out" list) while
      // it was still on the road. The return stamp now comes from one place:
      // Security's gate. No tracking checkpoint may ever write it again.
      if (Object.keys(data).length > 0) {
        await prisma.trip.update({ where: { id: tripId }, data });
        // lifecycle-coupling-v2: a checkpoint that advances the dispatch moves the
        // named trucks with it — first leg out of the yard, the arrival leg home.
        // END-TO-END FLOW (head + tail + driver): the checkpoint's transition
        // moves the head AND the tail it hauled, home or out — the tail can
        // never be left behind because the move came from a checkpoint instead
        // of the gate. The driver rides the same couple (coupleTruckRegistry
        // 'home' frees him through the HR-protected routine).
        const movedTrip = { ...trip, ...data };
        if (String(movedTrip.status) === 'Completed') {
          void coupleTruckRegistry(movedTrip, 'home');
          void coupleTailRegistry(movedTrip, 'home');
        } else {
          void coupleTruckRegistry(movedTrip, 'out');
          void coupleTailRegistry(movedTrip, 'out');
        }
      }
      } else {
        console.log('[tracking] checkpoint held — dispatch ' + dispatchRef(tripId) + ' is still Scheduled; Security has not logged its departure, so nothing was moved.');
      }
    }
  } catch (e: any) {
    // A checkpoint must still be recorded even if the trip cannot be moved.
    console.error('departure stamp failed', e?.message);
  }
    // partner-checkpoint-notice: the trip's OWN partner is tagged
    // (Partner:<Company>) — the partner scope only matches its company tag or
    // the exact word 'Partner', so the bare 'Partner' used here reached NO
    // partner at all: the trucks moved and the owner never got the track.
    // 'TransportManager' was also missing its space, so the Transport Manager
    // missed every checkpoint too.
    // ONE CHECKPOINT DOES NOT NEED FIVE DESKS TOLD. Tracking, Loading, Fleet
    // Operations and the Transport Manager all read the checkpoint ON THE
    // DISPATCH — the row the route just wrote IS that record, and telling them
    // again by bell produced ~1,900 unread "New Location has been Logged" rows
    // for Tracking. Only the partner, who is not in the app all day, gets a
    // notice; a trip with no partner company moves silently.
    const checkpointTrip = await prisma.trip.findUnique({ where: { id: tripId }, select: { customer: true } }).catch(() => null);
    if (checkpointTrip?.customer) {
      void notify('Operations', 'New Location has been Logged', `Dispatch ${dispatchRef(tripId)} checkpoint recorded at ${location} (${leg}).`, 'info', 'Partner:' + checkpointTrip.customer, { module: 'Tracking', eventKey: 'tracking.checkpoint', refId: tripId, refLabel: dispatchRef(tripId) });
    }
  res.json(checkpoint);
});

// --- TRUCKS ---
app.get('/api/trucks', authenticate, async (_req, res) => {
  res.json(await prisma.truck.findMany({ orderBy: { cabId: 'asc' } }));
});
// The cap number is UNIQUE: a duplicate is the operator's mistake, not a crash.
// TRUCK-CAP-AUTO (24 Oct 2026): the cap number (cabId, "P0xx") is the identity
// every board, gate log and assignment picker reads. Fleet adds new trucks with
// nothing but a plate — or with the plate pasted into the cap field — and every
// screen then showed the bare plate ("AAA395YP") where its neighbours read
// "P0xx (PLATE)". The server now owns the cap: it trims what arrives, refuses a
// truck with no plate, and AUTO-ISSUES the next free P-code whenever the cap
// field is blank or merely repeats the plate, so a truck added by anyone in any
// department carries a usable cap number from the moment it exists.
const truckCapKey = (v: string) => String(v ?? '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
async function nextFreeTruckCap(): Promise<string> {
  const rows = await prisma.truck.findMany({ select: { cabId: true } });
  let max = 0;
  for (const r of rows) {
    const m = /^P(\d+)$/i.exec(String(r.cabId || '').trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `P${max + 1}`;
}

app.post('/api/trucks', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  try {
    const data = { ...req.body };
    delete data.id;
    data.registration = String(data.registration ?? data.plate ?? '').trim();
    if (!data.registration) return res.status(400).json({ error: 'The plate number is required — the cap alone does not identify the truck.' });
    const cap = String(data.cabId ?? data.capNumber ?? '').trim();
    data.cabId = !cap || truckCapKey(cap) === truckCapKey(data.registration) ? await nextFreeTruckCap() : cap;
    delete data.capNumber;
    delete data.plate;
    res.json(await prisma.truck.create({ data }));
  } catch (e: any) {
    if (String(e?.code) === 'P2002') return res.status(409).json({ error: 'A truck with this number already exists' });
    throw e;
  }
});
// FIELD-OPS-STATUS — the yard desk flips a head's registry status (Available,
// Check Up, Maintenance, Out of Yard…) as it inspects trucks returning from
// trip; the status is the one column the whole availability story hangs on.
app.patch('/api/trucks/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager'), async (req, res) => {
  try {
    const data = { ...req.body };
    delete data.id;
    // A truck in the workshop leaves it on the Head of Engineering's signature,
    // never on the maintainer's: the workshop could flip the registry status to
    // Available and skip the sign-off gate on the work order entirely.
    if (String(data.status || '') === 'Available') {
      const held = heldRoles(req);
      if (held.length && !held.some((r) => ENGINEERING_RELEASE_ROLES.includes(r))) {
        return res.status(403).json({
          error: 'Maintenance cannot put a truck back on the road. The repair is marked complete, then the Transport Manager releases the truck.',
        });
      }
    }
    // Same cap rule on edit: the cap can be trimmed, but never blanked out and
    // never turned into the plate — the registry row keeps a real cap number.
    if (data.registration !== undefined) data.registration = String(data.registration ?? '').trim();
    if (data.cabId !== undefined || data.capNumber !== undefined) {
      const cap = String(data.cabId ?? data.capNumber ?? '').trim();
      if (!cap || truckCapKey(cap) === truckCapKey(data.registration ?? '')) {
        const row = await prisma.truck.findUnique({ where: { id: req.params.id }, select: { registration: true } });
        const refPlate = String(row?.registration ?? '').trim();
        if (!refPlate && !data.registration) return res.status(400).json({ error: 'A truck with no plate cannot be saved — add the plate number.' });
        data.cabId = await nextFreeTruckCap();
      } else data.cabId = cap;
      delete data.capNumber;
    }
    res.json(await prisma.truck.update({ where: { id: req.params.id }, data }));
  } catch (e: any) {
    if (String(e?.code) === 'P2002') return res.status(409).json({ error: 'A truck with this number already exists' });
    if (String(e?.code) === 'P2025') return res.status(404).json({ error: 'Truck not found' });
    throw e;
  }
});
app.delete('/api/trucks/:id', authenticate, authorize('Platform Admin', 'Transport Manager'), async (req, res) => {
  await prisma.truck.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

// --- TAILS (real tail inventory — previously mock-only) ---
app.get('/api/tails', authenticate, async (_req, res) => {
  res.json(await prisma.tail.findMany({ orderBy: { createdAt: 'desc' } }));
});
app.post('/api/tails', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  const data = { number: req.body.number, type: req.body.type || null, status: req.body.status || 'Available' };
  if (!data.number) return res.status(400).json({ error: 'Tail number is required' });
  try {
    res.json(await prisma.tail.create({ data }));
  } catch (e: any) {
    if (String(e?.code) === 'P2002') return res.status(409).json({ error: 'A tail with this number already exists' });
    throw e;
  }
});
app.patch('/api/tails/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager'), async (req, res) => {
  const data = { ...req.body };
  delete data.id;
  // Same rule as the head: maintenance reads the status, it does not free the tail.
  if (String(data.status || '') === 'Available') {
    const held = heldRoles(req);
    if (held.length && !held.some((r) => ENGINEERING_RELEASE_ROLES.includes(r))) {
      return res.status(403).json({ error: 'Maintenance cannot release a tail. The Transport Manager releases it.' });
    }
  }
  delete data.createdAt;
  delete data.updatedAt;
  res.json(await prisma.tail.update({ where: { id: req.params.id }, data }));
});
app.delete('/api/tails/:id', authenticate, authorize('Platform Admin', 'Transport Manager'), async (req, res) => {
  await prisma.tail.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

/*
 * GROUNDING-ETA — the reason a truck is off the road and the date it is back.
 *
 * Engineering's own board listed every grounded truck with no fault and no
 * promise attached, so "why is this one still in the yard and when does it
 * return" could only be answered by walking over to the workshop. The Head of
 * Engineering is the seat that commits the date — the workshop raises jobs and
 * spends parts, but the return-to-service promise to the Transport Manager is
 * his. Kept on the asset, not on the job, because most grounded trucks have no
 * work order raised yet.
 */
app.patch('/api/engineering/grounding', authenticate, authorize('Platform Admin', 'Head of Engineering', 'Engineering Manager'), async (req, res) => {
  const kind = String(req.body?.kind || '').trim();
  const id = String(req.body?.id || '').trim();
  if (!id || !['head', 'tail'].includes(kind)) return res.status(400).json({ error: 'Send the asset kind (head or tail) and its id.' });
  const data: any = {};
  if (typeof req.body?.reason === 'string') data.holdReason = req.body.reason.trim() || null;
  const rawDate = req.body?.expectedReadyAt;
  if (rawDate !== undefined) {
    if (rawDate === null || String(rawDate).trim() === '') data.expectedReadyAt = null;
    else {
      const when = new Date(String(rawDate));
      if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'Expected resolution must be a real date.' });
      data.expectedReadyAt = when;
    }
  }
  if (!Object.keys(data).length) return res.status(400).json({ error: 'Nothing to save.' });
  try {
    const row = kind === 'head'
      ? await prisma.truck.update({ where: { id }, data })
      : await prisma.tail.update({ where: { id }, data });
    res.json(row);
  } catch (e: any) {
    if (String(e?.code) === 'P2025') return res.status(404).json({ error: 'That truck is not on the register.' });
    throw e;
  }
});

/*
 * A TRUCK'S MAINTENANCE THREAD — the place the reason gets argued out.
 *
 * The log answers what was done and when; it cannot answer "is Friday still
 * realistic?" or "did the bearing arrive?". Every other context in this app
 * has a thread (each dispatch has one); a truck under repair had none, so the
 * conversation happened on the phone and left no record. One thread per asset,
 * found by `assetKey`, opened from the maintenance log and readable by the
 * whole Engineering department — the workshop, the Head and the Transport
 * Manager looking at the same truck instead of three versions of it.
 */
app.post('/api/engineering/assets/thread', authenticate, authorize('Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager', 'Transport Manager', 'Platform Admin', 'Fleet Field Ops', 'Fleet Field Operations'), async (req: any, res) => {
  const kind = String(req.body?.kind || '').trim();
  const id = String(req.body?.id || '').trim();
  if (!id || !['head', 'tail'].includes(kind)) {
    return res.status(400).json({ error: 'Send the asset kind (head or tail) and its id.' });
  }
  try {
    const asset = kind === 'head'
      ? await prisma.truck.findUnique({ where: { id }, select: { cabId: true, registration: true } })
      : await prisma.tail.findUnique({ where: { id }, select: { number: true, registration: true } });
    if (!asset) return res.status(404).json({ error: 'That truck is not on the register.' });
    const label = kind === 'head'
      ? (asset as any).cabId
      : (asset as any).registration
        ? `${(asset as any).number} (${(asset as any).registration})`
        : (asset as any).number;
    const reg = String((asset as any).registration || (asset as any).cabId || '');
    const assetKey = `${kind}:${id}`;
    let convo = await prisma.conversation.findFirst({ where: { assetKey } });
    if (!convo) {
      convo = await prisma.conversation.create({
        data: {
          kind: 'maintenance',
          assetKey,
          name: label,
          subtitle: `Maintenance chat${reg ? ` · ${reg}` : ''}`,
          participants: ['Engineering', 'Transport Manager'],
          memberIds: [],
          messages: [],
          unread: 0,
          lastAt: '',
        },
      });
    }
    res.json(serializeConversation(convo, String(req.user.id), 0));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// --- DRIVERS ---
// driver-onboarding-hardening
const DRIVER_FIELDS = ['name', 'phone', 'staffId', 'truckReg', 'truckReg2', 'category', 'status', 'licenseNumber', 'licenseExpiry', 'department', 'guarantorName', 'guarantorPhone', 'licenseDocName'];

/** Next free P-number (P0001…) — used when the client sends no Driver ID. */
async function nextFreeDriverId(): Promise<string> {
  const existing = await prisma.driver.findMany({ select: { staffId: true } });
  const used = new Set(existing.map((d) => (d.staffId || '').toUpperCase()));
  let n = 1;
  while (used.has('P' + String(n).padStart(4, '0'))) n++;
  return 'P' + String(n).padStart(4, '0');
}

app.get('/api/drivers', authenticate, async (_req: any, res) => {
  // A partner only ever needs the man driving ITS OWN dispatch — the name, the
  // staff number and the phone to call. The rota's licences, guarantors and
  // duty states are staff data and never leave the portal.
  if (isExternalAccount(_req.user)) {
    const company = await partnerCompanyForUser(_req.user.id, _req.user.email, _req.user.role);
    if (!company) return res.json([]);
    const trips = await prisma.trip.findMany({
      where: { customer: { equals: company, mode: 'insensitive' } },
      select: { driverName: true },
      distinct: ['driverName'],
    });
    const names = trips
      .map((t) => String(t.driverName || '').trim())
      .filter((n) => n && !/^(unassigned|tbd)$/i.test(n));
    if (!names.length) return res.json([]);
    const roster = await prisma.driver.findMany({ where: { name: { in: names } } });
    return res.json(
      roster.map((d) => ({
        id: d.id,
        name: d.name,
        staffId: (d as any).staffId ?? null,
        phone: d.phone ?? null,
        status: d.status ?? null,
        department: null,
        licenseNumber: null,
        licenseExpiry: null,
        guarantorName: null,
        guarantorPhone: null,
        createdAt: d.createdAt,
      })),
    );
  }
  const [drivers, openTrips, trucks] = await Promise.all([
    prisma.driver.findMany({ orderBy: { createdAt: 'desc' } }),
    prisma.trip.findMany({
      where: {
        status: { in: ['Scheduled', 'En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed', 'Stopped'] },
      },
      select: { driverName: true, driverStaffId: true, truckReg: true },
    }),
    prisma.truck.findMany(),
  ]);
  //
  // SHARED-NAMES BOUNDARY (Fortune/Adyems, 28 Oct 2026): the count keyed on
  // the NAME alone, so the open KNT785XP run typed "MOHAMMED" held every man
  // filed under exactly that word — three of them (P0293, P0901, P0932). The
  // man back at the yard carried an open-dispatch count he never touched, the
  // register read him On Trip, and no desk would offer him. A name shared by
  // more than one row now binds a dispatch only on EVIDENCE naming that man:
  // his own record claims the road (stored 'On Trip'), or the dispatch's
  // truck resolves through the registry to a cap HR paired with him.
  // Unambiguous names count exactly as they always did.
  const nameKeyOf = (v) => String(v || '').trim().toLowerCase();
  const capTokOf = (v) => String(v || '').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
  const nameBank = new Map();
  for (const d of drivers) nameBank.set(nameKeyOf(d.name), (nameBank.get(nameKeyOf(d.name)) || 0) + 1);
  const capByToken = new Map();
  for (const t of trucks) {
    const cap = capTokOf(t.cabId);
    for (const raw of [t.registration, t.cabId]) {
      for (const piece of String(raw || '').split(/[^0-9a-zA-Z]+/)) {
        const k = capTokOf(piece);
        if (k.length > 2) capByToken.set(k, cap);
      }
    }
  }
  const counts = new Map();
  for (const d of drivers) counts.set(d.id, 0);
  for (const t of openTrips) {
    // BOUND-COUNT-FIRST (2 Nov 2026): a dispatch bound by staffId counts for
    // THAT man (staffIds are unique); the name/cap-evidence rules below are
    // for legacy unbound rows only. "Mohammed" ×3 counting on the word alone
    // is the P0293 story all over again.
    const tSid = String((t as any).driverStaffId || '').trim().toUpperCase();
    if (tSid) {
      const bound = drivers.find((d: any) => String(d.staffId || '').trim().toUpperCase() === tSid);
      if (bound) { counts.set(bound.id, (counts.get(bound.id) || 0) + 1); continue; }
    }
    const nameKey = nameKeyOf(t.driverName);
    if (!nameKey || !nameBank.has(nameKey)) continue;
    const candidates = drivers.filter((d) => nameKeyOf(d.name) === nameKey);
    let owners = candidates;
    if (candidates.length > 1) {
      let tripCap = null;
      for (const piece of String(t.truckReg || '').split(/[^0-9a-zA-Z]+/)) {
        const c = capByToken.get(capTokOf(piece));
        if (c) { tripCap = c; break; }
      }
      const paired = tripCap
        ? candidates.filter((d) => [d.truckReg, d.truckReg2].some((v) => capTokOf(v) === tripCap))
        : [];
      owners = paired.length ? paired : candidates.filter((d) => String(d.status) === 'On Trip');
    }
    for (const d of owners) counts.set(d.id, (counts.get(d.id) || 0) + 1);
  }
  res.json(
    drivers.map(({ licenseDocument, ...d }) => ({
      ...d,
      hasLicenseDoc: Boolean(licenseDocument),
      openDispatches: counts.get(d.id) || 0,
    })),
  );
});
app.post('/api/drivers', authenticate, authorize('Platform Admin', 'Transport Manager', 'HR', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name ?? '').trim();
    if (!name) return res.status(400).json({ error: 'Driver name is required.' });
    let staffId = String(b.staffId ?? b.employeeId ?? b.driverId ?? '').trim().toUpperCase();
    if (!staffId) staffId = await nextFreeDriverId();
    const dupe = await prisma.driver.findFirst({ where: { staffId } });
    if (dupe) {
      return res.status(409).json({ error: 'Driver ID ' + staffId + ' is already assigned to ' + dupe.name + '.' });
    }
    const data: any = { name, staffId, status: b.status || 'Active' };
    for (const key of DRIVER_FIELDS) {
      if (key === 'name' || key === 'staffId' || key === 'status') continue;
      if (b[key] !== undefined && b[key] !== null && String(b[key]).trim() !== '') data[key] = String(b[key]).trim();
    }
    const driver = await prisma.driver.create({ data });
    void notify('HR', 'New Staff Onboarded', name + ' (' + staffId + ') was added to the driver roster.', 'success', 'Transport Manager,HR', { module: 'HR & Personnel', eventKey: 'staff.onboarded', refLabel: name });
    res.json(driver);
  } catch (e: any) {
    console.error('POST /api/drivers failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not save the driver. Please try again.' });
  }
});
app.patch('/api/drivers/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'HR', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  try {
    const b = req.body || {};
    const data: any = {};
    for (const key of DRIVER_FIELDS) {
      if (b[key] !== undefined) data[key] = b[key] === null ? null : String(b[key]).trim();
    }
    /*
     * THE TRANSPORT MANAGER'S ABSOLUTE RELEASE (driver-release-patch).
     *
     * Availability comes from the dispatch list, which is the safe default — but
     * it lets a dispatch nobody closed hold a man hostage: he cannot be offered a
     * truck and the duty word cannot free him. closeDispatches ends those stale
     * trips as Completed as he is released, so the roster and the dispatch list
     * tell one story instead of two.
     *
     * RELEASE-GUARD (Fortune/Adyems, 26 Oct 2026): the release used to fire on
     * EVERY save that carried it — editing a man's phone number closed his live
     * trips AND his unstarted Scheduled ones, handing trucks back to the yard
     * before Security had ever logged a departure (trucks "auto-returned" out
     * of Diesel & Gas). Two stops, matching the rule the mobile HR app always
     * applied:
     *   1. the release runs only when the save moves the man OUT of employment
     *      (On Leave / Off Duty / Suspended). An Active save closes nothing.
     *   2. a Scheduled dispatch is UNSTARTED work — no release may complete it.
     *      It is reassigned or cancelled by the fleet desk, never closed
     *      Completed here.
     *
     * ONE CLICK, ONE SAVE (Fortune, 2 Nov 2026): stop 1 loses its second
     * half. closeDispatches is only ever SENT by the web editor after the
     * in-app dialog is confirmed, so an explicit carry is the desk's decision
     * — and an Active write now honours it too: the On Leave-then-Active
     * detour for a man a stale dispatch held is gone. The road-only list
     * below still means a Scheduled dispatch is NEVER completed from here.
     */
    if (b.closeDispatches) {
      const OPEN_TRIP_STATUSES: string[] = ['En Route', 'Loaded', 'Offloading', 'Returning', 'Delayed'];
      const driver = await prisma.driver.findUnique({ where: { id: req.params.id } });
      const nextStatus = String(data.status ?? driver?.status ?? '').trim();
      // Road dispatches may be closed with the man on ANY employment decision
      // the desk confirmed — leaving work (On Leave / Off Duty / Suspended)
      // and returning to it (Active / Available) alike.
      const leavesEmployment = ['On Leave', 'Off Duty', 'Suspended', 'Active', 'Available'].includes(nextStatus);
      if (driver && driver.name && leavesEmployment) {
        const actor = (req as any).user?.name || (req as any).user?.email || 'Transport Manager';
        const stuck = await prisma.trip.findMany({
          // NO-AUTO-CLOSE:N3 (4 Nov 2026): bound by the man's P-number, never a
          // name two drivers share. Unbound legacy dispatches still match by name.
          where: driver.staffId
            ? { status: { in: OPEN_TRIP_STATUSES }, OR: [{ driverStaffId: driver.staffId }, { driverStaffId: null, driverName: driver.name }] }
            : { driverName: driver.name, status: { in: OPEN_TRIP_STATUSES } },
        });
        for (const trip of stuck) {
          /*
           * RELEASE-STAMP-TRUTH (Fortune IT check, 4 Nov 2026): a release-closed
           * dispatch used to carry a plain gateInBy name with eta null, so the
           * front office read "returned" where NO GUARD acted — truck 078's
           * closure nearly cost a security man his job before the audit trail
           * proved the release did it. The stamp keeps the confirming desk's
           * name but says why the run completed, always carries its return
           * moment, and files the truth in the record's own returnedBy object
           * the same way the status-change and self-heal paths do.
           */
          const dcRel: any = trip.directCosts && typeof trip.directCosts === 'object'
            ? { ...(trip.directCosts as any) }
            : {};
          dcRel.returnedBy = {
            by: actor,
            role: (req as any).user?.role || 'Transport Manager',
            at: new Date().toISOString(),
            via: 'driver-release',
            confirmed: true,
            note: 'Completed when the man driving it was released from the roster — the gate never logged this return.',
          };
          const closedGateIn = String(trip.gateInBy || '').includes('(driver release)')
            ? trip.gateInBy
            : (trip.gateInBy || actor) + ' (driver release)';
          const closedTrip = await prisma.trip.update({
            where: { id: trip.id },
            data: {
              status: 'Completed',
              gateInBy: closedGateIn,
              eta: trip.eta || autoStamp(new Date()),
              directCosts: dcRel,
            },
          });
          // THE RELEASE FOLLOWS THE FLOW (self-return fix): a release-closed
          // dispatch runs the same home cycle Security's gate runs — head to
          // Check Up, tail to Check Up — instead of completing the trip bare
          // and scattering the yard. coupleTruckRegistry 'home' also frees the
          // driver; HR's own word for him is applied after this block.
          await coupleTruckRegistry(closedTrip, 'home');
          await coupleTailRegistry(closedTrip, 'home');
        }
        if (stuck.length) {
          void notify('HR & Personnel', 'Driver Released', driver.name + ' was released and ' + stuck.length + ' open dispatch' + (stuck.length === 1 ? '' : 'es') + ' closed with him.', 'warning', 'Transport Manager,HR & Personnel,Fleet Operations,Tracking', { module: 'HR & Personnel', eventKey: 'driver.released', refId: driver.id, refLabel: driver.staffId || driver.name });
        }
      }
    }
    if (data.staffId) {
      data.staffId = data.staffId.toUpperCase();
      const dupe = await prisma.driver.findFirst({ where: { staffId: data.staffId, NOT: { id: req.params.id } } });
      if (dupe) {
        return res.status(409).json({ error: 'Driver ID ' + data.staffId + ' is already assigned to ' + dupe.name + '.' });
      }
    }
    res.json(await prisma.driver.update({ where: { id: req.params.id }, data }));
  } catch (e: any) {
    console.error('PATCH /api/drivers failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not update the driver.' });
  }
});
// ---- A staff member's licence document ----------------------------------
/*
 * The licence itself.
 *
 * Scanned licences are the one part of a staff file that is genuinely a
 * document: the record has to be able to say what is attached and hand it back
 * to the Transport Manager, without every roster load carrying it. The upload
 * takes a data URL (the same shape a captured signature already travels in)
 * and is capped at the 10 MB the form promises, with a route-scoped body limit
 * so the rest of the API keeps its 4 MB ceiling.
 */
app.post('/api/drivers/:id/licence', authenticate, authorize('Platform Admin', 'Transport Manager', 'HR', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations'), express.json({ limit: '16mb' }), async (req, res) => {
  const fileName = String(req.body?.fileName || '').trim();
  const dataUrl = String(req.body?.dataUrl || '');
  if (!fileName) return res.status(400).json({ error: 'A file name is required.' });
  const match = /^data:([a-z0-9.+\/-]+);base64,(.+)$/i.exec(dataUrl);
  if (!match) return res.status(400).json({ error: 'The document must be sent as a base64 data URL.' });
  const mime = match[1].toLowerCase();
  const bytes = Math.floor((match[2].length * 3) / 4);
  const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
  if (!allowed.includes(mime)) {
    return res.status(400).json({ error: 'The licence must be a PDF or an image (JPG, PNG, WEBP).' });
  }
  if (bytes > 10 * 1024 * 1024) {
    return res.status(413).json({ error: 'That file is larger than 10 MB.' });
  }
  try {
    const row = await prisma.driver.update({
      where: { id: req.params.id },
      data: { licenseDocument: dataUrl, licenseDocName: fileName, licenseDocAt: new Date() },
      select: { id: true, name: true, staffId: true, licenseDocName: true, licenseDocAt: true },
    });
    try {
      await notify('HR & Personnel', 'Licence Document Attached',
        row.licenseDocName + ' was attached to ' + row.name + ' (' + row.staffId + ').',
        'info', 'Transport Manager,HR & Personnel',
        { module: 'HR & Personnel', eventKey: 'staff.licence_document', refId: row.id, refLabel: row.staffId });
    } catch (_) { /* the document stands even if the alert fails */ }
    res.json({ ok: true, ...row, hasLicenseDoc: true });
  } catch (e) {
    if (String(e?.code) === 'P2025') return res.status(404).json({ error: 'Staff record not found' });
    console.error('POST /api/drivers/:id/licence failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not attach the document.' });
  }
});

app.get('/api/drivers/:id/licence', authenticate, async (req, res) => {
  try {
    const row = await prisma.driver.findUnique({
      where: { id: req.params.id },
      select: { name: true, staffId: true, licenseDocName: true, licenseDocAt: true, licenseDocument: true },
    });
    if (!row) return res.status(404).json({ error: 'Staff record not found' });
    res.json({
      fileName: row.licenseDocName || null,
      attachedAt: row.licenseDocAt || null,
      dataUrl: row.licenseDocument || null,
    });
  } catch (e) {
    console.error('GET /api/drivers/:id/licence failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not read the document.' });
  }
});

app.delete('/api/drivers/:id/licence', authenticate, authorize('Platform Admin', 'Transport Manager', 'HR', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  try {
    await prisma.driver.update({
      where: { id: req.params.id },
      data: { licenseDocument: null, licenseDocName: null, licenseDocAt: null },
    });
    res.status(204).end();
  } catch (e) {
    if (String(e?.code) === 'P2025') return res.status(404).json({ error: 'Staff record not found' });
    console.error('DELETE /api/drivers/:id/licence failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not remove the document.' });
  }
});


app.delete('/api/drivers/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'HR', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations'), async (req, res) => {
  try {
    await prisma.driver.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch (e: any) {
    console.error('DELETE /api/drivers failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not remove the driver.' });
  }
});

app.delete('/api/gate/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Security'), async (req, res) => {
  try {
    await prisma.gateEntry.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch (e: any) {
    if (String(e?.code) === 'P2025') return res.status(404).json({ error: 'Gate entry not found' });
    res.status(500).json({ error: e?.message || 'Could not delete gate entry' });
  }
});

// --- INVENTORY ---
/**
 * Write a movement to the store's ledger.
 *
 * Fire-and-forget: the stock change is the business write and it has already
 * happened, so a ledger failure is logged rather than thrown back at the user.
 */
/**
 * WHICH INDIRECT BUCKET A PART'S MONEY BELONGS TO (18 Nov 2026).
 *
 * The wall and the Indirect ledger decided this with a regex over the item's
 * name at read time, so "Steel Wheel 22.5" read as Spare Parts and a "Heavy
 * Duty 200Ah" did too: money slid between the six lines and no screen could
 * correct it. The bucket is now decided once, when the line is saved, and copied
 * onto every movement; reports prefer what was stored and fall back to the old
 * guess for rows written before this.
 */
function storeCostCategory(name: string, sku = ''): string {
  const text = name + ' ' + sku;
  if (/tyre|tire/i.test(text)) return 'Tyres';
  if (/\brim/i.test(text)) return 'Rim';
  if (/batter/i.test(text)) return 'Battery';
  if (/lubr|oil|grease|hydraulic/i.test(text)) return 'Lubricant';
  return 'Spare Parts';
}

async function writeMovement(row: any) {
  try {
    const data = { ...row };
    if (!data.costCategory) {
      data.costCategory = storeCostCategory(String(data.itemName ?? ''), String(data.sku ?? ''));
    }
    return await prisma.inventoryMovement.create({ data });
  } catch (e: any) {
    console.error('movement write failed:', e?.message);
    return null;
  }
}

const inventoryStatus = (stock: number, reorderLevel: number) =>
  stock === 0 ? 'Out of Stock' : stock <= reorderLevel ? 'Low Stock' : 'In Stock';

// COST OF STORE ITEMS IS A MANAGEMENT NUMBER, NOT A STORE-FLOOR NUMBER.
// TM's ruling (Nov 2026): unit cost is seen and maintained by Transport
// Manager, Platform Admin and Procurement ONLY. The store keeps the shelf:
// count, give out, request. Every cost.write/entry path below checks this,
// and GET strips prices from answers to other roles — a store session can
// never read a unit cost over the wire, no matter which screen it uses.
const PROCUREMENT_ROLES = ['Procurement', 'Procurement Officer', 'Procurement Manager', 'Procurement Clerk', 'Head of Procurement', 'Purchasing Officer', 'Buyer'];
/**
 * Who may write the shelf: the store keeps the count, the buying desk and TM
 * own the money.
 *
 * The STOREHOUSE's own spellings were missing here — Inventory, its head, the
 * floor attendant, "Inventory Manager" and the legacy "Parts and Store" — so
 * the desk that keeps the shelf opened its own board (the page guard admits
 * them) and every save answered 403. Same trap as the fuel desk: the page let
 * them in, the API did not.
 */
const INVENTORY_WRITE_ROLES = ['Platform Admin', 'Transport Manager', 'Parts & Store', 'Parts and Store', 'Inventory', 'Inventory Manager', 'Head of Inventory', 'Store Floor Attendant', 'Fleet Field Ops', 'Fleet Field Operations', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', ...PROCUREMENT_ROLES];
const COST_VISIBLE_ROLES = ['Transport Manager', 'Platform Admin', 'Procurement', 'Procurement Officer', 'Procurement Manager', 'Procurement Clerk', 'Head of Procurement', 'Purchasing Officer', 'Buyer'];
const stripPoCost = (r: any) => { const { unitPrice, receivedUnitCost, ...visible } = r; return visible; };
const userSeesCost = (req: any) => {
  const held: string[] = Array.isArray((req.user as any).roles) ? (req.user as any).roles : [req.user.role];
  return held.some((r) => COST_VISIBLE_ROLES.includes(r));
};
/**
 * READING money is wider than SETTING it (18 Nov 2026).
 *
 * The Executive wall is the Fleet Director's only screen, and its Indirect Cost
 * block is built from the store's issue ledger. That ledger's `value` column was
 * stripped from every session outside COST_VISIBLE_ROLES — and the Fleet
 * Director was not on the list — so the MD read a live Direct Cost of ₦12.3M
 * beside an Indirect Cost of ₦0 while ₦2.28M of spares, tyres, lubricant and
 * labour sat in the ledger. The seat that reads the whole operation READS cost;
 * the write gate (`userSeesCost`) still keeps him out of maintaining a price.
 */
const COST_READ_ROLES = [...COST_VISIBLE_ROLES, 'Fleet Director'];
const userSeesCostRead = (req: any) => {
  const held: string[] = Array.isArray((req.user as any).roles) ? (req.user as any).roles : [req.user.role];
  return held.some((r) => COST_READ_ROLES.includes(r));
};
const stripCost = <T extends Record<string, any>>(item: T) => {
  // EVERY price on a shelf line is management's (18 Nov 2026): the blended cost
  // the trucks are charged, and what the line was last bought for. A store
  // session gets the shelf, never the money behind it.
  const { unitCost, currentWac, lastPurchasePrice, ...visible } = item;
  return visible;
};

/**
 * THE TWO PRICE COLUMNS ARE WRITTEN HERE, NOWHERE ELSE (18 Nov 2026).
 *
 * `currentWac` answers "what is on this shelf worth, and what does a truck pay
 * for it". `lastPurchasePrice` answers "what did a vendor last charge for it" —
 * the figure the next PO is budgeted from and the 15% price-rise alert is
 * measured against. Different questions, different histories.
 *
 * Seven routes used to answer both by hand, and they did not agree: a purchase
 * with no price sent fell back to the blended cost, then wrote that average into
 * the column that is supposed to hold a vendor's price, so the market figure was
 * replaced by arithmetic. All seven call this now, and `unitCost` — the column
 * every board, valuation and ledger row reads — is always `currentWac`.
 *
 *  - `purchase`: priced units re-blend the line and become its last purchase;
 *    unpriced units land at the blend and leave the market price standing.
 *  - `return`: units come back at the cost they left at. A return is not a
 *    vendor, so the market price stands.
 *  - `correction`: a cost typed over the line replaces the blend; history stays.
 */
type ShelfCostEvent = 'purchase' | 'return' | 'correction';

function shelfCost(input: {
  /** Units on the shelf before this event. */
  onShelf: number;
  /** The blend the line carried before this event. */
  wac: number;
  /** Units arriving; 0 when an existing cost is being corrected. */
  quantity: number;
  /** What those units cost, or null when the desk did not say. */
  unitCost: number | null;
  event: ShelfCostEvent;
  /** The line's last purchase, carried through untouched unless this is a purchase. */
  lastPurchase?: number | null;
}) {
  const held = Math.max(0, Number(input.onShelf) || 0);
  const wac = Number(input.wac) || 0;
  const qty = Math.max(0, Number(input.quantity) || 0);
  const asked = Number(input.unitCost ?? 0);
  const price = Number.isFinite(asked) && asked > 0 ? asked : null;

  let blended: number;
  if (input.event === 'correction') blended = price ?? wac;
  else if (price !== null && held + qty > 0) {
    // Stock with no price is not worth nothing: the first price a line is ever
    // given applies to the units already there instead of being averaged down
    // against a zero nobody believes.
    blended = wac > 0 ? roundMoney((held * wac + qty * price) / (held + qty)) : price;
  } else blended = wac || price || 0;

  return {
    unitCost: blended,
    currentWac: blended,
    lastPurchasePrice: input.event === 'purchase' && price !== null
      ? roundMoney(price)
      : Number(input.lastPurchase ?? 0) || 0,
  };
}

/** Who touched it — the name on the token, or the email behind it. */
const actingUser = (req: any) =>
  String(req?.user?.name || req?.user?.fullName || req?.user?.email || 'System');
app.get('/api/inventory', authenticate, async (req, res) => {
  const items = await prisma.inventoryItem.findMany({ orderBy: { name: 'asc' } });
  // Shelf numbers are public to signed-in staff; the price is not. For
  // anything that is not TM / Platform Admin / Procurement, the cost fields
  // leave the payload entirely — hidden in the UI is not enough.
  // One mask for the whole file: stripCost removes every price on the line.
  if (!userSeesCostRead(req)) return res.json(items.map(stripCost));
  res.json(items);
});
// MANUAL INPUT (Nov 2026): the old create spread req.body raw into Prisma — a
// duplicate stock code 500'd (sku is @unique) and unknown UI fields poisoned the
// write. Whitelist, validate and answer a duplicate with 409, mirroring PATCH.
app.post('/api/inventory', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req, res) => {
  const ALLOWED_ITEM_FIELDS = ['sku', 'name', 'category', 'stock', 'reorderLevel', 'unitCost', 'vehicleCompatibility', 'supplier', 'location'];
  const body: any = {};
  for (const key of ALLOWED_ITEM_FIELDS) if (req.body?.[key] !== undefined) body[key] = req.body[key];
  body.sku = String(body.sku ?? '').trim();
  body.name = String(body.name ?? '').trim();
  // A missing category used to reach Prisma as undefined and blow up as a
  // raw 500 — the shelf's default bin is now "General", same as the UI.
  body.category = String(body.category ?? 'General').trim() || 'General';
  if (!body.sku) return res.status(400).json({ error: 'A stock code is required.' });
  if (!body.name) return res.status(400).json({ error: 'A description is required.' });
  const stock = Number(body.stock ?? 0);
  const reorderLevel = Number(body.reorderLevel ?? 5);
  // The store registers the line without money; Procurement / TM put the
  // price on it afterwards (or import with cost in hand).
  const unitCost = userSeesCost(req) ? Number(body.unitCost ?? 0) : 0;
  // A brand-new line's price is both its blend and its last purchase — there is
  // nothing older to average against yet. Both columns, one function.
  Object.assign(body, shelfCost({ onShelf: 0, wac: 0, quantity: 0, unitCost, event: 'purchase' }));
  // The bucket travels with the line from here on, so no report has to guess.
  body.costCategory = storeCostCategory(String(body.name ?? ''), String(body.sku ?? ''));
  if (!Number.isFinite(stock) || stock < 0) return res.status(400).json({ error: 'stock must be a non-negative number' });
  if (!Number.isFinite(reorderLevel) || reorderLevel < 0) return res.status(400).json({ error: 'reorderLevel must be a non-negative number' });
  if (!Number.isFinite(unitCost) || unitCost < 0) return res.status(400).json({ error: 'unitCost must be a non-negative number' });
  const status = stock === 0 ? 'Out of Stock' : stock <= reorderLevel ? 'Low Stock' : 'In Stock';
  try {
    const created = await prisma.inventoryItem.create({ data: { ...body, stock, reorderLevel, unitCost, status } });
    res.json(userSeesCost(req) ? created : stripCost(created));
  } catch (e: any) {
    if (e?.code === 'P2002') return res.status(409).json({ error: `Stock code ${body.sku} is already on the shelf. Use Restock or Modify on that line.` });
    throw e;
  }
});
app.patch('/api/inventory/:id', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req, res) => {
  const existing = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: 'Not found' });
  // Whitelist exactly the columns the store board edits. Spreading req.body
  // straight through meant an unknown UI field (or a hand-crafted payload with
  // `id`/`createdAt`) crashed the write with a Prisma 500 — the stock number
  // never saved and the ledger never recorded the edit.
  const ALLOWED_ITEM_FIELDS = ['name', 'sku', 'category', 'stock', 'reorderLevel', 'unitCost', 'vehicleCompatibility', 'supplier', 'location'];
  const body: any = {};
  for (const key of ALLOWED_ITEM_FIELDS) if (req.body?.[key] !== undefined) body[key] = req.body[key];
  if (body.unitCost !== undefined && !userSeesCost(req)) {
    return res.status(403).json({ error: 'Unit cost is maintained by Transport Manager and Procurement only.' });
  }
  if (body.stock != null && (!Number.isFinite(Number(body.stock)) || Number(body.stock) < 0)) {
    return res.status(400).json({ error: 'stock must be a non-negative number' });
  }
  if (body.reorderLevel != null && (!Number.isFinite(Number(body.reorderLevel)) || Number(body.reorderLevel) < 0)) {
    return res.status(400).json({ error: 'reorderLevel must be a non-negative number' });
  }
  if (body.unitCost != null && (!Number.isFinite(Number(body.unitCost)) || Number(body.unitCost) < 0)) {
    return res.status(400).json({ error: 'unitCost must be a non-negative number' });
  }
  const stock = body.stock != null ? Number(body.stock) : existing.stock;
  const reorderLevel = body.reorderLevel != null ? Number(body.reorderLevel) : existing.reorderLevel;
  // A SHELF NUMBER ONLY GOES UP ON AN APPROVED RESTOCK. Editing the quantity was
  // the quiet way to restock without a request, a buyer or a permission — the
  // "Modify" door now writes corrections and write-offs, and the Transport
  // Manager's approval (or their own hand) is the only way up.
  if (stock > existing.stock && !heldRoles(req).some((r) => RESTOCK_DECIDE_ROLES.includes(r))) {
    return res.status(403).json({
      error: `Stock only goes up on a restock the Transport Manager approved — raise a restock request for ${existing.sku} instead of editing the quantity.`,
    });
  }
  const status = stock === 0 ? 'Out of Stock' : stock <= reorderLevel ? 'Low Stock' : 'In Stock';
  // A corrected cost IS the line's blend; the market price is history a
  // correction does not rewrite. Derived, never doubled up by hand.
  Object.assign(body, shelfCost({
    onShelf: 0,
    wac: Number((existing as any).currentWac ?? 0) || Number(existing.unitCost ?? 0),
    quantity: 0,
    unitCost: body.unitCost !== undefined ? Number(body.unitCost) : null,
    event: 'correction',
    lastPurchase: (existing as any).lastPurchasePrice,
  }));
  // A renamed line is re-bucketed; a line nobody touched keeps its bucket.
  body.costCategory = storeCostCategory(
    String(body.name ?? existing.name ?? ''),
    String(body.sku ?? existing.sku ?? ''),
  );
  const updated = await prisma.inventoryItem.update({ where: { id: req.params.id }, data: { ...body, stock, reorderLevel, status } });
  // Editing a stock number is a movement like any other: it goes on the ledger,
  // with who did it, so a shelf that changes with no purchase behind it is
  // visible instead of silent.
  const delta = stock - existing.stock;
  if (delta !== 0) {
    await writeMovement({
      itemId: existing.id,
      itemName: existing.name,
      sku: existing.sku,
      kind: delta < 0 ? 'Write-off' : 'Adjustment',
      quantity: delta,
      unitCost: existing.unitCost,
      value: Math.abs(delta) * existing.unitCost,
      note: 'Stock edited on the store board',
      actedBy: actingUser(req),
    });
  }
  res.json(userSeesCost(req) ? updated : stripCost(updated));
});
/**
 * DELETING A LINE IS A WRITE-OFF, NOT A TIDY-UP (18 Nov 2026).
 *
 * The row went and whatever stock the company held went with it — value leaving
 * the store's valuation without one line in the P&L. If the line still holds
 * units, the loss is booked as an Other expense before it goes.
 */
app.delete('/api/inventory/:id', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req: any, res) => {
  const item: any = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: 'Not found' });
  const held = Math.max(0, Number(item.stock ?? 0));
  const cost = Number(item.currentWac ?? 0) || Number(item.unitCost ?? 0) || 0;
  if (held > 0 && cost > 0) {
    await prisma.expense.create({
      data: {
        requester: req.user?.name || 'Store',
        department: 'Store',
        type: 'Other',
        category: 'Store Write-off',
        amount: Math.round(held * cost * 100) / 100,
        description: item.sku + ' ' + item.name + ' deleted with ' + held + ' unit(s) on the shelf — written off at ₦' + Math.round(cost).toLocaleString() + '.',
        status: 'Approved',
      },
    });
  }
  await prisma.inventoryItem.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

/** The ledger, newest first — one line's history, or the whole store's. */
app.get('/api/inventory-movements', authenticate, async (req, res) => {
  const itemId = String(req.query.itemId || '');
  const rows = await prisma.inventoryMovement.findMany({
    where: itemId ? { itemId } : undefined,
    orderBy: { actedAt: 'desc' },
    take: 500,
  });
  // Purchase prices / write-off values ride on movement rows — a cost-blind
  // session gets the ledger with the money columns removed.
  // The Fleet Director reads this ledger on the wall (COST_READ_ROLES).
  if (!userSeesCostRead(req)) return res.json(rows.map((m: any) => { const { unitCost, value, ...visible } = m; return visible; }));
  res.json(rows);
});

// --- RESTOCK PERMISSION: the TM approves a shelf number going up -------------
//
// A reorder used to be a "Modify" on the shelf line: the buying desk typed a
// bigger number and the book agreed with it, with no purchase, no vendor and
// nobody's permission. Restocking is now a REQUEST — raised here, decided by
// the Transport Manager, and only an approved request moves the quantity. The
// PATCH below refuses a stock increase for everyone else, so the same rule
// holds even if a client skips the screen.
// THE SHELF IS THE STORE'S, the approval is the Transport Manager's. The
// store keepers were missing from their own raise list, so the one desk that
// actually sees a low shelf was 403 when it asked to top it up; the desks that
// DECIDE (TM, Platform Admin) stay out, on the same "the approver does not
// raise" rule the part requests follow.
const RESTOCK_RAISE_ROLES = ['Parts & Store', 'Parts and Store', 'Inventory', 'Inventory Manager', 'Head of Inventory', 'Store Floor Attendant', ...PROCUREMENT_ROLES];
/** The restock decision is the same authorization step, not a second rule. */
const RESTOCK_DECIDE_ROLES = REQUEST_AUTHORIZE_ROLES;

/** Each row carries the line's live shelf numbers, so the queue reads at a glance. */
async function restockRows(where?: any) {
  const rows = await prisma.restockRequest.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const items = rows.length
    ? await prisma.inventoryItem.findMany({
        where: { id: { in: rows.map((r: any) => r.itemId) } },
        select: { id: true, stock: true, unitCost: true, reorderLevel: true, status: true },
      })
    : [];
  const byId = new Map(items.map((i: any) => [i.id, i]));
  return rows.map((r: any) => {
    const item: any = byId.get(r.itemId);
    return {
      ...r,
      currentStock: item ? item.stock : null,
      reorderLevel: item ? item.reorderLevel : null,
      shelfStatus: item ? item.status : 'Removed',
      onShelf: !!item,
    };
  });
}

app.get('/api/restock-requests', authenticate, authorize(...RESTOCK_RAISE_ROLES, ...RESTOCK_DECIDE_ROLES, 'Parts & Store'), async (_req, res) => {
  try {
    res.json(await restockRows());
  } catch (err: any) {
    console.error('GET /api/restock-requests failed:', err?.message || err);
    res.status(500).json({ error: 'Server error' });
  }
});

/** Raise it: which line, how many, at what price, and why. */
app.post('/api/restock-requests', authenticate, authorize(...RESTOCK_RAISE_ROLES), async (req: any, res) => {
  try {
    const itemId = String(req.body?.itemId || '').trim();
    const quantity = Math.trunc(Number(req.body?.quantity));
    const rawPrice = req.body?.unitPrice;
    const unitPrice = rawPrice === undefined || rawPrice === null || rawPrice === '' ? null : Number(rawPrice);
    if (!itemId) return res.status(400).json({ error: 'Pick the shelf line you want to restock.' });
    if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'How many units should be added? Use a positive whole number.' });
    if (unitPrice !== null && (!Number.isFinite(unitPrice) || unitPrice < 0)) return res.status(400).json({ error: 'Unit price must be a non-negative number.' });
    const item = await prisma.inventoryItem.findUnique({ where: { id: itemId } });
    if (!item) return res.status(404).json({ error: 'That line is not on the shelf.' });
    // One open ask per line: two pending requests for the same part would let
    // the shelf take the same delivery twice.
    const open = await prisma.restockRequest.findFirst({ where: { itemId, status: 'Pending' } });
    if (open) {
      return res.status(409).json({ error: `${item.sku} already has a restock request waiting for the Transport Manager.` });
    }
    const row = await prisma.restockRequest.create({
      data: {
        itemId: item.id,
        sku: item.sku,
        itemName: item.name,
        quantity,
        unitPrice,
        note: String(req.body?.note || '').trim() || null,
        status: 'Pending',
        requestedBy: actingUser(req),
        requestedById: String(req.user?.id || '') || null,
      },
    });
    void notify(
      'Inventory',
      'Restock approval needed',
      `${actingUser(req)} asked to add ${quantity.toLocaleString()} × ${item.name} (${item.sku}) to the shelf — the line reads ${item.stock.toLocaleString()} today. Approve it on the Procurement Desk before anything is bought.`,
      'warning',
      'Transport Manager,Platform Admin',
      { module: 'Inventory', eventKey: 'inventory.restock_requested', refId: row.id, refLabel: item.sku, actionRoles: ['Transport Manager'] },
    );
    res.status(201).json({ ...row, currentStock: item.stock, reorderLevel: item.reorderLevel, shelfStatus: item.status, onShelf: true });
  } catch (err: any) {
    console.error('POST /api/restock-requests failed:', err?.message || err);
    res.status(500).json({ error: 'The restock request was not saved.' });
  }
});

/**
 * Decide it — and on approval, actually land the units.
 *
 * Approval is the only path that adds stock without a purchase row of its own:
 * it writes the movement, re-values the line by the weighted average (when a
 * price was given) and tells the desk that asked. Reject and withdraw change
 * nothing on the shelf.
 */
app.patch('/api/restock-requests/:id', authenticate, async (req: any, res) => {
  try {
    // WHO FIRST, WHAT SECOND. This route validated the decision before it
    // checked the seat, so a gate guard could probe the store's rules — and
    // get a 400 that reads like "your input was wrong" instead of "not your
    // desk". The raise roles cover the desk that may withdraw its own ask.
    const restockSeats = [...RESTOCK_DECIDE_ROLES, ...RESTOCK_RAISE_ROLES, ...INVENTORY_WRITE_ROLES];
    if (!heldRoles(req).some((r) => restockSeats.includes(r))) {
      return res.status(403).json({ error: 'Restock requests belong to the store and the desk that approves them.' });
    }
    const decision = String(req.body?.decision || '').trim();
    if (!['Approved', 'Rejected', 'Withdrawn'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be Approved, Rejected or Withdrawn.' });
    }
    const roles = heldRoles(req);
    const canDecide = roles.some((r) => RESTOCK_DECIDE_ROLES.includes(r));
    // DECIDE BEFORE LOOK. Approving or rejecting is the Transport Manager's, so
    // the store keeper who may raise and withdraw must be refused BEFORE the
    // lookup — otherwise the 404-versus-403 answer tells him which request ids
    // exist. Withdrawing stays after it, because it needs the row to know whose
    // ask this is.
    if (decision !== 'Withdrawn' && !canDecide) {
      return res.status(403).json({ error: 'Only the Transport Manager approves or rejects a restock.' });
    }
    const row = await prisma.restockRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Restock request not found.' });
    if (row.status !== 'Pending') return res.status(409).json({ error: `This request is already ${row.status.toLowerCase()}.` });
    const isRequester = row.requestedById && String(row.requestedById) === String(req.user?.id || '');
    if (decision === 'Withdrawn') {
      // The desk that asked may take it back; a manager may clear it too.
      if (!isRequester && !canDecide && !roles.some((r) => RESTOCK_RAISE_ROLES.includes(r))) {
        return res.status(403).json({ error: 'Only the desk that raised this request can withdraw it.' });
      }
      const withdrawn = await prisma.restockRequest.update({
        where: { id: row.id },
        data: { status: 'Withdrawn', decidedBy: actingUser(req), decidedAt: new Date(), decisionNote: String(req.body?.note || '').trim() || null },
      });
      return res.json({ ...withdrawn, currentStock: null, onShelf: false });
    }
    if (!canDecide) {
      return res.status(403).json({ error: 'Only the Transport Manager approves or rejects a restock.' });
    }
    const note = String(req.body?.note || '').trim() || null;
    if (decision === 'Rejected') {
      const rejected = await prisma.restockRequest.update({
        where: { id: row.id },
        data: { status: 'Rejected', decidedBy: actingUser(req), decidedAt: new Date(), decisionNote: note },
      });
      void notify(
        'Inventory',
        'Restock declined',
        `${actingUser(req)} declined the restock of ${row.quantity.toLocaleString()} × ${row.itemName} (${row.sku})${note ? ` — ${note}` : ''}.`,
        'error',
        'Procurement,Transport Manager',
        { module: 'Inventory', eventKey: 'inventory.restock_rejected', refId: row.id, refLabel: row.sku },
      );
      return res.json({ ...rejected, onShelf: false });
    }
    const item = await prisma.inventoryItem.findUnique({ where: { id: row.itemId } });
    if (!item) return res.status(409).json({ error: 'That shelf line has been removed — the request cannot be applied.' });
    const qty = Math.max(0, Math.trunc(row.quantity));
    const price = Number(row.unitPrice ?? 0) || 0;
    const existingQty = Math.max(0, item.stock);
    const existingCost = Number((item as any).currentWac ?? 0) || Number(item.unitCost ?? 0);
    // Same valuation rule as a purchase — and the same one function writes both
    // price columns.
    const stock = existingQty + qty;
    const updatedItem = await prisma.inventoryItem.update({
      where: { id: item.id },
      data: {
        stock,
        status: inventoryStatus(stock, item.reorderLevel),
        // The blend prices the shelf and the trucks; the delivery's own price is
        // what the market asked for it, kept apart for the next PO's budget.
        ...shelfCost({
          onShelf: existingQty,
          wac: existingCost,
          quantity: qty,
          unitCost: price,
          event: 'purchase',
          lastPurchase: (item as any).lastPurchasePrice,
        }),
      },
    });
    await writeMovement({
      itemId: item.id,
      itemName: item.name,
      sku: item.sku,
      kind: 'Purchase',
      quantity: qty,
      unitCost: price,
      value: qty * price,
      reference: `RST-${row.id.slice(0, 8).toUpperCase()}`,
      note: `Restock approved by ${actingUser(req)}${row.note ? ` — ${row.note}` : ''}`,
      actedBy: actingUser(req),
    });
    const approved = await prisma.restockRequest.update({
      where: { id: row.id },
      data: { status: 'Approved', decidedBy: actingUser(req), decidedAt: new Date(), decisionNote: note, appliedQty: qty },
    });
    void notify(
      'Inventory',
      'Restock approved',
      `${actingUser(req)} approved ${qty.toLocaleString()} × ${item.name} (${item.sku}). The shelf now reads ${stock.toLocaleString()}.`,
      'success',
      'Procurement,Transport Manager,Parts & Store',
      { module: 'Inventory', eventKey: 'inventory.restock_approved', refId: row.id, refLabel: item.sku },
    );
    res.json({ ...approved, currentStock: updatedItem.stock, reorderLevel: updatedItem.reorderLevel, shelfStatus: updatedItem.status, onShelf: true });
  } catch (err: any) {
    console.error('PATCH /api/restock-requests failed:', err?.message || err);
    res.status(500).json({ error: 'The restock decision was not saved.' });
  }
});

/**
 * Stock in from a vendor.
 *
 * The purchase price replaces the line's book price, so the shelf is always
 * valued at the most recent thing actually paid for it — the same rule the
 * diesel tank is valued by.
 */
app.post('/api/inventory/:id/purchase', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req, res) => {
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const qty = Math.floor(Number(req.body.qty ?? 0));
  if (!qty || qty <= 0) return res.status(400).json({ error: 'A purchase needs a quantity.' });
  // A restock from a cost-blind session books quantity only — the money side
  // (what was paid per unit) belongs to Procurement / TM, who post it on the
  // same line afterwards.
  /*
   * NO PRICE SENT IS NOT A PRICE (18 Nov 2026).
   *
   * This fell back to the line's blended cost, so an unpriced delivery was
   * booked as a purchase at the average — and the average was then written into
   * `lastPurchasePrice`, replacing the market price with an arithmetic one and
   * leaving the 15% price-rise alert measuring against a number nobody charged.
   * Silence stays silence: the units land at the blend, the market price stands.
   */
  const sentPrice = Number(req.body.unitPrice ?? 0);
  const unitPrice = Number.isFinite(sentPrice) && sentPrice > 0 ? sentPrice : 0;
  const effectivePrice = userSeesCost(req) ? unitPrice : 0;
  const vendor = String(req.body.vendor || '').trim();
  // Weighted average cost: the line's cost becomes the blend of everything
  // bought for it, so one expensive delivery cannot spike a truck's maintenance
  // file. The two price columns come from shelfCost(), never by hand.
  const existingQty = Math.max(0, item.stock);
  const existingCost = Number((item as any).currentWac ?? 0) || Number(item.unitCost ?? 0);
  const stock = item.stock + qty;
  const updated = await prisma.inventoryItem.update({
    where: { id: item.id },
    data: {
      stock,
      status: inventoryStatus(stock, item.reorderLevel),
      // Same two figures as an approved restock: the blend prices the shelf and
      // the trucks, the delivery's own price is the next PO's budget.
      ...shelfCost({
        onShelf: existingQty,
        wac: existingCost,
        quantity: qty,
        unitCost: effectivePrice,
        event: 'purchase',
        lastPurchase: (item as any).lastPurchasePrice,
      }),
      supplier: vendor || item.supplier,
    },
  });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: 'Purchase',
    quantity: qty,
    unitCost: effectivePrice,
    value: qty * effectivePrice,
    vendor,
    reference: String(req.body.reference || ''),
    note: String(req.body.note || ''),
    actedBy: actingUser(req),
  });
  // A vendor moving their price more than 15% above the line's existing cost is
  // flagged, not silently absorbed into the average.
  // MEASURED AGAINST THE LAST PURCHASE, NOT THE BLEND (18 Nov 2026): the blend
  // moves with every delivery, so comparing to it went quiet exactly when the
  // market was moving. The last price actually paid is the market's baseline.
  const priceBaseline = Number((item as any).lastPurchasePrice ?? 0) || existingCost;
  if (priceBaseline > 0 && effectivePrice > priceBaseline * 1.15) {
    const pct = Math.round(((effectivePrice - priceBaseline) / priceBaseline) * 100);
    await notify('Inventory', 'Vendor price increase', `${item.name}: ${vendor || 'the vendor'} moved the unit price from ${Math.round(priceBaseline).toLocaleString()} to ${Math.round(effectivePrice).toLocaleString()} (+${pct}%).`, 'warning', 'Head of Inventory,Transport Manager', { module: 'Inventory', eventKey: 'inventory.price_increase', refId: item.id, refLabel: item.name, actionRoles: ['Head of Inventory'] });
  }
  // Auto-reactivation: the shelf now covers a ticket that was paused for
  // procurement — hand it back to the store floor queue. The guard reads the
  // POST-purchase stock: `item` was fetched before this delivery was applied,
  // which is exactly the moment (bin empty, delivery just landed) the loop
  // exists for.
  const postStock = stock; // auto-reactivation reads the shelf AFTER the delivery
  if (postStock > 0) {
    // Oldest first, and every ticket the shelf now covers resumes — not just
    // the single oldest one. `coverable` stops the queue from promising more
    // than the shelf holds: a ticket too big for what arrived stays paused
    // until the next delivery.
    let coverable = stock;
    const paused = await prisma.inventoryRequisition.findMany({
      where: { itemId: item.id, status: 'Awaiting Procurement' },
      orderBy: { date: 'asc' },
    });
    for (const ticket of paused) {
      if (ticket.quantity > coverable) continue;
      coverable -= ticket.quantity;
      await prisma.inventoryRequisition.update({
        where: { id: ticket.id },
        data: { status: 'Awaiting Pickup' },
      });
      await notify('Inventory', 'Back in stock — handoff resumed', `${item.name} is back on the shelf; ${ticket.part} for ${ticket.truckReg} returned to the store floor queue.`, 'info', 'Inventory,Head of Inventory,Store Floor Attendant,Engineering', { module: 'Inventory', eventKey: 'inventory.reactivated', refId: ticket.id, refLabel: ticket.part, actionRoles: ['Head of Inventory', 'Store Floor Attendant', 'Inventory'] });
    }
  }
  res.json(userSeesCost(req) ? updated : stripCost(updated));
});

/** A correction that is neither a purchase nor an issue. */
app.post('/api/inventory/:id/adjust', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req, res) => {
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const delta = Math.trunc(Number(req.body.delta ?? 0));
  if (!delta) return res.status(400).json({ error: 'An adjustment needs a signed quantity.' });
  const stock = Math.max(0, item.stock + delta);
  const applied = stock - item.stock;
  const updated = await prisma.inventoryItem.update({
    where: { id: item.id },
    data: { stock, status: inventoryStatus(stock, item.reorderLevel) },
  });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: delta < 0 ? 'Write-off' : 'Adjustment',
    quantity: applied,
    unitCost: item.unitCost,
    value: Math.abs(applied) * item.unitCost,
    note: String(req.body.note || ''),
    reference: String(req.body.reference || ''),
    actedBy: actingUser(req),
  });
  res.json(userSeesCost(req) ? updated : stripCost(updated));
});

/**
 * The shelf, in bulk: upserted by SKU. Onboarding a store one part at a time is
 * why an empty shelf stays empty.
 */
app.post('/api/inventory/import', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req, res) => {
  const rows = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!rows.length) return res.status(400).json({ error: 'No rows to import.' });
  let created = 0;
  let updated = 0;
  const skipped: string[] = [];
  for (const row of rows) {
    const sku = String(row?.sku || '').trim();
    const name = String(row?.name || '').trim();
    if (!sku || !name) {
      skipped.push(name || sku || 'a row with no name or SKU');
      continue;
    }
    const existing = await prisma.inventoryItem.findUnique({ where: { sku } });
    const stock = Math.trunc(Number(row.stock ?? 0)) || 0;
    const rawReorder = row.reorderLevel;
    const reorderLevel =
      rawReorder === undefined || rawReorder === null || String(rawReorder).trim() === ''
        ? (existing?.reorderLevel ?? 5)
        : Math.trunc(Number(rawReorder)) || 0;
    const text = (value: unknown) => String(value ?? '').trim();
    const data = {
      name,
      // A sheet that omits a column never erases what the shelf already knows:
      // only the values it actually carries are written.
      category: text(row.category) || existing?.category || 'General',
      stock,
      reorderLevel,
      // The money side belongs to Procurement / TM. A cost-blind upload (the
      // store's) keeps the price the shelf already had instead of zeroing it.
      // An upload states an absolute price, so it corrects the blend; it is not
      // a delivery and cannot claim to be the last one.
      ...shelfCost({
        onShelf: existing?.stock ?? 0,
        wac: Number((existing as any)?.currentWac ?? 0) || Number(existing?.unitCost ?? 0),
        quantity: 0,
        unitCost: userSeesCost(req)
          ? Number(row.unitCost ?? 0) || 0
          : Number(existing?.unitCost ?? 0) || 0,
        event: 'correction',
        lastPurchase: (existing as any)?.lastPurchasePrice,
      }),
      location: text(row.location) || existing?.location || 'Main Store',
      supplier: text(row.supplier) || existing?.supplier || '',
      vehicleCompatibility:
        text(row.vehicleCompatibility ?? row.compatibility) || existing?.vehicleCompatibility || '',
      status: inventoryStatus(stock, reorderLevel),
    };
    // The bucket is decided here so no report has to guess, and a sheet that
    // moves a price leaves a ledger row: a revaluation is money moving on the
    // books and the ledger has to be able to explain it. Without this the WAC
    // audit cannot rebuild the very lines that moved most.
    const costCategory = storeCostCategory(name, sku);
    const beforeCost = Number(existing?.unitCost ?? 0) || 0;
    const afterCost = Number((data as any).unitCost ?? 0) || 0;
    if (existing) {
      await prisma.inventoryItem.update({ where: { sku }, data: { ...data, costCategory } });
      updated += 1;
      if (Math.abs(afterCost - beforeCost) > 0.005) {
        await writeMovement({
          itemId: (existing as any).id,
          itemName: name,
          sku,
          kind: 'Adjustment',
          quantity: 0,
          unitCost: afterCost,
          value: Math.round(stock * (afterCost - beforeCost) * 100) / 100,
          note: 'Sheet upload repriced the line',
          actedBy: (req as any).user?.name || 'Import',
          costCategory,
        });
      }
    } else {
      await prisma.inventoryItem.create({ data: { sku, ...data, costCategory } });
      created += 1;
    }
  }
  res.json({ created, updated, skipped });
});

/**
 * THE CAP RIDES WITH THE TICKET.
 *
 * The desk names a truck by both numbers — P068 and GGE90YK — so every parts
 * list is stamped with the pair (`capNumber`, `truckLabel`) instead of leaving
 * each screen to look it up. The stored truckReg stays exactly as filed, so the
 * register, the handoff and the truck's cost keep matching. A client that only
 * prints truckReg can be fixed by printing truckLabel instead, with no second
 * request.
 */
async function withTruckLabels(rows: any[], plateField: string = 'truckReg'): Promise<any[]> {
  if (!rows.length) return rows;
  const norm = (v: any) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const trucks = await prisma.truck.findMany({ select: { registration: true, cabId: true } });
  const fleet = trucks
    .map((t: any) => ({
      reg: String(t.registration || '').trim(),
      key: norm(t.registration),
      cap: String(t.cabId || '').trim(),
    }))
    .filter((t) => t.reg && t.key.length >= 5);
  const capByPlate = new Map(fleet.map((t) => [t.key, t.cap]));
  return rows.map((r: any) => {
    const plate = String(r[plateField] || '').trim();
    // A fuel draw has its plate typed by hand: "P088 - KRD986YM", "p 088".
    // Exact first, then a truck whose registration is written inside the value.
    const key = norm(plate);
    let cap = capByPlate.get(key) || '';
    let reg = plate;
    if (!cap) {
      // A GAS DRAW IS NAMED BY ITS CAP NUMBER (owner word, 17 Nov 2026): the typed
      // value may be P068, not a plate. Match the register by cap before giving up.
      const byCap = fleet.find((t) => t.cap && norm(t.cap) === key);
      if (byCap) {
        cap = byCap.cap;
        reg = byCap.reg;
      }
    }
    if (!cap) {
      const hit = fleet.find((t) => key.includes(t.key));
      if (hit) {
        cap = hit.cap;
        reg = hit.reg;
      }
    }
    return {
      ...r,
      capNumber: cap || null,
      truckLabel: cap ? cap + ' (' + reg + ')' : plate,
    };
  });
}

/**
 * EVERY ITEM CARRIES ITS CODE (owner word, 25 Nov 2026).
 *
 * A part request names the part in words — "Power Steering Pump Howo" — while
 * the shelf, the picking list and the storeman know the same part as SP0447.
 * The history had the words but never the code, so two desks could not point at
 * the same line. The code is stamped on every row here, from the store item the
 * line was drawn from; a legacy line with no shelf item simply has none.
 */
async function withItemCodes(rows: any[]): Promise<any[]> {
  if (!rows.length) return rows;
  const ids = [...new Set(rows.map((r: any) => String(r.itemId || '')).filter(Boolean))];
  if (!ids.length) return rows.map((r: any) => ({ ...r, itemSku: null }));
  const items = await prisma.inventoryItem.findMany({
    where: { id: { in: ids } },
    select: { id: true, sku: true },
  });
  const skuById = new Map(items.map((i: any) => [i.id, String(i.sku || '').trim()]));
  return rows.map((r: any) => ({ ...r, itemSku: skuById.get(String(r.itemId || '')) || null }));
}

app.get('/api/inventory-requisitions', authenticate, async (_req, res) => {
  const rows = await prisma.inventoryRequisition.findMany({ orderBy: { createdAt: 'desc' } });
  res.json(await withItemCodes(await withTruckLabels(rows)));
});
app.post('/api/inventory-requisitions', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Parts & Store', 'Parts and Store', 'Inventory', ...PROCUREMENT_ROLES), async (req: any, res) => {
  // REQUISITION-CREATE-WHITELIST: only the ticket's own fields are writable at
  // raise time. Passing req.body straight through let any caller fabricate the
  // audit columns the chain is supposed to write — handoffAt, signature,
  // pickedBy, reviewedBy, a forged status — from a raw unauthorised POST.
  const REQ_FIELDS = ['workOrder', 'truckReg', 'mechanic', 'part', 'itemId', 'quantity', 'reason', 'unitCost', 'decisionNote', 'requestGroup', 'description', 'targetType'];
  const body = req.body || {};
  const data: any = {};
  for (const key of REQ_FIELDS) if (body[key] !== undefined) data[key] = body[key];
  for (const required of ['workOrder', 'truckReg', 'mechanic', 'part', 'quantity', 'reason']) {
    if (data[required] === undefined || data[required] === null || String(data[required]).trim() === '') {
      return res.status(400).json({ error: `${required} is required to raise a requisition.` });
    }
  }
  // THE APPROVER DOES NOT RAISE. The board hides Request Part from the Head of
  // Engineering and the Engineering Manager because they decide those very
  // requests — but the API accepted a raw POST from either seat, so the chain
  // had a hole: an approver could raise a ticket he then signs off himself.
  // Refused only when the account holds NO raising role, so a multi-role desk
  // that also works the workshop keeps its own raise button.
  const held: string[] = Array.isArray(req.user?.roles) ? req.user.roles : [req.user?.role];
  const approverOnly = held.length > 0 && held.every((r: string) =>
    ['Head of Engineering', 'Engineering Manager'].includes(r),
  );
  if (approverOnly) {
    return res.status(403).json({
      error: 'The Head of Engineering decides requests — he does not raise them. The workshop raises; you approve.',
    });
  }
  /**
   * A RAISED REQUEST ARRIVES ON THE HEAD OF ENGINEERING'S DESK.
   *
   * The row used to take the column default ('Pending'), which the review
   * endpoint treats as already decided — so maintenance raised a part, the bell
   * rang, and the request could never be approved. The chain starts here.
   */
  const created = await prisma.inventoryRequisition.create({
    data: { ...data, status: 'Awaiting HOE Review' },
  });
  // A REQUEST THAT IS RAISED MUST BE HEARD. This route used to insert the row
  // and answer 200: the ticket existed, the store's queue showed it, and no
  // bell anywhere moved — so the ticket was only found by opening the screen it
  // happened to be on. Every raise is now filed on the Head of Engineering's
  // desk, the first seat the chain actually waits on.
  //
  // NOT the Transport Manager (owner word, 17 Nov 2026): he is told when
  // Engineering has cleared the ask, never before — a raise copied to him read
  // on his bell as a decision that had reached him while it still sat with the
  // department.
  await notify(
    'Engineering',
    'Parts request raised',
    `${created.part} ×${created.quantity} for ${created.truckReg} — raised by ${created.mechanic || 'the workshop'}${created.reason ? ': ' + created.reason : ''}.`,
    'info',
    'Head of Engineering,Engineering Manager,Platform Admin',
    {
      module: 'Engineering',
      eventKey: 'engineering.parts_raised',
      refId: created.requestGroup || created.id,
      refLabel: created.truckReg,
      actionRoles: ['Head of Engineering', 'Engineering Manager'],
    },
  );
  res.json(created);
});
/**
 * A PARTNER'S OWN DRAW ON THE STORE (owner word, 24 Nov 2026).
 *
 * A partner could raise a haulage request and its own diesel; spare parts,
 * lubricants and tyres had no door for them at all. They do now: the company
 * picks a shelf line by its code, says how many and for which truck, and the
 * ticket is born on the Transport Manager's approval desk (Awaiting Admin
 * Approval). From there it is the SAME chain as every other parts request —
 * TM authorises, the store picks and hands over, the delivery note prints.
 *
 * The group is tagged PR-… so the partner's portal can list exactly their own
 * asks, and the ticket names the COMPANY as the raiser and the receiver: the
 * store must know it is handing parts to a partner, not one of our mechanics.
 */
const PARTNER_STORE_ROLES = ['Customer Portals (External)', 'Partner Requester'];

app.get('/api/partner/store-requests', authenticate, authorize(...PARTNER_STORE_ROLES), async (req: any, res) => {
  try {
    const company = await partnerCompanyForUser(req.user.id, req.user.email, 'Customer Portals (External)');
    const rows = await prisma.inventoryRequisition.findMany({
      where: {
        requestGroup: { startsWith: 'PR-' },
        ...(company ? { recipient: company } : {}),
      },
      orderBy: { date: 'desc' },
      take: 100,
    });
    res.json(rows.map((r: any) => ({ ...stripCost(r) })));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/partner/store-requests', authenticate, authorize(...PARTNER_STORE_ROLES), async (req: any, res) => {
  const itemId = String(req.body?.itemId || '').trim();
  const quantity = Math.trunc(Number(req.body?.quantity || 0));
  const reason = String(req.body?.reason || '').trim();
  const truckReg = String(req.body?.truckReg || '').trim();
  const targetType = ['Truck Head', 'Truck Tail', 'Workshop'].includes(String(req.body?.targetType || ''))
    ? String(req.body.targetType)
    : 'Truck Head';
  if (!itemId) return res.status(400).json({ error: 'Pick the part from the store list.' });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'How many units do you need?' });
  if (targetType !== 'Workshop' && !truckReg) return res.status(400).json({ error: 'Which truck is this for?' });
  const item = await prisma.inventoryItem.findUnique({ where: { id: itemId } });
  if (!item) return res.status(404).json({ error: 'That shelf line no longer exists — pick it again.' });
  const company =
    (await partnerCompanyForUser(req.user.id, req.user.email, 'Customer Portals (External)')) || 'Partner';
  const group = 'PR-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  try {
    const created = await prisma.inventoryRequisition.create({
      data: {
        workOrder: '',
        truckReg: targetType === 'Workshop' ? 'WORKSHOP' : truckReg,
        mechanic: company,
        part: item.name,
        itemId: item.id,
        quantity,
        reason: reason || `Partner store request — ${item.sku}`,
        // Priced at the shelf's own weighted average, server-side: the partner
        // never quotes a price and the store never sees one.
        unitCost: Number((item as any).currentWac ?? item.unitCost ?? 0),
        status: 'Awaiting Admin Approval',
        requestGroup: group,
        description: reason || `Partner request for ${item.name}`,
        targetType,
        recipient: company,
      },
    });
    await notify(
      'Engineering',
      'Partner store request — approval needed',
      `${company} asked for ${item.name} (${item.sku}) ×${quantity}${truckReg ? ' for ' + truckReg : ''} — ${group}.`,
      'warning',
      'Transport Manager,Platform Admin',
      {
        module: 'Engineering',
        eventKey: 'engineering.partner_parts_request',
        refId: group,
        refLabel: truckReg || company,
        actionRoles: ['Transport Manager'],
      },
    );
    res.status(201).json(stripCost(created as any));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/inventory-requisitions/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager', 'Parts & Store', 'Parts and Store', 'Inventory', ...PROCUREMENT_ROLES), async (req, res) => {
  // REQUISITION-EDIT-WHITELIST: the screens edit the ticket's own words — the
  // decision (status / decisionNote) or the request's own lines. Identity and
  // audit columns are never client-writable, so a stray client cannot rewrite
  // the queue's bookkeeping.
  const EDITABLE_REQUEST_FIELDS = ['status', 'decisionNote', 'quantity', 'reason', 'part', 'mechanic', 'truckReg', 'workOrder', 'description', 'targetType', 'requestGroup', 'reviewedBy', 'reviewedAt'];
  const body = req.body || {};
  const data: any = {};
  for (const key of EDITABLE_REQUEST_FIELDS) {
    if (body[key] !== undefined) data[key] = body[key];
  }
  // A ticket becomes Released (parts issued) through the store's sign-off, or
  // when the Transport Manager approves a line the store does not stock.
  // Anything else must travel the chain, so a stray write cannot skip it.
  if (data.status === 'Released') {
    const current = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.id } });
    if (!current || !['Pending', 'Awaiting Admin Approval'].includes(current.status)) {
      return res.status(400).json({ error: 'This ticket has already moved down the line.' });
    }
  }
  // The same authorization gate on the plain PATCH: a status write straight to
  // the pickup/procurement queue IS the TM's approval, whatever the route.
  if (['Awaiting Pickup', 'Awaiting Procurement'].includes(String(data.status))) {
    const currentRow = await prisma.inventoryRequisition.findUnique({
      where: { id: req.params.id },
      select: { status: true },
    });
    const alreadyAuthorized = ['Awaiting Pickup', 'Awaiting Procurement', 'Released', 'Received'].includes(
      String(currentRow?.status ?? ''),
    );
    if (!alreadyAuthorized && !canAuthorizeRequest(req)) {
      return res.status(403).json({
        error: 'Only the Transport Manager authorizes a parts request — maintenance raises it and tracks it.',
      });
    }
  }
  /**
   * THE ASK IS THE RAISER'S OWN.
   *
   * Before the chain decides it, only the maintainer who wrote the request may
   * rewrite its part, count or description — the workshop's typo is the
   * workshop's to fix. The desks that decide (HOE, TM, admin) keep their
   * correction, and once a line is past review nobody edits it at all.
   */
  const beforeEdit = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.id } });
  if (beforeEdit && ['Pending', 'Awaiting HOE Review'].includes(String(beforeEdit.status))) {
    const by = actingUser(req);
    const managerSeat = canAuthorizeRequest(req) || isEngineeringReviewer(req.user);
    if (!managerSeat && beforeEdit.mechanic && String(beforeEdit.mechanic).trim() !== by) {
      return res.status(403).json({
        error: `That request was raised by ${beforeEdit.mechanic} — only they can change it.`,
      });
    }
  }
  const prior = data.status
    ? await prisma.inventoryRequisition.findUnique({ where: { id: req.params.id }, select: { status: true } })
    : null;
  // A status write that carries a line past review IS the Transport Manager's
  // authorization, so it carries his stamp too — whichever door the desk used.
  if (
    canAuthorizeRequest(req) &&
    ['Awaiting Pickup', 'Awaiting Procurement', 'Released'].includes(String(data.status)) &&
    ['Pending', 'Awaiting Admin Approval'].includes(String(prior?.status ?? ''))
  ) {
    data.tmApprovedBy = actingUser(req);
    data.tmApprovedAt = new Date();
  }
  const updated = await prisma.inventoryRequisition.update({ where: { id: req.params.id }, data });
  // A REQUEST THAT REACHES THE TM MUST TELL HIM. Moving a line into his
  // approval queue was a silent UPDATE, so the ticket sat in his list while his
  // bell stayed empty and the store assumed he had been told. The hand-off into
  // his queue is now a notification addressed to him with actionRoles set.
  if (
    String(updated.status) === 'Awaiting Admin Approval' &&
    String(prior?.status ?? '') !== 'Awaiting Admin Approval'
  ) {
    await notify(
      'Engineering',
      'Parts request waiting for your approval',
      `${updated.part} ×${updated.quantity} for ${updated.truckReg}${updated.reason ? ' — ' + updated.reason : ''} reached the Transport Manager's queue.`,
      'warning',
      'Transport Manager,Platform Admin',
      {
        module: 'Engineering',
        eventKey: 'engineering.parts_tm_approval',
        refId: updated.requestGroup || updated.id,
        refLabel: updated.truckReg,
        actionRoles: ['Transport Manager'],
      },
    );
  }
  res.json(updated);
});

/**
 * A grouped engineering request: ONE header (target + description) with MANY
 * store lines, the way the approved design raises it.
 *
 * Every line is its own row (the store picks, signs and prices lines
 * independently) sharing a requestGroup, and every line lands on the Head of
 * Engineering's desk as Awaiting HOE Review — never directly with the store.
 */
app.post('/api/inventory-requisitions/group', authenticate, authorize('Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Parts & Store', 'Parts and Store', 'Inventory', 'Procurement'), async (req: any, res) => {
  const targetType = String(req.body?.targetType || '').trim();
  const truckReg = String(req.body?.truckReg || '').trim();
  const description = String(req.body?.description || '').trim();
  const requestedBy = String(req.body?.requestedBy || req.user?.name || '').trim();
  const recipient = String(req.body?.recipient || '').trim();
  const workOrder = String(req.body?.workOrder || '').trim();
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  // RENOVATING joins the three under one rule (owner, 30 Nov 2026): like the
  // workshop, it is not tied to a truck — the parts go to the renovation work.
  const UNTRUCKED_TARGETS = ['Workshop', 'Renovating'];
  const isUntrucked = UNTRUCKED_TARGETS.includes(targetType);
  if (!['Truck Head', 'Truck Tail', ...UNTRUCKED_TARGETS].includes(targetType)) return res.status(400).json({ error: 'targetType must be Truck Head, Truck Tail, Workshop or Renovating.' });
  if (!isUntrucked && !truckReg) return res.status(400).json({ error: 'Choose the truck this request is for.' });
  if (!description) return res.status(400).json({ error: 'Describe what the parts are needed for.' });
  if (!lines.length) return res.status(400).json({ error: 'Add at least one part line.' });
  // REPAIR GOES TO THE HEAD OF ENGINEERING; OILS GO TO THE TM (owner word,
  // 14 Nov 2026). Only a truck-repair request needs the workshop's verdict — a
  // request for diesel, gas or oils is stock the store keeps and the TM pays
  // for, so it starts on his queue. The routing reads the shelf line behind
  // every row: a line with no shelf item is repair work, never an oil.
  const lineItemIds = lines
    .map((l: any) => String(l?.itemId || '').trim())
    .filter(Boolean);
  const shelfRows = lineItemIds.length
    ? await prisma.inventoryItem.findMany({ where: { id: { in: lineItemIds } } })
    : [];
  const isOilLine = (line: any) => {
    const item = shelfRows.find((i: any) => i.id === String(line?.itemId || ''));
    if (!item) return false;
    return /lubricant|oil|grease/i.test(String(item.category) + ' ' + String(item.name));
  };
  const oilOnly = lines.every(isOilLine);
  // ENGINEERING FIRST, ALWAYS (owner word, 17 Nov 2026). A store request that
  // happened to be all oils went straight to the Transport Manager, skipping the
  // Head of Engineering. Every request the store raises now passes Engineering's
  // review before the TM sees it; `oilOnly` only words the alert.
  const initialStatus = 'Awaiting HOE Review';
  const group = 'EG-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  try {
    const created = [];
    for (const line of lines) {
      const part = String(line?.part || '').trim();
      const quantity = Math.trunc(Number(line?.quantity));
      if (!part || !Number.isFinite(quantity) || quantity <= 0) continue;
      created.push(await prisma.inventoryRequisition.create({
        data: {
          workOrder,
          truckReg: targetType === 'Workshop' ? 'WORKSHOP' : targetType === 'Renovating' ? 'RENOVATION' : truckReg,
          mechanic: requestedBy,
          part,
          itemId: String(line?.itemId || '') || null,
          quantity,
          reason: String(line?.reason || '').trim(),
          unitCost: Number(line?.unitCost) || 0,
          // STORE-RAISES (owner word, 14 Nov 2026): the store logs what the
          // workshop asked for. Repair parts wait on the Head of Engineering's
          // approval first; oils and fuel are the TM's alone.
          status: initialStatus,
          requestGroup: group,
          description,
          targetType,
          recipient: recipient || null,
        },
      }));
    }
    if (!created.length) return res.status(400).json({ error: 'No valid part line was supplied.' });
    // The decision now belongs to the Engineering Manager's account, so his
    // roles carry the actionable badge — not the workshop that raised it.
    await notify(
      'Engineering',
      oilOnly ? 'Oil request raised — HOE approval needed' : 'Parts request raised — HOE approval needed',
      `${group} • ${created.length} line(s) for ${targetType === 'Workshop' ? 'the workshop' : targetType === 'Renovating' ? 'the renovation' : truckReg}: ${description} — logged by ${requestedBy}.`,
      'warning',
      // Not the Transport Manager: he is told when Engineering has cleared the
      // ask, never before (owner word, 17 Nov 2026). The store that raised it
      // keeps its own copy.
      'Head of Engineering,Engineering Manager,Platform Admin,Parts & Store',
      {
        module: 'Engineering',
        eventKey: 'engineering.parts_submitted',
        refId: group,
        refLabel: truckReg || (targetType === 'Renovating' ? 'Renovation' : 'Workshop'),
        actionRoles: ['Head of Engineering', 'Engineering Manager'],
      },
    );
    res.status(201).json({ group, lines: created });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * CORRECTING THE ASK — the manager puts a part back on a ticket.
 *
 * Same group, same ticket number, same place in the chain: the new line joins
 * the stage the rest of the group already sits at, so an addition never resets
 * the approvals the request has already collected.
 */
/**
 * THE STORE CORRECTS ITS OWN PAPER — AND ONLY BEFORE THE VERDICT.
 *
 * The store types a request in from the workshop's handwritten list, so it is
 * the seat that owns a wrong part, count or description UNTIL the Head of
 * Engineering rules on the ask. Admitted to the line routes, a store-only seat
 * is held to that window: once the request has left Awaiting HOE Review, the
 * paper is the approver's and the store may no longer rewrite it.
 */
function storeEditWindowOnly(user: any): boolean {
  const held = heldRoles({ user });
  const engineering = held.some((r) =>
    ['Head of Engineering', 'Engineering Manager', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Platform Admin', 'Transport Manager'].includes(r),
  );
  const store = held.some((r) =>
    ['Parts & Store', 'Parts and Store', 'Inventory', 'Inventory Manager', 'Head of Inventory', 'Store Floor Attendant'].includes(r),
  );
  return store && !engineering;
}

app.post('/api/inventory-requisitions/group/:group/lines', authenticate, authorize('Platform Admin', 'Transport Manager', 'Head of Engineering', 'Engineering Manager', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Parts & Store', 'Parts and Store', 'Inventory'), async (req: any, res) => {
  const group = String(req.params.group || '').trim();
  const anchorRow = await prisma.inventoryRequisition.findFirst({ where: { requestGroup: group } });
  if (!anchorRow) return res.status(404).json({ error: 'That request no longer exists.' });
  const OPEN = ['Pending', 'Awaiting HOE Review', 'Awaiting Admin Approval'];
  if (!OPEN.includes(anchorRow.status)) {
    return res.status(409).json({ error: `${group} is already ${anchorRow.status.toLowerCase()} — parts cannot be added now.` });
  }
  if (storeEditWindowOnly(req.user) && !['Pending', 'Awaiting HOE Review'].includes(anchorRow.status)) {
    return res.status(403).json({ error: 'The Head of Engineering has already approved this request — the store can no longer change its parts.' });
  }
  const part = String(req.body?.part || '').trim();
  const quantity = Math.trunc(Number(req.body?.quantity));
  if (!part) return res.status(400).json({ error: 'Name the part being added.' });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'Quantity must be at least 1.' });
  const created = await prisma.inventoryRequisition.create({
    data: {
      workOrder: anchorRow.workOrder,
      truckReg: anchorRow.truckReg,
      mechanic: String(req.user?.name || anchorRow.mechanic || ''),
      part,
      itemId: String(req.body?.itemId || '') || null,
      quantity,
      reason: anchorRow.reason || anchorRow.description || '',
      unitCost: Number(req.body?.unitCost) || 0,
      status: anchorRow.status,
      requestGroup: group,
      description: anchorRow.description,
      targetType: anchorRow.targetType,
    },
  });
  res.status(201).json(created);
});

/**
 * TAKING A PART OFF THE ASK — one line, not the whole ticket.
 *
 * Refused once the store already worked the line (released or awaiting pickup)
 * and refused when it is the last part left: an empty request is not a request,
 * and the whole-ticket withdrawal is the route that also hands the truck back.
 */
app.delete('/api/inventory-requisitions/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Head of Engineering', 'Engineering Manager', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Parts & Store', 'Parts and Store', 'Inventory'), async (req: any, res) => {
  const id = String(req.params.id);
  const row = await prisma.inventoryRequisition.findUnique({ where: { id } });
  if (!row) return res.status(404).json({ error: 'That part is no longer on the request.' });
  if (['Released', 'Awaiting Pickup', 'Awaiting Procurement'].includes(row.status)) {
    return res.status(409).json({ error: 'The store has already worked this part — it cannot be taken off now.' });
  }
  if (storeEditWindowOnly(req.user) && !['Pending', 'Awaiting HOE Review'].includes(row.status)) {
    return res.status(403).json({ error: 'The Head of Engineering has already approved this request — the store can no longer take parts off it.' });
  }
  if (row.requestGroup) {
    const left = await prisma.inventoryRequisition.count({ where: { requestGroup: row.requestGroup } });
    if (left <= 1) {
      return res.status(409).json({ error: 'A request needs at least one part — delete the whole request instead.' });
    }
  }
  await prisma.inventoryRequisition.delete({ where: { id } });
  res.json({ ok: true });
});

/**
 * The Head of Engineering's verdict on a grouped request: validate (optionally
 * correcting quantities / names first) and pass it to the Transfer Manager, or
 * decline it with a reason. Only Awaiting HOE Review groups can be decided —
 * the status machine, not the role list, enforces the order.
 */
// HOE-APPROVE-ONLY: the review verdict belongs to the Engineering Manager's
// account — the workshop role raises requests but does not decide them.
/**
 * THE VERDICT — validate or decline what the workshop raised.
 *
 * THE HEAD OF ENGINEERING DECIDES ENGINEERING (owner word, 17 Nov 2026: "Head
 * of engineering should approve first"). The Transport Manager was admitted
 * here beside the department's own seats, so the same person could validate an
 * oil or diesel ask as Engineering AND authorise it as Transport Manager — the
 * two-step chain became one hand. He authorises what Engineering has already
 * cleared; the review belongs to the department.
 */
const HOE_DECIDER_ROLES = ['Head of Engineering', 'Engineering Manager', 'Platform Admin'];
function isEngineeringReviewer(user: any): boolean {
  // heldRoles, like every other seat test: a token whose `roles` is a string or
  // empty still resolves to the seat it carries.
  return heldRoles({ user }).some((r) => HOE_DECIDER_ROLES.includes(r));
}
/**
 * THE DEPARTMENT'S DOOR — who may work its handover and review routes.
 *
 * The workshop files and RECEIVES (its own word that a part reached the truck),
 * the managers validate, the platform owner supervises, and the Transport
 * Manager may counter-sign a delivery he reads as oversight. Admission here is
 * not a verdict: the review routes then require HOE_DECIDER_ROLES.
 */
// The workshop's door. The Transport Manager is NOT here: receiving a part is
// the workshop's signature, not the authorising desk's second nod (owner word,
// 20 Nov 2026 — his queue reads the handover and offers only Make Available).
const ENGINEERING_DOOR_ROLES = [
  'Engineering',
  'Engineering & Maintenance',
  'Engineering and Maintenance',
  'Head of Engineering',
  'Engineering Manager',
  'Platform Admin',
];
// HOE-DECIDES-ONCE — see the review routes below.
async function settleHoeNotices(refId: string) {
  try {
    // ONLY THE REVIEW ASKS. This used to settle every actionable row on the
    // refId, so a later notice about the same request (the TM approval, a
    // decline, a re-raise) lost its action flag because of an older decision.
    await prisma.notification.updateMany({
      where: {
        refId,
        actionRequired: true,
        actionRoles: { hasSome: ['Head of Engineering', 'Engineering Manager'] },
        eventKey: { in: ['engineering.parts_raised', 'engineering.parts_submitted', 'fuel.hoe_review_needed'] },
      },
      data: { actionRequired: false },
    });
  } catch (e: any) {
    console.error('[hoe] could not settle notices for ' + refId + ':', e?.message || e);
  }
}
const hoeWhen = (d: any) => {
  const t = d ? new Date(d) : null;
  return t && !Number.isNaN(t.getTime()) ? ' on ' + t.toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
};
app.post('/api/inventory-requisitions/group/:group/review', authenticate, authorize(...HOE_DECIDER_ROLES), async (req: any, res) => {
  const group = String(req.params.group);
  const approve = req.body?.approve !== false;
  const note = String(req.body?.note || '').trim();
  const mods = Array.isArray(req.body?.lines) ? req.body.lines : [];
  try {
    const rows = await prisma.inventoryRequisition.findMany({ where: { requestGroup: group } });
    if (!rows.length) return res.status(404).json({ error: 'Request group not found.' });
    if (rows.some((r) => r.status !== 'Awaiting HOE Review')) {
      const done = rows.find((r) => r.reviewedBy) || rows[0];
      return res.status(409).json({
        error: done.reviewedBy
          ? 'Already ' + (done.status === 'Rejected' ? 'declined' : 'approved') + ' by ' + done.reviewedBy + hoeWhen(done.reviewedAt) + ' — nothing more to do here.'
          : 'This request has already been reviewed.',
        reviewedBy: done.reviewedBy || null,
      });
    }
    if (!approve && !note) return res.status(400).json({ error: 'A reason is required to decline the request.' });
    const by = actingUser(req);
    const now = new Date();
    const claim = await prisma.inventoryRequisition.updateMany({
      where: { requestGroup: group, status: 'Awaiting HOE Review' },
      data: { status: approve ? 'Awaiting Admin Approval' : 'Rejected', reviewedBy: by, reviewedAt: now, decisionNote: note || null },
    });
    if (claim.count === 0) {
      const done = await prisma.inventoryRequisition.findFirst({ where: { requestGroup: group } });
      return res.status(409).json({
        error: 'Already ' + (done?.status === 'Rejected' ? 'declined' : 'approved') + ' by ' + (done?.reviewedBy || 'another Head of Engineering') + hoeWhen(done?.reviewedAt) + ' — nothing more to do here.',
        reviewedBy: done?.reviewedBy || null,
      });
    }
    if (approve) {
      for (const row of rows) {
        const mod = mods.find((m: any) => String(m?.id) === row.id);
        if (!mod) continue;
        const data: any = {};
        if (String(mod.part || '').trim()) data.part = String(mod.part).trim();
        const q = Math.trunc(Number(mod.quantity));
        if (Number.isFinite(q) && q > 0) data.quantity = q;
        if (Object.keys(data).length) await prisma.inventoryRequisition.update({ where: { id: row.id }, data });
      }
    }
    await settleHoeNotices(group);
    const head = rows[0];
    await notify('Engineering', approve ? 'Parts request validated — TM approval needed' : 'Parts request declined by HOE', `${group} for ${head.truckReg}: ${head.description || head.reason} — ${approve ? 'validated by ' + by + ', awaiting the Transport Manager.' : 'declined: ' + note}`, approve ? 'info' : 'warning', 'Transport Manager,Engineering,Platform Admin,Parts & Store', { module: 'Engineering', eventKey: approve ? 'engineering.hoe_approved' : 'engineering.hoe_declined', refId: group, refLabel: head.truckReg, actionRoles: approve ? ['Transport Manager'] : [] });
    res.json({ ok: true, group, approved: approve, count: rows.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * WITHDRAWN IN ERROR — the request goes, and the truck comes back.
 *
 * A maintainer who raised the wrong part (or the wrong truck) had no way out:
 * the ticket sat on the Transport Manager's queue asking him to authorize stock
 * for a job that was never real. Withdrawing now cancels the group before the
 * chain decides it, takes it off the TM's queue, hands the truck back to the
 * road when nothing else holds it, and tells the TM what happened and why.
 *
 * The truck is only released when nothing else keeps it in the yard: another
 * outstanding part, or a repair job the workshop has not closed. Deleting a
 * parts request must never put an unrepaired truck back on the road.
 */
app.post(
  '/api/inventory-requisitions/group/:group/withdraw',
  authenticate,
  authorize(
    // STORE-DELETE: the store can withdraw what it raised in error.
    'Parts & Store',
    'Parts and Store',
    'Inventory',
    'Inventory Manager',
    'Head of Inventory',
    'Store Floor Attendant',
    'Engineering',
    'Engineering & Maintenance',
    'Engineering and Maintenance',
    'Head of Engineering',
    'Engineering Manager',
    'Platform Admin',
    'Transport Manager',
  ),
  async (req: any, res) => {
    const group = String(req.params.group);
    try {
      const rows = await prisma.inventoryRequisition.findMany({ where: { requestGroup: group } });
      if (!rows.length) return res.status(404).json({ error: 'Request group not found.' });
      const by = actingUser(req);
      const storeSeat = ['Parts & Store', 'Parts and Store', 'Inventory', 'Inventory Manager', 'Head of Inventory', 'Store Floor Attendant'].some((r) => (req.user?.roles || [req.user?.role]).includes(r));
      const managerSeat = canAuthorizeRequest(req) || isEngineeringReviewer(req.user) || storeSeat;
      const raisedByMe = rows.every((r) => !r.mechanic || String(r.mechanic).trim() === by);
      if (!managerSeat && !raisedByMe) {
        return res.status(403).json({ error: 'Only the maintainer who raised a request can withdraw it.' });
      }
      const decided = rows.find((r) => !['Pending', 'Awaiting HOE Review', 'Awaiting Admin Approval'].includes(String(r.status)));
      if (decided) {
        return res.status(400).json({
          error: `${decided.part} has already moved past review — ask the store to cancel it instead.`,
        });
      }
      await prisma.inventoryRequisition.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: {
          status: 'Cancelled',
          decisionNote: `Withdrawn by ${by} — raised in error.`,
          reviewedBy: by,
          reviewedAt: new Date(),
        },
      });

      const truckReg = String(rows[0].truckReg || '').trim();
      const parts = rows.map((r) => r.part).join(', ');
      let released = false;
      let releaseBlocked = '';
      if (truckReg) {
        const stillOutstanding = await prisma.inventoryRequisition.count({
          where: {
            truckReg,
            status: {
              in: [
                'Pending',
                'Awaiting HOE Review',
                'Awaiting Admin Approval',
                'Awaiting Pickup',
                'Awaiting Procurement',
                'Released',
              ],
            },
          },
        });
        const openJob = await prisma.workOrder.findFirst({
          where: { truckReg, status: { notIn: ['Completed', 'Cancelled'] } },
        });
        if (openJob) releaseBlocked = `a repair job is still open on ${truckReg}`;
        else if (stillOutstanding > 0) releaseBlocked = `${stillOutstanding} other part(s) still outstanding`;
        if (stillOutstanding === 0 && !openJob) {
          const heads = await prisma.truck.findMany({
            where: { registration: { equals: truckReg, mode: 'insensitive' }, status: 'Maintenance' },
          });
          const tails = await prisma.tail.findMany({
            where: { number: { equals: truckReg, mode: 'insensitive' }, status: 'Maintenance' },
          });
          if (heads.length) {
            await prisma.truck.updateMany({
              where: { id: { in: heads.map((t) => t.id) } },
              data: { status: 'Available' },
            });
          }
          if (tails.length) {
            await prisma.tail.updateMany({
              where: { id: { in: tails.map((t) => t.id) } },
              data: { status: 'Available' },
            });
          }
          released = heads.length + tails.length > 0;
        }
      }

      await notify(
        'Engineering',
        'Parts request withdrawn',
        `${group} for ${truckReg || 'the workshop'}: ${parts} withdrawn by ${by} — raised in error.` +
          (released
            ? ` ${truckReg} is back to Available.`
            : releaseBlocked
              ? ` ${truckReg} stays under maintenance — ${releaseBlocked}.`
              : ''),
        'warning',
        'Transport Manager,Engineering,Platform Admin,Parts & Store',
        {
          module: 'Engineering',
          eventKey: 'engineering.parts_withdrawn',
          refId: group,
          refLabel: truckReg,
          actionRoles: ['Transport Manager'],
        },
      );

      res.json({ ok: true, group, cancelled: rows.length, released, truckReg, releaseBlocked });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  },
);

/**
 * THE SHELF IS EMPTY — THE STORE ASKS PROCUREMENT TO BUY.
 *
 * A ticket the Transport Manager approved against a part the store does not
 * hold used to dead-end: the card read "Approved — Stock Out" and the issue
 * button was disabled, so nobody was ever asked to buy the part and the truck
 * waited on a queue that never moved. This is that one button: every line in
 * the request still waiting on stock is marked Awaiting Procurement and lands
 * in the buying desk's inbox, with the store named as the desk that asked.
 *
 * Idempotent on purpose: pressing it twice does not double the order — an
 * existing open buy for the same line is reused, not repeated.
 */
app.post(
  '/api/inventory-requisitions/group/:group/procurement',
  authenticate,
  authorize(
    'Platform Admin',
    'Parts & Store',
    'Parts and Store',
    'Inventory',
    'Head of Inventory',
    'Procurement',
    'Transport Manager',
  ),
  async (req: any, res) => {
    const group = String(req.params.group);
    try {
      let rows = await prisma.inventoryRequisition.findMany({ where: { requestGroup: group } });
      if (!rows.length) rows = await prisma.inventoryRequisition.findMany({ where: { id: group } });
      if (!rows.length) return res.status(404).json({ error: 'Request not found.' });

      const by = actingUser(req);
      const openBuyStatuses = ['Requested', 'Approved', 'Ordered', 'Awaiting Delivery', 'In Transit'];
      let created = 0;
      let reused = 0;
      let skipped = 0;

      for (const row of rows) {
        if (!['Awaiting Procurement', 'Awaiting Pickup', 'Awaiting Admin Approval'].includes(String(row.status))) {
          skipped += 1;
          continue;
        }
        const linkedId = row.workOrder || row.id;
        const existing = await prisma.procurementRequest.findFirst({
          where: { linkedId, partName: row.part, status: { in: openBuyStatuses } },
        });
        if (existing) {
          reused += 1;
        } else {
          const item = row.itemId
            ? await prisma.inventoryItem.findUnique({ where: { id: row.itemId } })
            : null;
          await prisma.procurementRequest.create({
            data: {
              partName: row.part,
              quantity: row.quantity,
              linkedId,
              truckReg: row.truckReg,
              // The store asked for this one; the buying inbox tabs by desk.
              source: 'Store',
              requestedBy: row.mechanic || by,
              note: `Raised by the store: ${row.part} is not on the shelf for ${row.truckReg}.`,
              itemId: item?.id ?? null,
              sku: item?.sku ?? null,
              category: item?.category ?? null,
              status: 'Requested',
            },
          });
          created += 1;
        }
        if (String(row.status) !== 'Awaiting Procurement') {
          await prisma.inventoryRequisition.update({
            where: { id: row.id },
            data: { status: 'Awaiting Procurement' },
          });
        }
      }

      const head = rows[0];
      await notify(
        'Inventory',
        'Store requested stock from Procurement',
        `${group} for ${head.truckReg}: ${rows.map((r) => r.part).join(', ')} — ${created} line(s) raised by ${by}, ${reused} already on order.`,
        'info',
        // Procurement's task, NOT the Transport Manager's news: nothing waits on
        // him until a priced PO is submitted (procurement.po_submitted), and
        // copying him here put a second, unactionable notice about the same buy
        // in his centre before the one he can decide. That submit — counted in
        // openDecisionIds while the PO is Awaiting TM Approval — is what tells
        // him the money question has arrived.
        'Procurement,Head of Inventory',
        {
          module: 'Inventory',
          eventKey: 'inventory.procurement_requested',
          refId: group,
          refLabel: head.truckReg,
          actionRoles: ['Procurement', 'Head of Inventory'],
        },
      );

      res.json({ ok: true, group, created, reused, skipped });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  },
);

/**
 * The store floor's queue: every approved requisition waiting for a physical
 * handover (and those paused for procurement), oldest approval first.
 */
app.get('/api/inventory-handoffs', authenticate, async (_req, res) => {
  const rows = await prisma.inventoryRequisition.findMany({
    where: { status: { in: ['Awaiting Pickup', 'Awaiting Procurement'] } },
    orderBy: { date: 'asc' },
  });
  // The handoff queue names the truck the same way the request list does.
  res.json(await withTruckLabels(rows));
});

/**
 * A floor attendant confirms the physical pick of one ticket — or reports that
 * the bin is empty.
 *
 * The flag is the procurement loop: the shelf's book is corrected to zero with
 * a write-off on the ledger (a variance the Head of Inventory sees), a
 * Procurement task is raised with the truck waiting on it, and the ticket
 * pauses until stock returns.
 */
app.post('/api/inventory-handoffs/:reqId/pick', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Parts & Store', 'Parts and Store', 'Inventory', ...PROCUREMENT_ROLES), async (req, res) => {
  const requisition = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.reqId } });
  if (!requisition) return res.status(404).json({ error: 'Requisition not found' });
  const picked = Boolean(req.body.picked);
  // A GUESS HERE WRITES A SHELF OFF: `picked: false` means the bin is empty,
  // so stock goes to zero and a PO is raised. An absent flag used to read as
  // false, which turned any caller that forgot it into a stock write-off.
  if (typeof req.body.picked !== 'boolean') {
    return res.status(400).json({
      error: 'Say whether the part was picked (picked: true) or the bin is empty (picked: false).',
    });
  }
  if (picked) {
    if (requisition.status !== 'Awaiting Pickup') {
      return res.status(400).json({ error: 'This ticket is not awaiting a handover.' });
    }
    const updated = await prisma.inventoryRequisition.update({
      where: { id: requisition.id },
      data: { pickedBy: actingUser(req) },
    });
    return res.json(updated);
  }
  // The flag for procurement.
  const item = requisition.itemId
    ? await prisma.inventoryItem.findUnique({ where: { id: requisition.itemId } })
    : null;
  if (item && item.stock > 0) {
    await prisma.inventoryMovement.create({
      data: {
        itemId: item.id,
        itemName: item.name,
        sku: item.sku,
        kind: 'Write-off',
        quantity: -item.stock,
        unitCost: item.unitCost,
        value: item.stock * item.unitCost,
        note: 'Attendant found the bin empty — count corrected',
        reference: requisition.id,
        actedBy: actingUser(req),
      },
    });
    await prisma.inventoryItem.update({ where: { id: item.id }, data: { stock: 0, status: 'Out of Stock' } });
  }
  const updated = await prisma.inventoryRequisition.update({
    where: { id: requisition.id },
    data: { status: 'Awaiting Procurement' },
  });
  await prisma.procurementRequest.create({
    data: {
      partName: requisition.part,
      quantity: requisition.quantity,
      linkedId: requisition.workOrder || requisition.id,
      truckReg: requisition.truckReg,
      // WHICH DESK THIS CAME FROM (PRD §2): an engineering requisition (it
      // carries a requestGroup) reads as Engineering in the buying inbox; a
      // plain store ticket reads as Store. The line's SKU rides along so
      // receiving lands on the same shelf the mechanic asked about.
      source: requisition.requestGroup ? 'Engineering' : 'Store',
      requestedBy: requisition.mechanic || null,
      itemId: item?.id ?? null,
      sku: item?.sku ?? null,
      category: item?.category ?? null,
      status: 'Requested',
    },
  }).catch(() => null);
  await notify('Inventory', 'Out of stock — procurement needed', `${requisition.part} is not on the shelf for ${requisition.truckReg}. A procurement task has been raised.`, 'warning', 'Head of Inventory,Procurement', { module: 'Inventory', eventKey: 'inventory.out_of_stock', refId: requisition.id, refLabel: requisition.part, actionRoles: ['Head of Inventory', 'Procurement'] });
  res.json(updated);
});

/**
 * The mechanic signs; the store releases.
 *
 * This is the only route in the loop that moves stock: weighted-average costed
 * deduction, the released value attached to the requisition, and the ledger
 * Issue that says which truck took the part out.
 */
app.post('/api/inventory-handoffs/:reqId/complete', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Parts & Store', 'Parts and Store', 'Inventory', ...PROCUREMENT_ROLES), async (req, res) => {
  const requisition = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.reqId } });
  if (!requisition) return res.status(404).json({ error: 'Requisition not found' });
  if (requisition.status !== 'Awaiting Pickup') {
    return res.status(400).json({ error: 'This ticket is not ready for sign-off.' });
  }
  const signature = String(req.body.signature || '');
  if (!signature) {
    return res.status(400).json({ error: 'The mechanic must sign before the part leaves the store.' });
  }
  // WHO COLLECTED IT — the name typed at the counter as the last step of the
  // handover. It is stored on the ticket as its recipient, so a reprint of the
  // delivery note names the person who walked away with the parts instead of
  // the store officer who keyed the handover.
  const collectedBy = String(req.body?.collectedBy || '').trim().slice(0, 120);
  const item = requisition.itemId
    ? await prisma.inventoryItem.findUnique({ where: { id: requisition.itemId } })
    : null;
  if (!item) return res.status(400).json({ error: 'This ticket was not drawn from the store.' });
  const qty = Math.max(0, Math.trunc(Number(req.body.qty ?? requisition.quantity)));
  if (item.stock < qty) {
    return res.status(409).json({ error: `Only ${item.stock} on the shelf — the handoff cannot complete.` });
  }
  // The line's unit cost IS its weighted average — recomputed on every inbound
  // batch — so the issue is priced at the blended cost, never the last price.
  const wac = item.unitCost ?? 0;
  const stock = item.stock - qty;
  const status = stock === 0 ? 'Out of Stock' : stock <= item.reorderLevel ? 'Low Stock' : 'In Stock';
  const updatedItem = await prisma.inventoryItem.update({
    where: { id: item.id },
    data: { stock, status },
  });
  // LOW-STOCK ALERT (PRD §2) — a disbursement that pushes a line to (or below)
  // its threshold tells the Transport Manager the moment stock moves, so
  // procurement starts before the shelf empties for the next truck. It fires
  // only on the downward crossing: once a line is low/empty, every later issue
  // on it no longer re-alerts.
  // Reaching zero ALWAYS alerts (PRD §3's critical tier): a line already sitting
  // at its threshold that is then emptied is the worst case, and the old guard
  // — which only fired when stock started strictly above the threshold — stayed
  // silent for exactly that case. Low stock still alerts only on the crossing.
  if (stock <= 0 || (stock <= item.reorderLevel && item.stock > item.reorderLevel)) {
    // PRD §3 has two tiers: crossing the threshold is a low-stock alert, reaching
    // zero is a critical stockout and leads in red, not amber.
    await notify('Inventory', stock <= 0 ? 'Critical stockout' : 'Low stock alert',
      `${item.name} dropped to ${stock} on the shelf (threshold: ${item.reorderLevel}) after ${qty} × ${requisition.part} was released to ${requisition.truckReg}. Initiate procurement to replenish the line.`,
      stock <= 0 ? 'critical' : 'warning', 'Transport Manager,Head of Inventory,Store Floor Attendant,Procurement',
      // A STOCKOUT IS PROCUREMENT'S WORK (owner word, 24 Nov 2026: the bell is
      // for actions the TM carries out). He still sees it in the centre — the
      // audience keeps his seat — but it no longer counts as a decision of his.
      { module: 'Inventory', eventKey: 'inventory.low_stock', refId: item.id, refLabel: item.name, actionRoles: ['Procurement'] });
  }
  const releasedValue = qty * wac;
  const updated = await prisma.inventoryRequisition.update({
    where: { id: requisition.id },
    data: {
      status: 'Released',
      handoffAt: new Date(),
      pickedBy: requisition.pickedBy || actingUser(req),
      recipient: collectedBy || requisition.recipient,
      signature,
      releasedQty: qty,
      releasedValue,
    },
  });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: 'Issue',
    quantity: -qty,
    unitCost: wac,
    value: releasedValue,
    reference: requisition.id,
    truckReg: requisition.truckReg,
    note: requisition.part,
    actedBy: actingUser(req),
  });
  await notify('Inventory', 'Part handed over', `${requisition.part} x${qty} signed out to ${requisition.truckReg} by ${requisition.mechanic || 'the mechanic'} — ${Math.round(releasedValue).toLocaleString()} posted to the truck.`, 'info', 'Engineering,Head of Inventory,Transport Manager', { module: 'Inventory', eventKey: 'inventory.handoff_complete', refId: requisition.id, refLabel: requisition.part, actionRoles: [] });
  res.json({ requisition: updated, item: updatedItem, releasedValue });
});

/**
 * THE WORKSHOP RECEIVES WHAT THE STORE RELEASED.
 *
 * Released is the store's word — stock left the shelf and a signature is on the
 * ticket. Received is the engineering desk's own word that the part is actually
 * in the workshop's hands. The truck cannot be declared ready to go while a
 * part it is waiting on still sits between those two words, which is the gap
 * that let a truck go back to Available with its parts never arriving.
 */
app.post('/api/inventory-requisitions/:id/receive', authenticate, authorize(...ENGINEERING_DOOR_ROLES), async (req: any, res) => {
  const row = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.id } });
  if (!row) return res.status(404).json({ error: 'Requisition not found.' });
  if (row.status === 'Received') return res.json(row);
  if (row.status !== 'Released') {
    return res.status(400).json({
      error: 'Only a part the store has handed over can be received.',
    });
  }
  const by = actingUser(req);
  const updated = await prisma.inventoryRequisition.update({
    where: { id: row.id },
    data: { status: 'Received', receivedBy: by, receivedAt: new Date() },
  });
  await notify('Engineering', 'Part received by the workshop',
    `${row.part} ×${row.releasedQty ?? row.quantity} for ${row.truckReg} received by ${by}.`,
    'info', 'Head of Engineering,Engineering,Transport Manager,Platform Admin',
    {
      module: 'Engineering',
      eventKey: 'engineering.parts_received',
      refId: row.requestGroup || row.id,
      refLabel: row.truckReg,
      actionRoles: ['Head of Engineering', 'Engineering Manager'],
    });
  res.json(updated);
});

/**
 * THE PART COMES BACK — the shelf takes it in, the truck gets its money back.
 *
 * The workshop asks for a part, the store hands it over, and the truck carries
 * its value as indirect cost. Often nobody fits it, and it is walked back to the
 * store. Until now that part stayed charged to the truck for ever and the shelf
 * never saw it again.
 *
 * So the store confirms the return here: stock grows at exactly the cost the
 * units left at (releasedValue ÷ releasedQty), a `Return` movement credits the
 * truck the same value, and the ticket remembers how many units came back —
 * full or partial, the ticket can be returned in more than one visit.
 */
app.post('/api/inventory-requisitions/:id/return', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req: any, res) => {
  const row = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.id } });
  if (!row) return res.status(404).json({ error: 'Requisition not found.' });
  if (!['Released', 'Received'].includes(row.status)) {
    return res.status(400).json({
      error: 'Only a part the store has already handed over can come back — this ticket never left the shelf.',
    });
  }
  const released = Math.trunc(Number(row.releasedQty ?? row.quantity ?? 0));
  const already = Math.trunc(Number((row as any).returnedQty ?? 0));
  const remaining = Math.max(0, released - already);
  if (remaining <= 0) {
    return res.status(400).json({ error: 'Every unit on this ticket has already come back to the store.' });
  }
  const raw = req.body?.qty;
  const asked = raw === undefined || raw === null || String(raw).trim() === ''
    ? remaining
    : Math.trunc(Number(raw));
  if (!Number.isFinite(asked) || asked <= 0) {
    return res.status(400).json({ error: 'qty is how many units came back — a positive whole number.' });
  }
  if (asked > remaining) {
    return res.status(400).json({ error: 'Only ' + remaining + ' of ' + released + ' units are still out on this ticket.' });
  }
  const item = row.itemId ? await prisma.inventoryItem.findUnique({ where: { id: row.itemId } }) : null;
  if (!item) {
    return res.status(404).json({ error: 'The shelf line behind this ticket is gone — take it in through a stock count instead.' });
  }
  // THE COST IT LEFT AT, never today's price: a part bought for 4,000 and now
  // costing 9,000 must credit exactly what the truck was charged.
  const unitCost = released > 0 && row.releasedValue
    ? Number(row.releasedValue) / released
    : Number(row.unitCost ?? item.unitCost ?? 0);
  const value = Math.round(asked * unitCost * 100) / 100;
  /*
   * A RETURN IS AN INBOUND (18 Nov 2026). It used to add the units and nothing
   * else, so a part bought at 4,000 that came back after the line had re-blended
   * to 6,000 re-entered a shelf that books it at 6,000 — the valuation drifted
   * on every return, in the direction that flatters the store. The units now
   * join the average at exactly what they left at, like any other receipt.
   * `lastPurchasePrice` stays untouched: a return is not a vendor's price.
   */
  const onShelf = Math.max(0, Number(item.stock ?? 0));
  const shelfWac = Number((item as any).currentWac ?? 0) || Number(item.unitCost ?? 0);
  const stock = onShelf + asked;
  const shelf = stock === 0 ? 'Out of Stock' : stock <= item.reorderLevel ? 'Low Stock' : 'In Stock';
  const updatedItem = await prisma.inventoryItem.update({
    where: { id: item.id },
    data: {
      stock,
      status: shelf,
      // A return is an inbound, not a vendor's price: the units join the blend
      // at what they left at, and the market price stands.
      ...shelfCost({
        onShelf,
        wac: shelfWac,
        quantity: asked,
        unitCost,
        event: 'return',
        lastPurchase: (item as any).lastPurchasePrice,
      }),
    },
  });
  const by = actingUser(req);
  const reason = String(req.body?.reason || '').trim();
  const note = reason || 'Not used — returned to the store';
  const updated = await prisma.inventoryRequisition.update({
    where: { id: row.id },
    data: {
      returnedQty: already + asked,
      returnedValue: Math.round((Number((row as any).returnedValue ?? 0) + value) * 100) / 100,
      returnedBy: by,
      returnedAt: new Date(),
      decisionNote: [row.decisionNote, `Returned ${asked} × ${row.part} to the store — ${note}`]
        .filter(Boolean).join(' · '),
    },
  });
  // The credit itself: a Return, not another Issue, so every report that reads
  // the issue ledger can subtract it instead of being lifted by it.
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: 'Return',
    quantity: asked,
    unitCost,
    value,
    reference: row.id,
    truckReg: row.truckReg,
    note: row.part + ' — ' + note,
    actedBy: by,
  });
  await notify('Inventory', 'Part returned to the store',
    `${row.part} ×${asked} came back from ${row.truckReg} and is on the shelf again — ${Math.round(value).toLocaleString()} credited back off the truck. Taken in by ${by}.`,
    'info', 'Engineering,Head of Inventory,Transport Manager,Inventory',
    {
      module: 'Inventory',
      eventKey: 'inventory.part_returned',
      refId: row.requestGroup || row.id,
      refLabel: row.truckReg,
      actionRoles: [],
    });
  res.json({ requisition: updated, item: updatedItem, returnedValue: value });
});

/**
 * The store counting: a physical count that disagrees with the book. Filed to
 * the ledger as a variance and flagged to the Head of Inventory and the TM.
 */
app.post('/api/inventory/:id/reconcile', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req, res) => {
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const observed = Math.trunc(Number(req.body.observed ?? 0));
  const delta = observed - item.stock;
  if (!delta) return res.status(400).json({ error: 'The count matches the book — nothing to reconcile.' });
  const stock = Math.max(0, observed);
  const status = stock === 0 ? 'Out of Stock' : stock <= item.reorderLevel ? 'Low Stock' : 'In Stock';
  const updated = await prisma.inventoryItem.update({ where: { id: item.id }, data: { stock, status } });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: delta < 0 ? 'Write-off' : 'Adjustment',
    quantity: delta,
    unitCost: item.unitCost,
    value: Math.abs(delta) * item.unitCost,
    note: String(req.body.reason || 'Physical count') + ' — variance flag',
    actedBy: actingUser(req),
  });
  await notify('Inventory', 'Stock count variance', `${item.name}: book ${item.stock}, counted ${observed} (${delta > 0 ? '+' : ''}${delta}). Filed by ${actingUser(req)}.`, 'warning', 'Head of Inventory,Transport Manager', { module: 'Inventory', eventKey: 'inventory.variance', refId: item.id, refLabel: item.name, actionRoles: ['Head of Inventory'] });
  res.json(updated);
});

app.post('/api/inventory/:id/release', authenticate, authorize(...INVENTORY_WRITE_ROLES), async (req, res) => {
  const qty = Number(req.body.qty ?? 0);
  const reqId = req.body.reqId as string | undefined;
  // ONLY THE TRANSPORT MANAGER AUTHORIZES A PART. The role list that may write
  // inventory includes the workshop, so the seat that RAISED a request could
  // authorize it by calling this route directly — the "maintainer approves his
  // own ask" hole, behind a button that the screen happened to show. The desk
  // that raises tracks the ticket; the TM decides it.
  if (!canAuthorizeRequest(req)) {
    return res.status(403).json({
      error: 'Only the Transport Manager authorizes a parts request — maintenance raises it and tracks it.',
    });
  }
  if (!reqId) return res.status(400).json({ error: 'Release requires a valid requisition ID.' });
  const requisition = await prisma.inventoryRequisition.findUnique({ where: { id: reqId } });
  // The Transport Manager approves what the Head of Engineering validated —
  // legacy one-liners still arrive as Pending, grouped engineering requests as
  // Awaiting Admin Approval. Anything else has already moved down the line.
  if (!requisition || !['Pending', 'Awaiting Admin Approval'].includes(requisition.status)) return res.status(400).json({ error: 'Requisition not found or already processed.' });
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: 'Item not found' });
  // Approval used to deduct stock immediately — but nothing physical had
  // happened yet. Approval now hands the ticket to the store floor: it sits
  // Awaiting Pickup until an attendant completes the handoff, or Awaiting
  // Procurement when the shelf cannot cover it. Stock moves only at Complete
  // Handoff, when the mechanic has signed.
  // HIS OWN STAMP, BESIDE HIS OWN NAME (owner word, 25 Nov 2026). The request
  // history printed the Head of Engineering's approval but never the Transport
  // Manager's authorization — the one decision that releases money. Stamped
  // here, where the spend is actually authorized.
  await prisma.inventoryRequisition.update({
    where: { id: reqId },
    data: {
      status: item.stock >= qty ? 'Awaiting Pickup' : 'Awaiting Procurement',
      handoffAt: new Date(),
      tmApprovedBy: actingUser(req),
      tmApprovedAt: new Date(),
    },
  });
  // Nothing physical has happened at approval — the stock move and the ledger
  // Issue happen at Complete Handoff, when the mechanic has signed.
  await notify('Engineering', 'Part approved — awaiting store handoff', `${requisition.part} for ${requisition.truckReg} approved. The store will pick it and hand it over.`, 'info', 'Inventory,Head of Inventory,Store Floor Attendant,Engineering', { module: 'Inventory', eventKey: 'inventory.handoff_pending', refId: requisition.id, refLabel: requisition.part, actionRoles: ['Head of Inventory', 'Store Floor Attendant', 'Inventory'] });
  res.json({ ok: true });
});

// --- FUEL RESTOCK ORDERS (the TM's buy, procurement receives) ---
// The reorder drill raised a purchase: litres, vendor, unit price, his name.
// It posts a PO into the procurement ledger — the tank is NOT touched here;
// receiving the delivery (Procured below) is what writes stock in.
app.post('/api/fuel-restock-orders', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  const fuelType = String(req.body?.fuelType || '').trim();
  const quantity = Math.trunc(Number(req.body?.quantity));
  const unitPrice = Number(req.body?.unitPrice);
  const vendor = String(req.body?.vendor || '').trim();
  const note = String(req.body?.note || '').trim();
  if (!LUBRICANT_TYPES.includes(fuelType)) return res.status(400).json({ error: 'fuelType must be Diesel or Gas' });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'quantity must be a positive number of litres' });
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) return res.status(400).json({ error: 'unitPrice is what the buy costs per litre — it prices the tank on receiving' });
  try {
    const po = await prisma.procurementRequest.create({
      data: {
        partName: fuelType + ' restock — ' + quantity.toLocaleString() + ' L',
        quantity,
        linkedId: fuelType,
        kind: 'Fuel',
        unitPrice,
        vendor: vendor || null,
        // The TM raised this one himself (PRD §2): his order belongs in the
        // inbox under TM, not filed as a store request.
        source: 'TM',
        requestedBy: actingUser(req),
        status: 'Requested',
      },
    });
    await notify('Fuel & Lubricant', 'Restock order raised — ' + fuelType,
      quantity.toLocaleString() + ' L of ' + fuelType + ' at ' + Math.round(unitPrice).toLocaleString() + '/L' +
      (vendor ? ' from ' + vendor : '') + ' — ' + actingUser(req) + ' authorized the buy. Procurement to deliver.',
      'info', 'Procurement,Head of Inventory,Lubricant,Transport Manager',
      { module: 'Fuel & Lubricant', eventKey: 'fuel.restock_ordered', refId: po.id, refLabel: po.partName, actionRoles: ['Procurement'] });
    res.status(201).json(po);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// --- PROCUREMENT ---
app.get('/api/procurement', authenticate, async (req, res) => {
  const rows = await prisma.procurementRequest.findMany({ orderBy: { createdAt: 'desc' } });
  // Storehouse masking (PRD §6): a cost-blind session gets the request, never
  // the money on it — not the estimate, not what receiving booked.
  if (!userSeesCostRead(req)) {
    return res.json(rows.map((r: any) => { const { unitPrice, receivedUnitCost, ...visible } = r; return visible; }));
  }
  res.json(rows);
});
/*
 * PROCUREMENT-INTAKE-HARDENED (26 Oct 2026): the raw `req.body` pass-through
 * let a stale/cached client crash the route with a PrismaClientValidationError
 * (the Oct 22 probe: a bare "2026-10-22" string is not a full ISO instant, and
 * a payload without linkedId fails outright). The intake now whitelists the
 * model's own columns, forces an integer quantity, normalizes a day-only date
 * into a real instant, and falls back to a generated linkedId — the columns
 * the store board and the ledger read.
 */
app.post('/api/procurement', authenticate, authorize('Platform Admin', 'Transport Manager', 'Parts & Store', 'Procurement', 'Procurement Officer', 'Procurement Manager', 'Procurement Clerk', 'Head of Procurement', 'Purchasing Officer', 'Buyer', 'Engineering'), async (req, res) => {
  const b = req.body || {};
  /**
   * ONE REQUEST, MANY ITEMS (owner word, 25 Nov 2026).
   *
   * "This particular truck needs battery, brake pad, oil and grease" — the
   * store had to send four separate requests, one after the other, and each
   * one was approved, priced and received on its own. A request now carries
   * every line the truck needs: all of them share one buying reference, so the
   * store sees one card, Procurement approves it once, and the Transport
   * Manager signs one amount instead of four.
   *
   * Each line is still its own ledger row — receiving books stock line by line
   * — but they are raised, approved and rejected as one request.
   */
  if (Array.isArray(b.lines) && b.lines.length) {
    const wanted = (b.lines as any[])
      .map((l) => ({
        partName: String(l?.partName || l?.name || '').trim(),
        quantity: Math.trunc(Number(l?.quantity)),
        sku: String(l?.sku || '').trim(),
        category: String(l?.category || '').trim(),
        itemId: String(l?.itemId || '').trim(),
      }))
      .filter((l) => l.partName && Number.isFinite(l.quantity) && l.quantity > 0);
    if (!wanted.length) {
      return res.status(400).json({ error: 'Add at least one item and how many are needed.' });
    }
    const truckReg = String(b.truckReg || '').trim() || null;
    const note = String(b.note || '').trim() || null;
    const requestedBy = String(b.requestedBy || (req.user as any)?.name || '').trim() || null;
    const source = String(b.source || 'Store').trim() || 'Store';
    // ONE OPEN BUY PER PART still holds across the whole batch: a line already
    // with the desk is reported back, never silently doubled.
    const openBuyStatuses = ['Requested', 'Sourcing', 'Queried', 'Awaiting TM Approval', 'Approved', 'Awaiting Receipt Approval'];
    try {
      const linkedId = await nextPurchaseOrderNo();
      const created: any[] = [];
      const skipped: string[] = [];
      for (const line of wanted) {
        if (line.sku) {
          const open = await prisma.procurementRequest.findFirst({
            where: { sku: line.sku, kind: 'Part', status: { in: openBuyStatuses } },
          });
          if (open) {
            skipped.push(line.partName);
            continue;
          }
        }
        // Budgeted at today's price, the same rule the single raise uses: last
        // delivery first, the shelf blend as the fallback. Procurement still
        // owns the quote.
        const shelf = line.itemId
          ? await prisma.inventoryItem.findUnique({ where: { id: line.itemId } })
          : line.sku
            ? await prisma.inventoryItem.findFirst({ where: { sku: line.sku } })
            : null;
        const lastPaid = Number((shelf as any)?.lastPurchasePrice ?? 0);
        const budget = lastPaid > 0 ? lastPaid : Number(shelf?.unitCost ?? 0);
        created.push(
          await prisma.procurementRequest.create({
            data: {
              partName: line.partName,
              quantity: line.quantity,
              linkedId,
              truckReg,
              note,
              requestedBy,
              source,
              status: 'Requested',
              kind: 'Part',
              sku: line.sku || null,
              category: line.category || null,
              itemId: line.itemId || null,
              unitPrice: budget > 0 ? budget : null,
            },
          }),
        );
      }
      if (!created.length) {
        return res.status(409).json({
          error: `Every one of those items is already with the buying desk (${skipped.join(', ')}). Receive or reject those requests first.`,
          skipped,
        });
      }
      // The buying desk approves first; the Transport Manager is told when that
      // has happened, never before (see /procurement/:id/review).
      await notify(
        'Procurement',
        `Purchase request — ${created.length} item(s)`,
        `${linkedId} • ${created.map((r) => `${r.partName} ×${r.quantity}`).join(', ')}` +
          (truckReg ? ` for ${truckReg}` : '') +
          ` — raised by ${requestedBy || 'the store'}. Approve it and it goes to the Transport Manager.`,
        'info',
        'Procurement,Head of Procurement',
        {
          module: 'Procurement',
          eventKey: 'procurement.request_raised',
          refId: created[0].id,
          refLabel: linkedId,
          actionRoles: [],
        },
      );
      return res.json({
        ok: true,
        linkedId,
        created: created.length,
        skipped,
        rows: userSeesCost(req) ? created : created.map((r) => stripPoCost(r)),
      });
    } catch (e: any) {
      console.error('POST /api/procurement (lines) failed:', e?.message || e);
      return res.status(500).json({ error: e?.message || 'Could not raise the procurement request.' });
    }
  }
  const data: any = {};
  for (const key of ['partName', 'quantity', 'linkedId', 'truckReg', 'kind', 'unitPrice', 'vendor', 'status', 'requestedBy', 'note', 'source', 'sku', 'category', 'itemId']) {
    if (b[key] !== undefined && b[key] !== null) data[key] = b[key];
  }
  if (!String(data.partName ?? '').trim()) return res.status(400).json({ error: 'partName is required — what is being bought?' });
  // PO-APPROVAL-GATE: approval is earned by submitting, never set at intake.
  if (['Awaiting TM Approval', 'Approved', 'Procured'].includes(String(data.status || '')) && String(data.kind ?? 'Part') !== 'Fuel') {
    data.status = 'Requested';
  }
  const qty = Math.trunc(Number(b.quantity));
  if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'quantity must be a positive whole number' });
  data.quantity = qty;
  // WHICH DESK ASKED (PRD §2): the inbox groups by origin, so the row records
  // it. Absent a value the caller's own role decides — a store request, an
  // engineering requisition and a TM order all land in the same inbox.
  if (!String(data.source || '').trim()) {
    const callerRole = String((req.user as any)?.role || '');
    data.source = callerRole === 'Engineering' ? 'Engineering'
      : callerRole === 'Transport Manager' ? 'TM'
      : callerRole === 'Procurement' ? 'Procurement' : 'Store';
  }
  // ONE OPEN BUY PER PART (PRD §3): a double-click on "Raise PO" must not mint
  // two POs for the same shelf line, and the desk must not receive it twice.
  if (String(data.kind ?? 'Part') === 'Part' && String(data.sku || '').trim()) {
    const openForSku = await prisma.procurementRequest.findFirst({
      where: { sku: String(data.sku).trim(), kind: 'Part', status: { notIn: ['Procured', 'Rejected'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (openForSku) return res.status(409).json({ error: `Already on the desk as ${openForSku.linkedId} — receive or reject that one first.` });
  }
  if (!String(data.linkedId ?? '').trim()) {
    // The buying reference the board groups by — a generated PO number when the
    // client sent none, so the row is still one source of truth on its board.
    data.linkedId = await nextPurchaseOrderNo();
  }
  // A BUY IS BUDGETED AT TODAY'S PRICE (owner word, 18 Nov 2026).
  //
  // The shelf carries two figures: the blended cost (what the storehouse is
  // worth and what a truck is charged) and the price of the last delivery (what
  // the market asked). A purchase order pre-fills from the LAST PURCHASE, not
  // the blend — budgeting a March buy off a six-month average under-funds the
  // buy. The blend is only the fallback for a line that never carried a price.
  if (data.unitPrice == null) {
    const shelf = data.itemId
      ? await prisma.inventoryItem.findUnique({ where: { id: String(data.itemId) } })
      : data.sku
        ? await prisma.inventoryItem.findFirst({ where: { sku: String(data.sku).trim() } })
        : null;
    const lastPaid = Number((shelf as any)?.lastPurchasePrice ?? 0);
    const budget = lastPaid > 0 ? lastPaid : Number(shelf?.unitCost ?? 0);
    if (budget > 0) data.unitPrice = budget;
  }
  if (b.date !== undefined) {
    const raw = String(b.date ?? '').trim();
    if (raw) {
      // A cached mobile form sends a day string ("2026-10-22") — normalize to
      // a real instant instead of letting Prisma throw "premature end of input".
      const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + 'T00:00:00.000Z' : raw);
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'date must be a date, e.g. 2026-10-22' });
      data.date = d;
    }
    // An empty/absent date falls through to the column default (now()).
  }
  try {
    // The reply is read by whoever raised it: a store session gets its PO back
    // without the money, the same masking GET applies to the list.
    const created = await prisma.procurementRequest.create({ data });
    // A BUY IS THE TRANSPORT MANAGER'S TO APPROVE (owner word, 17 Nov 2026) —
    // WHEN PROCUREMENT SENDS IT TO HIM. A raise sits at 'Requested' until the
    // buying desk submits it, so the raise is the buying desk's NEWS, not the
    // TM's work: an actionRoles of ['Transport Manager'] here put POs he could
    // not yet decide into his queue next to the ones he could. The actionable
    // alert is the submit ('PO awaiting your approval'); the store is not copied
    // on every buy any more — a PO it raised is already on its own request page.
    try {
      const asker = String((created as any).requestedBy || req.user?.name || req.user?.role || 'the desk');
      await notify(
        'Procurement',
        'Purchase request — ' + created.partName + ' (' + created.quantity + ')',
        (created.linkedId || 'PO') + ' • ' + created.quantity + ' × ' + created.partName +
          (created.vendor ? ' from ' + created.vendor : '') +
          ' — raised by ' + asker + ((created as any).source ? ' (' + (created as any).source + ')' : '') +
          '. With the buying desk until it is sent to the Transport Manager.',
        'info',
        'Procurement,Head of Procurement',
        {
          module: 'Procurement',
          eventKey: 'procurement.request_raised',
          refId: created.id,
          refLabel: created.linkedId || created.partName,
          actionRoles: [],
        },
      );
    } catch (_) { /* the request stands even if the alert fails */ }
    res.json(userSeesCost(req) ? created : stripPoCost(created));
  } catch (e: any) {
    console.error('POST /api/procurement failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not raise the procurement request.' });
  }
});
app.patch('/api/procurement/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Parts & Store', 'Procurement', 'Procurement Officer', 'Procurement Manager', 'Procurement Clerk', 'Head of Procurement', 'Purchasing Officer'), async (req, res) => {
  const before = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
  if (!before) return res.status(404).json({ error: 'Procurement request not found' });
  // A PART BUY IS ONLY "PROCURED" BY RECEIVING IT (PRD §4/§5). The PATCH used to
  // let a board flip a part PO to Procured with no stock, no cost and no
  // paperwork — and that also locked the PO out of receiving (409 already
  // procured). Fuel deliveries still close here: their tank row is written by
  // this route, not by the parts desk.
  if (String(req.body?.status || '') === 'Procured' && before.kind !== 'Fuel') {
    return res.status(400).json({ error: 'Receiving is the only way to close a part PO — it books the stock, the cost and the receipt. Fuel POs still close here.' });
  }
  // PO-APPROVAL-GATE: approval is its own act (POST …/submit, …/decision).
  const APPROVAL_STATES = ['Awaiting TM Approval', 'Approved', 'Awaiting Receipt Approval'];
  const askedStatus = String(req.body?.status || '');
  if (APPROVAL_STATES.includes(askedStatus) && askedStatus !== before.status) {
    return res.status(400).json({ error: 'Use Submit to TM / the Transport Manager\'s Approve to move a PO into approval.' });
  }
  if (APPROVAL_STATES.includes(before.status) && before.kind !== 'Fuel') {
    const touchesDeal = (req.body?.unitPrice !== undefined && Number(req.body.unitPrice) !== Number(before.unitPrice))
      || (req.body?.vendor !== undefined && String(req.body.vendor || '') !== String(before.vendor || ''));
    if (touchesDeal) {
      return res.status(409).json({ error: 'The vendor and quoted price are with the Transport Manager — they cannot change after submission.' });
    }
    if (askedStatus && !['Rejected'].includes(askedStatus) && askedStatus !== before.status) {
      return res.status(409).json({ error: 'This PO is in the approval flow — it moves by the Transport Manager\'s decision or by receiving.' });
    }
  }
  // Whitelist: the board may move the status and correct the agreed figures,
  // never write the receipt columns by hand.
  const patch: any = {};
  // A rejection is only useful if it says WHY (owner word, 25 Nov 2026: the
  // store was left guessing on 25 declined buys). The reason now travels with
  // the status and is read back on the store's own card.
  for (const k of ['status', 'vendor', 'note', 'requestedBy', 'decisionNote']) {
    if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  }
  // Money is a cost-role write: the store may move a PO's status, never its
  // agreed price. The same nine roles that see unitCost keep this door.
  if (req.body?.unitPrice !== undefined) {
    if (!userSeesCost(req)) return res.status(403).json({ error: 'The unit price on a PO is set by Transport Manager and Procurement only.' });
    const price = Number(req.body.unitPrice);
    if (!Number.isFinite(price) || price < 0) return res.status(400).json({ error: 'unitPrice must be a non-negative number' });
    patch.unitPrice = price;
  }
  // FUEL-PRICE-REQUIRED: a fuel PO is received only with its price per litre.
  if (req.body.status === 'Procured' && before.status !== 'Procured' && before.kind === 'Fuel') {
    const poPrice = Number(patch.unitPrice ?? before.unitPrice ?? 0);
    if (!(poPrice > 0)) {
      return res.status(400).json({ error: 'Set the price per litre on this fuel PO before receiving it — the tank\'s blended cost depends on it.' });
    }
  }
  const pr = await prisma.procurementRequest.update({ where: { id: req.params.id }, data: patch });
  if (req.body.status === 'Procured' && before.status !== 'Procured') {
    if (before.kind === 'Fuel') {
      // Receiving a fuel delivery: the tank takes in what was bought, priced at
      // what the PO agreed — the same row the tank's value is measured from.
      // Refusing a second receive keeps one delivery = one tank row.
      try {
        const fuelType = LUBRICANT_TYPES.includes(before.linkedId) ? before.linkedId : 'Diesel';
        // RECEIVING A FUEL PO IS AN INBOUND, NOT A STOCK COUNT (18 Nov 2026).
        // This door used to add the litres and leave `wac` untouched, so a
        // delivery received through procurement priced nothing and the tank
        // carried litres the pump had no cost for. It lands through the same
        // fuelInbound() the lubricant desk uses.
        const { stock, row } = await fuelInbound({
          fuelType,
          quantity: before.quantity,
          unitCost: Number(pr.unitPrice ?? 0) > 0 ? Number(pr.unitPrice) : null,
          loggedBy: 'PO ' + before.id.slice(0, 8) + ' — received by ' + actingUser(req),
        });
        await notify('Fuel & Lubricant', fuelType + ' delivery received',
          '+' + before.quantity.toLocaleString() + ' ' + lubricantUnit(fuelType) + ' received against PO ' + before.id.slice(0, 8) +
          (before.vendor ? ' (vendor ' + before.vendor + ')' : '') + ' — tank now ' + stock.quantity.toLocaleString() + ' ' + lubricantUnit(fuelType) + '.',
          'success', 'Lubricant,Lubricant Manager,Fleet Operations,Transport Manager',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.restocked', refId: row.id, refLabel: row.reference });
      } catch (e: any) {
        // The tank refused the delivery (overflow) or the write failed: the PO
        // goes back where it was, because the litres never landed and a
        // "Procured" sticker on them would hide that.
        console.error('fuel PO receive failed:', e.message);
        await prisma.procurementRequest
          .update({ where: { id: before.id }, data: { status: before.status, receivedAt: null, receivedBy: null } })
          .catch(() => {});
      }
    } else {
      await notify('Engineering', 'Part Procured', `Procurement request ${pr.id} (${pr.partName}) marked as Procured.`, 'success', undefined, { module: 'Engineering', eventKey: 'parts.procured', refId: pr.id, refLabel: pr.partName });
    }
  }
  // A DECLINED BUY MUST TELL THE DESK THAT ASKED (owner word, 25 Nov 2026).
  // Twenty-five store requests were rejected with no reason and no notice: the
  // store saw the card disappear from its board and re-raised the same buy.
  if (String(pr.status) === 'Rejected' && String(before.status) !== 'Rejected') {
    const why = String(patch.decisionNote ?? before.decisionNote ?? '').trim();
    const asker =
      String(before.source || 'Store') === 'Engineering' ? 'Engineering,Engineering & Maintenance'
      : String(before.source || 'Store') === 'TM' ? 'Transport Manager'
      : 'Parts & Store,Inventory,Head of Inventory';
    try {
      await notify(
        'Procurement',
        'Purchase request declined',
        `${pr.linkedId || pr.partName} • ${pr.partName} ×${pr.quantity}` +
          (pr.truckReg ? ` for ${pr.truckReg}` : '') +
          ` was declined by Procurement${why ? ': ' + why : '.'}`,
        'warning',
        asker,
        {
          module: 'Procurement',
          eventKey: 'procurement.po_rejected',
          refId: pr.id,
          refLabel: pr.linkedId || pr.partName,
          actionRoles: [],
        },
      );
    } catch (e: any) {
      console.error('[po] rejected notice failed:', e?.message || e);
    }
  }
  res.json(userSeesCost(req) ? pr : stripPoCost(pr));
});

/**
 * A RECEIVED BUY CAN BE PRICED AGAIN — ON THE RECORD (owner report, 30 Nov 2026).
 *
 * PO-00051 was received on 28 Nov at ₦8,000 a unit where the same part cost
 * ₦80,000 three days earlier: one zero, and ₦144,000 of spend that no report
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
    if (next > 1000000000) return res.status(400).json({ error: 'That unit cost looks like a typo — over ₦1bn per unit.' });
    const was = Number(po.receivedUnitCost ?? po.unitPrice ?? 0);
    if (Math.abs(next - was) < 0.01) return res.status(400).json({ error: 'That is already the price recorded on the receipt.' });
    const why = String(req.body?.reason || '').trim();
    if (!why) return res.status(400).json({ error: 'Say why the price is being corrected — the note is the audit trail.' });
    const naira = (n: number) => '₦' + Math.round(n).toLocaleString('en-NG');
    const actor = actingUser(req);
    const stamp = new Date().toLocaleString('en-GB', {
      timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    const trail = 'Price corrected ' + stamp + ' by ' + actor + ': ' + naira(was) + ' → ' + naira(next) + ' per unit — ' + why;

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
          note: 'Receipt repriced ' + naira(was) + ' → ' + naira(next) + ' on ' + po.linkedId + ' — ' + why,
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
        record: ((po.linkedId || po.partName) + ' ' + naira(was) + ' → ' + naira(next)).slice(0, 120),
        device: 'Web', ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '—').toString(),
      },
    }).catch(() => {});
    await notify('Procurement', 'A received price was corrected',
      po.partName + ' on ' + po.linkedId + ': ' + naira(was) + ' → ' + naira(next) + ' a unit, corrected by ' + actor + ' — ' + why + '. ' + shelf.note + '.',
      'warning', 'Procurement,Transport Manager,Head of Inventory,Inventory',
      { module: 'Procurement', eventKey: 'procurement.price_corrected', refId: po.id, refLabel: po.linkedId || po.partName },
    ).catch(() => {});
    res.json({ request: updated, shelf });
  } catch (e: any) {
    console.error('PO cost correction failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not correct that price.' });
  }
});

// --- PROCUREMENT & DOCUMENTS (PRD, 6 Nov 2026) -----------------------------
/*
 * The buying desk's own surface: vendors, the receipt that lands stock, and the
 * purchase paper trail. Receiving is the one door a purchase comes through — it
 * writes the shelf at a weighted average cost, the Purchase movement, the PO's
 * actual figures, the scanned proof of purchase, and pings whoever asked.
 */
const VENDOR_WRITE_ROLES = [
  'Procurement', 'Procurement Officer', 'Procurement Manager', 'Procurement Clerk',
  'Head of Procurement', 'Purchasing Officer', 'Buyer',
  'Platform Admin', 'Transport Manager',
];
const DOC_KINDS = ['Receipt', 'Invoice', 'Waybill', 'Bill of Lading'];
const DOC_MIME = ['application/pdf', 'image/png', 'image/jpeg'];
/**
 * PROOF OF PURCHASE LIVES ON THE SERVER'S OWN DISK.
 *
 * Receipts used to sit inside the database as base64 text, which inflates every
 * scan by a third and grows the one file the whole platform depends on. They now
 * land in DOCS_ROOT on this VPS — no bucket, no third-party storage — and the
 * row keeps only a `file:YYYY-MM/uuid.jpg` pointer with its size and type.
 * Rows written before this change still carry an inline data URL and keep working.
 * Set PROCUREMENT_DOCS_DIR to move the folder (a second drive, say).
 */
const DOC_MAX_BYTES = 10 * 1024 * 1024;
const DOCS_ROOT = process.env.PROCUREMENT_DOCS_DIR || '/var/www/fleetopsx-docs';
const DOC_POINTER = 'file:';

/** Resolve a stored pointer inside DOCS_ROOT, refusing any path that escapes it. */
function docDiskPath(relative: string) {
  const root = path.resolve(DOCS_ROOT);
  const full = path.resolve(root, String(relative || '').replace(/^\/+/, ''));
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error('Document path escapes the document store.');
  }
  return full;
}

/** Decode an uploaded data URL straight onto disk; the row keeps the pointer. */
async function storeDocument(dataUrl: string, mimeType: string) {
  const comma = dataUrl.indexOf(',');
  const buffer = Buffer.from(dataUrl.slice(comma + 1), 'base64');
  const ext = mimeType === 'application/pdf' ? 'pdf' : mimeType === 'image/png' ? 'png' : 'jpg';
  const relative = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
  const full = docDiskPath(relative);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buffer);
  return { ref: DOC_POINTER + relative, bytes: buffer.length };
}

/** Turn a stored pointer back into the data URL the desk's Open button expects. */
async function withDocumentBody(doc: any) {
  const ref = typeof doc?.dataUrl === 'string' ? doc.dataUrl : '';
  if (!ref.startsWith(DOC_POINTER)) return doc; // legacy inline rows
  try {
    const buffer = await fs.readFile(docDiskPath(ref.slice(DOC_POINTER.length)));
    return { ...doc, dataUrl: `data:${doc.mimeType || 'application/octet-stream'};base64,${buffer.toString('base64')}` };
  } catch {
    return { ...doc, dataUrl: null, missing: true };
  }
}

app.get('/api/vendors', authenticate, async (_req, res) => {
  res.json(await prisma.vendor.findMany({ orderBy: { name: 'asc' } }));
});
app.post('/api/vendors', authenticate, authorize(...VENDOR_WRITE_ROLES), async (req: any, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'A vendor needs a name.' });
  const data: any = { name };
  for (const k of ['contactName', 'phone', 'email', 'location', 'notes', 'status']) {
    if (req.body?.[k] !== undefined) data[k] = String(req.body[k] ?? '').trim() || null;
  }
  try {
    res.status(201).json(await prisma.vendor.create({ data }));
  } catch (e: any) {
    res.status(e?.code === 'P2002' ? 409 : 500).json({
      error: e?.code === 'P2002' ? name + ' is already in the vendor directory.' : e?.message || 'Could not save the vendor.',
    });
  }
});
app.patch('/api/vendors/:id', authenticate, authorize(...VENDOR_WRITE_ROLES), async (req, res) => {
  const data: any = {};
  for (const k of ['name', 'contactName', 'phone', 'email', 'location', 'notes', 'status']) {
    if (req.body?.[k] !== undefined) data[k] = String(req.body[k] ?? '').trim() || null;
  }
  if (req.body?.name !== undefined && !data.name) return res.status(400).json({ error: 'A vendor needs a name.' });
  res.json(await prisma.vendor.update({ where: { id: req.params.id }, data }));
});
app.delete('/api/vendors/:id', authenticate, authorize(...VENDOR_WRITE_ROLES), async (req, res) => {
  await prisma.vendor.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

/** Every purchase line ever booked — a part's price trail across vendors. */
app.get('/api/vendors/price-history', authenticate, async (req, res) => {
  const rows = await prisma.inventoryMovement.findMany({
    where: { kind: 'Purchase' }, orderBy: { actedAt: 'desc' }, take: 500,
  });
  if (!userSeesCost(req)) return res.json(rows.map((m: any) => { const { unitCost, value, ...visible } = m; return visible; }));
  res.json(rows);
});

app.get('/api/procurement/documents', authenticate, async (req, res) => {
  // Receipts carry the money (PRD §6): only a cost-visible session may list
  // them, never the store floor.
  if (!userSeesCost(req)) return res.status(403).json({ error: 'Proof of purchase is a costing document — Procurement, the TM and the admin read it.' });
  res.json(await prisma.procurementDocument.findMany({
    select: { id: true, procurementId: true, kind: true, fileName: true, mimeType: true, size: true, vendor: true, uploadedBy: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: 200,
  }));
});
app.get('/api/procurement/documents/:id', authenticate, async (req, res) => {
  if (!userSeesCost(req)) return res.status(403).json({ error: 'Proof of purchase is a costing document — Procurement, the TM and the admin read it.' });
  const doc = await prisma.procurementDocument.findUnique({ where: { id: req.params.id } });
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  const body = await withDocumentBody(doc);
  if (body.missing) return res.status(410).json({ error: 'That file is no longer on the server — re-upload it.' });
  res.json(body);
});

/**
 * FILE A PROOF OF PURCHASE ON ITS OWN — the receipt the desk scans today for a
 * purchase booked last week, the waybill that arrives before the goods, the
 * invoice a vendor emails later. The documents tab used to be read-only, so
 * paperwork had nowhere to go unless a receive dialog was open at that moment.
 * It may name a PO, or stand alone with its vendor.
 */
app.post('/api/procurement/documents', authenticate, authorize(...VENDOR_WRITE_ROLES), express.json({ limit: '16mb' }), async (req: any, res) => {
  try {
    const body = req.body || {};
    const mimeType = String(body.mimeType || '').toLowerCase();
    const dataUrl = String(body.dataUrl || '');
    if (!DOC_MIME.includes(mimeType)) return res.status(400).json({ error: 'Documents must be PDF, JPEG or PNG.' });
    if (!dataUrl.startsWith('data:')) return res.status(400).json({ error: 'That upload is malformed — re-attach the file.' });
    const bytes = Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75);
    if (bytes > DOC_MAX_BYTES) return res.status(400).json({ error: (body.fileName || 'That file') + ' is over 10 MB — compress it and try again.' });
    const procurementId = body.procurementId ? String(body.procurementId) : null;
    let vendor = String(body.vendor || '').trim() || null;
    if (procurementId) {
      const po = await prisma.procurementRequest.findUnique({ where: { id: procurementId }, select: { id: true, vendor: true } });
      if (!po) return res.status(404).json({ error: 'That PO does not exist — pick the buy this document belongs to, or file it unattached.' });
      vendor = vendor || po.vendor || null;
    }
    // The bytes go to the disk; the row keeps the pointer, the size and the type.
    const stored = await storeDocument(dataUrl, mimeType);
    let doc: any;
    try {
      doc = await prisma.procurementDocument.create({
        data: {
          procurementId, vendor,
          kind: DOC_KINDS.includes(String(body.kind)) ? String(body.kind) : 'Receipt',
          fileName: String(body.fileName || 'document'),
          mimeType, size: stored.bytes, dataUrl: stored.ref,
          uploadedBy: actingUser(req),
        },
      });
    } catch (e) {
      // Never leave an orphan file behind when the row is refused.
      await fs.unlink(docDiskPath(stored.ref.slice(DOC_POINTER.length))).catch(() => null);
      throw e;
    }
    const { dataUrl: _bytes, ...meta } = doc as any;
    res.status(201).json(meta);
  } catch (e: any) {
    res.status(500).json({ error: 'That document could not be filed — try again.' });
  }
});

/**
 * RECEIVE A PURCHASE — quantity + unit cost in, shelf + ledger + PO + paperwork
 * out, and the requesting desk told the part is available. Refuses a PO that
 * was already received so one delivery can never add its stock twice.
 */
/*
 * PO-APPROVAL-GATE — TM Procurement PRD §1. Procurement cannot spend company
 * money without the Transport Manager's explicit authorization: a part PO
 * carries its vendor and quoted unit cost to the TM, who approves it (the
 * quote is frozen as the figure later receipts are measured against, PRD §3)
 * or queries it back with a note.
 */
const PO_DECIDER_ROLES = ['Transport Manager', 'Platform Admin'];
app.post('/api/procurement/:id/submit', authenticate, authorize(...VENDOR_WRITE_ROLES), async (req: any, res) => {
  try {
    const po = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
    if (!po) return res.status(404).json({ error: 'Procurement request not found' });
    if (po.kind === 'Fuel') return res.status(400).json({ error: 'Fuel POs are raised by the Transport Manager himself.' });
    // A Draft PO is a draft: submitting it is exactly what this route is for.
    if (!['Draft', 'Requested', 'Sourcing', 'Queried'].includes(po.status)) {
      return res.status(409).json({ error: 'Only a draft PO can be submitted — this one is ' + po.status + '.' });
    }
    const vendor = String(req.body?.vendor ?? po.vendor ?? '').trim();
    const quoted = Number(req.body?.unitPrice ?? po.unitPrice);
    if (!vendor) return res.status(400).json({ error: 'Name the vendor this part will be bought from.' });
    if (!Number.isFinite(quoted) || quoted <= 0) return res.status(400).json({ error: 'Enter the quoted unit cost — the Transport Manager approves an amount, not a blank.' });
    const justification = String(req.body?.note ?? po.note ?? '').trim();
    const updated = await prisma.procurementRequest.update({
      where: { id: po.id },
      data: {
        vendor, unitPrice: quoted, quotedUnitCost: quoted, note: justification || po.note,
        status: 'Awaiting TM Approval', submittedAt: new Date(), submittedBy: actingUser(req),
        decisionNote: null, approvedAt: null, approvedBy: null,
      },
    });
    const total = quoted * updated.quantity;
    void notify('Procurement', 'PO awaiting your approval',
      updated.linkedId + ' • ' + updated.quantity + ' × ' + updated.partName + ' from ' + vendor +
        ' at ₦' + Math.round(quoted).toLocaleString('en-NG') + ' each (₦' + Math.round(total).toLocaleString('en-NG') + ').',
      'warning', 'Transport Manager,Platform Admin', {
        module: 'Procurement', eventKey: 'procurement.po_submitted', refId: updated.id, refLabel: updated.linkedId,
        actionRoles: ['Transport Manager'],
      });
    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Could not submit the PO.' });
  }
});
app.post('/api/procurement/:id/decision', authenticate, authorize(...PO_DECIDER_ROLES), async (req: any, res) => {
  try {
    const po = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
    if (!po) return res.status(404).json({ error: 'Procurement request not found' });
    if (po.status !== 'Awaiting TM Approval') return res.status(409).json({ error: 'This PO is not waiting for a decision — it is ' + po.status + '.' });
    const approve = req.body?.approve === true;
    const note = String(req.body?.note || '').trim();
    if (!approve && !note) return res.status(400).json({ error: 'Say why — Procurement needs to know what to change (e.g. find a cheaper vendor).' });
    const by = actingUser(req);
    const data = approve
      ? { status: 'Approved', approvedAt: new Date(), approvedBy: by, decisionNote: note || null, quotedUnitCost: po.quotedUnitCost ?? po.unitPrice }
      : { status: 'Queried', decisionNote: note, approvedAt: null, approvedBy: null };
    /**
     * ONE REQUEST, ONE SIGNATURE (owner word, 25 Nov 2026).
     *
     * A truck's four items are raised and approved as one request now, so they
     * are signed as one: approving the request approves every line of it. Only
     * a buy carrying a generated reference (PO-…) groups — a legacy row whose
     * linked reference is a shelf SKU stays exactly one decision.
     */
    const groupRef = String(po.linkedId || '').trim();
    const siblings = groupRef.startsWith('PO-')
      ? await prisma.procurementRequest.findMany({
          where: { linkedId: groupRef, status: 'Awaiting TM Approval' },
          select: { id: true },
        })
      : [];
    const ids = siblings.length > 1 ? siblings.map((s) => s.id) : [po.id];
    await prisma.procurementRequest.updateMany({ where: { id: { in: ids } }, data });
    const updated = (await prisma.procurementRequest.findUnique({ where: { id: po.id } })) || po;
    void notify('Procurement', approve ? 'PO approved — you may buy' : 'PO queried by the Transport Manager',
      updated.linkedId + ' • ' + updated.partName + (approve ? ' approved by ' + by + '.' : ': ' + note),
      approve ? 'success' : 'warning', VENDOR_WRITE_ROLES.filter((r) => !PO_DECIDER_ROLES.includes(r)).join(','), {
        module: 'Procurement', eventKey: approve ? 'procurement.po_approved' : 'procurement.po_queried',
        refId: updated.id, refLabel: updated.linkedId, actionRoles: ['Procurement'],
      });
    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Could not save the decision.' });
  }
});
/**
 * THE BUYING DESK APPROVES FIRST (owner word, 25 Nov 2026).
 *
 * A store request used to sit on two desks at once: Procurement saw a row it
 * had no clean way to move, and the Transport Manager's inbox carried the same
 * request before anyone had looked at it — "two of them see the same thing".
 *
 * The chain is now store → Procurement → Transport Manager. Procurement reads
 * the request and either approves it (it then reaches the TM's queue with the
 * budgeted amount, and any vendor or quote they already know) or declines it
 * with a reason that goes straight back to the store. The TM never sees a
 * request that hasn't been through them.
 *
 * One decision covers the whole request: every open line sharing the buying
 * reference moves together, so a four-item request is one approval, not four.
 */
app.post('/api/procurement/:id/review', authenticate, authorize(...VENDOR_WRITE_ROLES), async (req: any, res) => {
  try {
    const po = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
    if (!po) return res.status(404).json({ error: 'Procurement request not found.' });
    if (po.kind === 'Fuel') {
      return res.status(400).json({ error: 'Fuel buys are raised by the Transport Manager himself — this desk receives them.' });
    }
    const OPEN = ['Draft', 'Requested', 'Sourcing', 'Queried'];
    if (!OPEN.includes(String(po.status))) {
      return res.status(409).json({
        error: `This request is not waiting on Procurement review — it is ${po.status}.`,
      });
    }
    const approve = req.body?.approve === true;
    const note = String(req.body?.note || '').trim();
    const by = actingUser(req);
    // The whole request moves together: siblings share one buying reference.
    const siblings = String(po.linkedId || '').trim()
      ? await prisma.procurementRequest.findMany({
          where: { linkedId: String(po.linkedId).trim(), kind: 'Part', status: { in: OPEN } },
        })
      : [];
    const rows = siblings.length ? siblings : [po];
    const ids = rows.map((r) => r.id);

    if (!approve) {
      if (!note) return res.status(400).json({ error: 'Say why this request is being rejected — the store reads the reason.' });
      await prisma.procurementRequest.updateMany({
        where: { id: { in: ids } },
        data: { status: 'Rejected', decisionNote: note },
      });
      const asker =
        String(po.source || 'Store') === 'Engineering' ? 'Engineering,Engineering & Maintenance'
        : String(po.source || 'Store') === 'TM' ? 'Transport Manager'
        : 'Parts & Store,Inventory,Head of Inventory';
      await notify(
        'Procurement',
        'Purchase request declined',
        `${po.linkedId || po.partName} • ${rows.map((r) => r.partName).join(', ')}${po.truckReg ? ' for ' + po.truckReg : ''} — declined by ${by}: ${note}`,
        'warning',
        asker,
        {
          module: 'Procurement',
          eventKey: 'procurement.po_rejected',
          refId: po.id,
          refLabel: po.linkedId || po.partName,
          actionRoles: [],
        },
      );
      return res.json({ ok: true, group: po.linkedId, rejected: rows.length, status: 'Rejected' });
    }

    // Approved: the buy now belongs to the Transport Manager's queue. Each line
    // keeps its own budgeted figure; a vendor or quote given here is applied to
    // every line that carries no figure of its own.
    const vendor = String(req.body?.vendor ?? po.vendor ?? '').trim();
    const quoted = Number(req.body?.unitPrice ?? 0);
    const now = new Date();
    let total = 0;
    for (const row of rows) {
      const rowPrice = Number(row.unitPrice ?? 0) > 0 ? Number(row.unitPrice) : Number.isFinite(quoted) && quoted > 0 ? quoted : 0;
      total += rowPrice * row.quantity;
      await prisma.procurementRequest.update({
        where: { id: row.id },
        data: {
          status: 'Awaiting TM Approval',
          submittedAt: now,
          submittedBy: by,
          decisionNote: note || null,
          approvedAt: null,
          approvedBy: null,
          ...(vendor ? { vendor } : {}),
          ...(rowPrice > 0 ? { unitPrice: rowPrice, quotedUnitCost: rowPrice } : {}),
        },
      });
    }
    await notify(
      'Procurement',
      'PO awaiting your approval',
      `${po.linkedId || po.partName} • ${rows.length} line(s)${po.truckReg ? ' for ' + po.truckReg : ''}` +
        (total > 0 ? ` at about ₦${Math.round(total).toLocaleString('en-NG')}` : '') +
        ` — approved by Procurement (${by}) and sent to you.`,
      'warning',
      'Transport Manager,Platform Admin',
      {
        module: 'Procurement',
        eventKey: 'procurement.po_submitted',
        refId: po.id,
        refLabel: po.linkedId || po.partName,
        actionRoles: ['Transport Manager'],
      },
    );
    res.json({ ok: true, group: po.linkedId, approved: rows.length, status: 'Awaiting TM Approval' });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Could not save the review.' });
  }
});

// RECEIPT-NEEDS-TM: the receive logic, run on the desk's Receive (to HOLD the
// receipt) and again on the Transport Manager's confirmation (to LAND it).
const procurementReceive = async (req: any, res: any) => {
  try {
    const po = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
    if (!po) return res.status(404).json({ error: 'Procurement request not found' });
    if (po.status === 'Procured') return res.status(409).json({ error: 'This PO is already received — its stock was booked once already.' });
    if (po.kind === 'Fuel') return res.status(400).json({ error: 'Fuel deliveries are received on the fuel desk — this desk books parts and equipment.' });
    if (po.status === 'Rejected') return res.status(409).json({ error: 'That request was rejected — reopen it on the inbox before receiving.' });
    if (po.status === 'Awaiting Receipt Approval') {
      return res.status(409).json({ error: 'This delivery is waiting for the Transport Manager to confirm the receipt — it enters stock once he approves.' });
    }
    // PO-APPROVAL-GATE: no company money moves before the Transport Manager signs.
    if (po.status !== 'Approved') {
      return res.status(409).json({ error: 'This PO is not approved yet — add the vendor and quoted unit cost, submit it to the Transport Manager, and receive it once approved.' });
    }
    const b = req.body || {};
    const qty = Math.trunc(Number(b.quantity ?? po.quantity));
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'Quantity received must be a positive whole number.' });
    const unitCost = Number(b.unitCost ?? po.unitPrice ?? 0);
    if (!Number.isFinite(unitCost) || unitCost < 0) return res.status(400).json({ error: 'Unit cost must be zero or more.' });
    if (qty > 100000) return res.status(400).json({ error: 'That quantity looks like a typo — over 100,000 units on one receipt.' });
    if (unitCost > 1000000000) return res.status(400).json({ error: 'That unit cost looks like a typo — over ₦1bn per unit.' });
    const partName = String(b.name || po.partName || '').trim();
    const sku = String(b.sku || po.sku || partName).trim();
    const category = String(b.category || po.category || 'General').trim();
    const vendor = String(b.vendor || po.vendor || '').trim();
    if (!sku) return res.status(400).json({ error: 'The purchase needs a part to land on.' });
    // PRD §7: a purchase always names its supplier, so receiving files it in the
    // directory — the list fills itself from real buying instead of staying empty
    // until someone types it in twice.
    if (vendor) {
      await prisma.vendor
        .upsert({ where: { name: vendor }, update: {}, create: { name: vendor } })
        .catch(() => null);
    }

    // Proof of purchase is OPTIONAL (owner word, 18 Nov 2026: "make upload
    // invoice optional"). A delivery is booked when the goods physically land;
    // the invoice often follows by email days later, and the desk has its own
    // Documents tab to file that scan against the PO when it arrives. Any
    // document that IS attached is still validated and stored exactly as before.
    const incoming = Array.isArray(b.documents) ? b.documents : [];
    if (incoming.length > 6) return res.status(400).json({ error: 'Up to six documents per purchase.' });
    const docs: any[] = [];
    for (const d of incoming) {
      const mimeType = String(d?.mimeType || '').toLowerCase();
      const dataUrl = String(d?.dataUrl || '');
      if (!DOC_MIME.includes(mimeType)) return res.status(400).json({ error: 'Documents must be PDF, JPEG or PNG.' });
      if (!dataUrl.startsWith('data:')) return res.status(400).json({ error: 'That upload is malformed — re-attach the file.' });
      const bytes = Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75);
      if (bytes > DOC_MAX_BYTES) return res.status(400).json({ error: (d?.fileName || 'That file') + ' is over 10 MB — compress it and try again.' });
      // Same rule as a standalone upload: disk for the bytes, pointer in the row.
      const stored = await storeDocument(dataUrl, mimeType);
      docs.push({
        kind: DOC_KINDS.includes(String(d?.kind)) ? String(d.kind) : 'Receipt',
        fileName: String(d?.fileName || 'document'), mimeType, size: stored.bytes, dataUrl: stored.ref,
        vendor: vendor || null, uploadedBy: actingUser(req),
      });
    }

    // RECEIPT-NEEDS-TM: the desk's Receive stops here — the figures and the
    // proof are filed on the PO and the Transport Manager confirms them before a
    // single unit reaches the shelf or the books.
    if (!req.receiptConfirmedBy) {
      if (docs.length) {
        await prisma.procurementDocument.createMany({
          data: docs.map((d) => ({ ...d, procurementId: po.id, movementId: null })),
        });
      }
      const held = await prisma.procurementRequest.update({
        where: { id: po.id },
        data: {
          status: 'Awaiting Receipt Approval',
          partName, vendor: vendor || po.vendor, sku, category,
          receivedQty: qty, receivedUnitCost: unitCost,
          receivedBy: actingUser(req), receivedAt: new Date(),
          ...(b.note !== undefined && String(b.note).trim() ? { note: String(b.note).trim() } : {}),
        },
      });
      try {
        await notify(
          'Procurement',
          'Receipt to confirm',
          partName + ' × ' + qty + ' at ₦' + Math.round(unitCost).toLocaleString() + ' each (₦' +
            Math.round(qty * unitCost).toLocaleString() + ')' + (vendor ? ' from ' + vendor : '') +
            ' — received by ' + actingUser(req) + ' against ' + po.linkedId +
            '. Confirm the quantity and the price before it enters stock.',
          'warning',
          'Transport Manager,Platform Admin',
          { module: 'Procurement', eventKey: 'procurement.receipt_pending', refId: po.id, refLabel: po.linkedId, actionRoles: ['Transport Manager'] },
        );
      } catch (_) { /* the hold stands even if the alert fails */ }
      return res.json({ request: held, pending: true, documents: docs.length });
    }

    // The shelf takes the quantity; its book price becomes the weighted average
    // of everything ever paid for it (the tank's rule), so one expensive
    // delivery cannot spike a truck's maintenance file.
    const item = await prisma.inventoryItem.findFirst({ where: { sku } });
    const existingQty = Math.max(0, item?.stock ?? 0);
    const existingCost = Number((item as any)?.currentWac ?? 0) || Number(item?.unitCost ?? 0);
    const stock = existingQty + qty;
    const reorderLevel = item?.reorderLevel ?? Math.max(2, Math.ceil(qty / 2));
    const shelf = item
      ? await prisma.inventoryItem.update({
          where: { id: item.id },
          data: {
            stock,
            status: inventoryStatus(stock, reorderLevel),
            // What this delivery actually cost is the NEXT purchase's budget.
            ...shelfCost({
              onShelf: existingQty,
              wac: existingCost,
              quantity: qty,
              unitCost,
              event: 'purchase',
              lastPurchase: (item as any)?.lastPurchasePrice,
            }),
            supplier: vendor || item.supplier,
          },
        })
      : await prisma.inventoryItem.create({
          data: {
            name: partName || sku, sku, category, stock, reorderLevel,
            ...shelfCost({ onShelf: 0, wac: 0, quantity: qty, unitCost, event: 'purchase' }),
            location: 'Store', supplier: vendor, vehicleCompatibility: '',
            status: inventoryStatus(stock, reorderLevel),
          },
        });
    const movement = await writeMovement({
      itemId: shelf.id, itemName: shelf.name, sku: shelf.sku, kind: 'Purchase',
      quantity: qty, unitCost, value: qty * unitCost, vendor,
      reference: /^PO-/.test(String(po.linkedId || '')) ? String(po.linkedId) : 'PO ' + po.linkedId, truckReg: po.truckReg || '',
      note: String(b.note || '').trim() || ('Received against ' + po.linkedId),
      actedBy: actingUser(req),
    });
    const saved = docs.length
      ? await prisma.procurementDocument.createMany({
          data: docs.map((d) => ({ ...d, procurementId: po.id, movementId: movement?.id ?? null })),
        })
      : { count: 0 };
    const updated = await prisma.procurementRequest.update({
      where: { id: po.id },
      data: {
        status: 'Procured', vendor: vendor || po.vendor, itemId: shelf.id, sku, category,
        unitPrice: unitCost, receivedAt: new Date(), receivedBy: req.receiptReceivedBy || actingUser(req),
        receivedQty: qty, receivedUnitCost: unitCost,
        ...(req.receiptConfirmedBy ? { decisionNote: 'Receipt confirmed by ' + req.receiptConfirmedBy } : {}),
      },
    });

    // A vendor moving the price more than 15% above the line's old cost is
    // flagged, not silently averaged away (PRD §7) — measured against the last
    // price actually paid, because the blend moves with every delivery.
    const poBaseline = Number((shelf as any).lastPurchasePrice ?? 0) || existingCost;
    if (poBaseline > 0 && unitCost > poBaseline * 1.15) {
      const pct = Math.round(((unitCost - poBaseline) / poBaseline) * 100);
      await notify('Inventory', 'Vendor price increase', `${partName}: ${vendor || 'the vendor'} moved the unit price from ${Math.round(poBaseline).toLocaleString()} to ${Math.round(unitCost).toLocaleString()} (+${pct}%).`, 'warning', 'Head of Inventory,Procurement,Transport Manager', { module: 'Inventory', eventKey: 'inventory.price_increase', refId: shelf.id, refLabel: partName, actionRoles: ['Procurement'] });
    }
    // THE SHELF NOW COVERS PAUSED TICKETS (PRD §4): the moment stock lands, the
    // store floor's held handoffs resume — oldest first, and only what this
    // delivery can actually cover.
    if (shelf.stock > 0) {
      let coverable = qty;
      const paused = await prisma.inventoryRequisition.findMany({
        where: { itemId: shelf.id, status: 'Awaiting Procurement' },
        orderBy: { date: 'asc' },
      });
      for (const ticket of paused) {
        if (ticket.quantity > coverable) continue;
        coverable -= ticket.quantity;
        await prisma.inventoryRequisition.update({ where: { id: ticket.id }, data: { status: 'Awaiting Pickup' } });
        await notify('Inventory', 'Back in stock — handoff resumed', `${partName} is back on the shelf; ${ticket.part} for ${ticket.truckReg} returned to the store floor queue.`, 'info', 'Inventory,Head of Inventory,Store Floor Attendant,Engineering', { module: 'Inventory', eventKey: 'inventory.reactivated', refId: ticket.id, refLabel: ticket.part, actionRoles: ['Head of Inventory', 'Store Floor Attendant', 'Inventory'] });
      }
    }
    // Ping the desk that asked (PRD §4) — the inbox it came from hears first.
    const desk = po.source === 'Engineering' ? 'Engineering'
      : po.source === 'TM' ? 'Transport Manager'
      : po.source === 'Procurement' ? 'Procurement' : 'Parts & Store';
    await notify(
      desk === 'Engineering' ? 'Engineering' : 'Inventory',
      'Procured — back on the shelf',
      `${partName} × ${qty} received against ${po.linkedId}${vendor ? ' from ' + vendor : ''} — now on the shelf for issue.`,
      'success',
      ['Parts & Store', desk, 'Procurement', 'Transport Manager', 'Head of Inventory'].join(','),
      { module: 'Inventory', eventKey: 'parts.procured', refId: po.id, refLabel: partName },
    );
    res.json({ request: updated, item: shelf, documents: saved.count });
  } catch (e: any) {
    console.error('PO receive failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not receive that purchase.' });
  }
};
app.post('/api/procurement/:id/receive', authenticate, authorize(...VENDOR_WRITE_ROLES), express.json({ limit: '16mb' }), procurementReceive);

// RECEIPT-NEEDS-TM: the Transport Manager confirms (or rejects) a held receipt.
app.post('/api/procurement/:id/receipt-decision', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res: any) => {
  try {
    const po = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
    if (!po) return res.status(404).json({ error: 'Procurement request not found' });
    if (po.status !== 'Awaiting Receipt Approval') {
      return res.status(409).json({ error: 'This receipt is not waiting for confirmation — it may already have been decided.' });
    }
    const by = actingUser(req);
    const approve = req.body?.approve !== false;
    if (!approve) {
      const reason = String(req.body?.reason || '').trim();
      if (!reason) return res.status(400).json({ error: 'Give a reason for rejecting the receipt.' });
      const claim = await prisma.procurementRequest.updateMany({
        where: { id: po.id, status: 'Awaiting Receipt Approval' },
        data: {
          status: 'Approved', receivedQty: null, receivedUnitCost: null, receivedAt: null, receivedBy: null,
          decisionNote: 'Receipt rejected by ' + by + ': ' + reason,
        },
      });
      if (claim.count === 0) return res.status(409).json({ error: 'Someone else decided this receipt first.' });
      try {
        await notify('Procurement', 'Receipt rejected', po.partName + ' (' + po.linkedId + ') — ' + by + ' rejected the receipt: ' + reason + '. Correct it and receive again.',
          'warning', 'Procurement,Transport Manager', { module: 'Procurement', eventKey: 'procurement.receipt_rejected', refId: po.id, refLabel: po.linkedId, actionRoles: ['Procurement'] });
      } catch (_) { /* best-effort */ }
      return res.json(await prisma.procurementRequest.findUnique({ where: { id: po.id } }));
    }
    // Approve: claim the receipt (one decision wins), then land it through the
    // ORIGINAL receive logic with the figures the desk filed.
    const claim = await prisma.procurementRequest.updateMany({
      where: { id: po.id, status: 'Awaiting Receipt Approval' },
      data: { status: 'Approved' },
    });
    if (claim.count === 0) return res.status(409).json({ error: 'Someone else decided this receipt first.' });
    req.receiptConfirmedBy = by;
    req.receiptReceivedBy = po.receivedBy || null;
    req.body = {
      name: po.partName, sku: po.sku, category: po.category, vendor: po.vendor,
      quantity: po.receivedQty, unitCost: po.receivedUnitCost, note: po.note, documents: [],
    };
    await procurementReceive(req, res);
    if (res.statusCode >= 400) {
      // Landing failed: the receipt goes back to waiting, untouched.
      await prisma.procurementRequest.updateMany({
        where: { id: po.id, status: 'Approved' },
        data: { status: 'Awaiting Receipt Approval' },
      }).catch(() => null);
    }
  } catch (e: any) {
    if (!res.headersSent) res.status(500).json({ error: e?.message || 'Could not decide that receipt.' });
  }
});

// --- FUEL ---
app.get('/api/fuel', authenticate, async (_req, res) => {
  res.json(await prisma.fuelRequisition.findMany({ orderBy: { createdAt: 'desc' } }));
});
app.post('/api/fuel', authenticate, authorize('Platform Admin', 'Transport Manager', 'Fleet Operations', 'Fleet Field Ops', 'Fleet Field Operations', 'Accounts', 'Accountant', 'Driver', 'Lubricant', 'Fuel Manager', 'Fuel Management', 'Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance'), async (req: any, res) => {
  // FUEL-CREATE-WHITELIST: the requisition's own lines only. Raw passthrough
  // let any signed-in caller invent approved litrages, costs or dates from
  // fields the client never sent.
  const FUEL_FIELDS = ['tripId', 'truckReg', 'driverName', 'requiredLitres', 'approvedLitres', 'expectedConsumption', 'standardEfficiency', 'odometer', 'cost', 'date'];
  const body = req.body || {};
  const data: any = {};
  for (const key of FUEL_FIELDS) if (body[key] !== undefined) data[key] = body[key];
  for (const required of ['tripId', 'truckReg', 'driverName']) {
    if (data[required] === undefined || data[required] === null || String(data[required]).trim() === '') {
      return res.status(400).json({ error: `${required} is required to raise a fuel requisition.` });
    }
  }
  res.json(await prisma.fuelRequisition.create({ data }));
});
app.patch('/api/fuel/:id', authenticate, authorize('Platform Admin', 'Transport Manager', 'Accounts', 'Accountant'), async (req, res) => {
  // Every approval is ONE expense: PATCH is also called to correct a field or
  // re-send a status, so without this a second save of the same row (or any
  // swim at the status other than Approved) double-billed the trip in the
  // expense ledger forever.
  const before = await prisma.fuelRequisition.findUnique({ where: { id: req.params.id } });
  if (!before) return res.status(404).json({ error: 'Fuel record not found' });
  const FUEL_REQ_FIELDS = ['status', 'vehicle', 'litres', 'purpose', 'note', 'authorizedBy', 'declineReason', 'driver', 'plate', 'department'];
  const fuelData: any = {};
  for (const key of FUEL_REQ_FIELDS) {
    if ((req.body || {})[key] !== undefined) fuelData[key] = req.body[key];
  }
  const fuel = await prisma.fuelRequisition.update({ where: { id: req.params.id }, data: fuelData });
  const approvedNow = req.body.status === 'Approved' && before.status !== 'Approved';
  if (approvedNow) {
    const dup = await prisma.expense.findFirst({
      where: { requester: fuel.driverName, amount: fuel.cost, description: `Fuel for ${fuel.truckReg} / trip ${fuel.tripId}` },
    });
    if (!dup) {
      await prisma.expense.create({
        data: {
          requester: fuel.driverName,
          department: 'Fleet Manager',
          type: 'Fuel',
          category: 'Fuel',
          amount: fuel.cost,
          description: `Fuel for ${fuel.truckReg} / trip ${fuel.tripId}`,
          status: 'Approved',
        },
      });
    }
  }
  res.json(fuel);
});

// --- NOTIFICATIONS ---
/**
 * What the Transport Manager's control panel reads first: how much is
 * unread and how much needs a decision, broken down by the department that
 * sent it. One query, so the badge and the panel can never disagree.
 */
app.get('/api/notifications/summary', authenticate, async (req: any, res) => {
  const rows = await prisma.notification.findMany({
    where: { AND: [await notificationScope(req), notDismissed(req)] },
    // eventKey + refId are what openDecisionIds resolves a decision against
    // its record — without them every row looked unresolvable.
    select: { id: true, module: true, category: true, title: true, body: true, read: true, readBy: true, actionRequired: true, actionRoles: true, eventKey: true, refId: true, refLabel: true, createdAt: true },
  });
  const me = String(req.user?.id || '');
  // The seat's whole family, so a badge addressed to the head of the department
  // also counts for the department's own login (owner word, 17 Nov 2026).
  const myRoles = seatedRoles(req);
  // A decision seat's bell counts its own queue only (see DECISION_BELL_ROLES).
  const decisionBell = decisionSeat(req);
  let backlog = 0;
  const byModule: Record<
    string,
    { module: string; total: number; unread: number; action: number; actionAll: number }
  > = {};
  let unread = 0;
  let action = 0;
  let actionAll = 0;
  // Resolved once, before the split: the bell AND the rail's per-department
  // numbers must come from the same set of decisions that still stand.
  const openDecisions = decisionBell ? await openForSeat(req, rows as any[]) : new Set<string>();
  for (const row of rows as any[]) {
    const moduleName = row.module || classifyNotification(row).module;
    const isRead = row.read || (row.readBy || []).includes(me);
    const needsMe = waitsOn(row, myRoles);
    const bucket = (byModule[moduleName] = byModule[moduleName] || {
      module: moduleName,
      total: 0,
      unread: 0,
      action: 0,
      actionAll: 0,
    });
    bucket.total += 1;
    if (!isRead) {
      // A decision seat's number is resolved from the records below, not counted
      // row by row — so the news rule only ever feeds a news bell.
      if (!decisionBell && countsForBell(row, myRoles)) unread += 1;
      backlog += 1;
    }
    // A DEPARTMENT'S BADGE MEANS WORK, NOT NEWS. It used to count every unread
    // row the scope returned, so a desk wore a dot for another department's
    // request and Tracking carried 1,980 "unread" checkpoints. A rail number
    // is now the queue that waits on this seat: the row names one of my roles
    // in actionRoles. Informational rows still reach the bell and the centre,
    // they just no longer dress a department up as busy.
    if (needsMe && !isRead) {
      bucket.unread += 1;
      bucket.action += 1;
      bucket.actionAll += 1;
      action += 1;
    }
    // The queue itself, not only the part of it still unread.
    if (needsMe) actionAll += 1;
  }
  // The oversight lane's badge counts DECISIONS THAT STILL STAND (see
  // openDecisionIds), and so do the department numbers beside it (owner word,
  // 24 Nov 2026: "the notification should be on actions the TM needs to carry
  // out — for example Engineering has three requests that need approval").
  // Counting unread ROWS put 9+ on Engineering for the one request still
  // waiting, and badged departments whose work is not his at all.
  if (decisionBell) {
    for (const bucket of Object.values(byModule)) {
      bucket.unread = 0;
      bucket.action = 0;
      bucket.actionAll = 0;
    }
    unread = 0;
    action = 0;
    actionAll = 0;
    for (const row of rows as any[]) {
      if (!openDecisions.has(row.id)) continue;
      const name = row.module || classifyNotification(row).module;
      const bucket = (byModule[name] = byModule[name] || {
        module: name,
        total: 0,
        unread: 0,
        action: 0,
        actionAll: 0,
      });
      bucket.unread += 1;
      bucket.action += 1;
      bucket.actionAll += 1;
      unread += 1;
      action += 1;
      actionAll += 1;
    }
  }
  res.json({
    total: rows.length,
    unread,
    backlog,
    bellWindowDays: BELL_WINDOW_DAYS,
    // 'decisions' tells the bell it is showing a queue, not a news ticker.
    bellMode: decisionBell ? 'decisions' : 'news',
    action,
    actionAll,
    modules: Object.values(byModule).sort((a, b) => b.unread - a.unread || a.module.localeCompare(b.module)),
  });
});

app.get('/api/notifications/unread', authenticate, async (req: any, res) => {
  // Same rule as the summary: news or a waiting decision — not the whole
  // history of the desk. `backlog` carries the raw number for anyone who wants
  // to see how much older, information-only material is sitting there.
  const myRoles = seatedRoles(req);
  const decisionBell = decisionSeat(req);
  const rows = await prisma.notification.findMany({
    where: {
      // A DECISION SEAT'S BELL IS ITS QUEUE, READ OR NOT (owner report, 25 Nov
      // 2026). The rail's number comes from open decisions regardless of the
      // read flag — reading an alert does not do the work — while this route
      // used to add `read: false`, so the rail could say 5 beside a bell of 0.
      // Both sides now answer the same question: which decisions still stand.
      ...(decisionBell ? {} : { read: false, NOT: { readBy: { has: String(req.user?.id || '') } } }),
      AND: [await notificationScope(req), notDismissed(req)],
    },
    select: { id: true, createdAt: true, actionRoles: true, eventKey: true, refId: true, refLabel: true },
  });
  const count = decisionBell
    ? (await openForSeat(req, rows)).size
    : rows.filter((row: any) => countsForBell(row, myRoles)).length;
  res.json({ count, backlog: rows.length, bellMode: decisionBell ? 'decisions' : 'news' });
});

// ---- LUBRICANT: inventory, restock and disbursal --------------------------
// The Lubricant department is the single source of truth for what is in the
// tank. Fleet Operations only ever enters a QUANTITY; every naira figure here is
// computed from the Transport Manager's price per litre (FuelPrice above), so a
// dispatcher can never type a cost and a price change re-prices nothing that has
// already been dispensed.
const LUBRICANT_TYPES = ['Diesel', 'Gas'];
const LUBRICANT_WRITE_ROLES = [
  'Lubricant', 'Lubricant Manager', 'Lubricant Operations', 'Inventory',
  'Fuel Manager', 'Fleet Operations', 'Transport Manager', 'Platform Admin',
];
/**
 * WHO MAY SEE OR SET THE TANK'S MONEY (18 Nov 2026).
 *
 * The diesel WAC made the tank carry a price of its own. That price belongs to
 * the Transport Manager — the seat that sets the standing rate and the only one
 * allowed to override it at the pump. Showing the price box on the restock modal
 * to that seat alone was PRESENTATION: a Lubricant or Fleet Operations session
 * could still POST `unitCost` and move the blend, and the overview handed every
 * role the blend and the tank's valuation. The rule is enforced here, once, for
 * the write and the read — the same way the rest of the module treats a cost.
 */
const FUEL_COST_ROLES = ['Transport Manager', 'Platform Admin'];
const userSeesFuelCost = (req: any): boolean =>
  heldRoles(req).some((r) => FUEL_COST_ROLES.includes(r));

/** GAS-##### / DSL-##### reference shown on the restock row. */
/**
 * PO-00012 — the one number the buying desk, the board, the printer and the
 * receipt share.
 *
 * It used to be `PO-` + Date.now().toString(36) — two POs raised in the same
 * millisecond wore the same number, and the string said nothing about where the
 * buy sat in the book. Allocation is sequential and skips anything already on
 * the board.
 */
async function nextPurchaseOrderNo(): Promise<string> {
  const rows = await prisma.procurementRequest.findMany({
    where: { linkedId: { startsWith: 'PO-' } },
    select: { linkedId: true },
  });
  let highest = 0;
  for (const row of rows) {
    const m = /^PO-(\d+)$/.exec(String(row.linkedId || ''));
    if (m) highest = Math.max(highest, Number(m[1]));
  }
  let next = highest + 1;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = 'PO-' + String(next).padStart(5, '0');
    if ((await prisma.procurementRequest.count({ where: { linkedId: candidate } })) === 0) return candidate;
    next += 1;
  }
  throw new Error('Could not allocate a PO number');
}

function lubricantRef(fuelType: string, seq: number) {
  return (fuelType === 'Diesel' ? 'DSL-' : 'GAS-') + String(seq).padStart(5, '0');
}

/** The tank row for a fuel type, created on first read so a fresh install has one. */
async function ensureLubricantStock(fuelType: string) {
  return prisma.lubricantStock.upsert({
    where: { fuelType },
    update: {},
    create: lubricantTankSeed(fuelType),
  });
}

/**
 * A POUR'S OWN TIMESTAMP, BOUNDED (18 Nov 2026).
 *
 * Both pump doors take `dispensedAt` from a phone that may have been offline for
 * hours, and both must apply one rule: a stamp more than 30 days old or more
 * than 5 minutes ahead is a clock fault, not a memory, and the pour is priced
 * now instead. Written once because two copies drift.
 */
const POUR_BACK_MS = 30 * 86_400_000;
const POUR_AHEAD_MS = 5 * 60_000;
function pouredAtStamp(raw: unknown, now: Date): Date {
  const sent = raw ? new Date(String(raw)) : null;
  if (!sent || !Number.isFinite(sent.getTime())) return now;
  if (sent.getTime() > now.getTime() + POUR_AHEAD_MS) return now;
  if (sent.getTime() < now.getTime() - POUR_BACK_MS) return now;
  return sent;
}

/** The tank row a fresh install starts with: empty, at the floor's minimum. */
const lubricantTankSeed = (fuelType: string) => ({
  fuelType,
  quantity: 0,
  minLevel: fuelType === 'Diesel' ? 2000 : 100,
});

/** What the tank's one inbound rule needs to know. */
type FuelInbound = {
  fuelType: string;
  quantity: number;
  unitCost: number | null;
  loggedBy: string;
  reference?: string | null;
};

/**
 * ONE INBOUND RULE FOR EVERY DOOR INTO THE TANK (18 Nov 2026).
 *
 * Litres reach the diesel tank two ways — the lubricant desk logs a delivery,
 * and the Transport Manager's own restock order is received by procurement —
 * and for a while only the first one moved the blend. The second added stock at
 * the price the PO agreed and left `wac` exactly where it was, so the tank held
 * litres the pump did not know the price of and every pour after it was charged
 * a blend that had stopped being the tank's.
 *
 * Both doors land here now: the volume-weighted average, the state it found
 * (volume and blend before, purchase price, blend after) on the restock row,
 * and the tank's own `wac` moved in the same transaction as its quantity.
 */
async function applyFuelInbound(tx: any, input: FuelInbound) {
  // ONE DELIVERY AT A TIME (18 Nov 2026): the lubricant desk and the procurement
  // receipt now both land litres, and a read-then-write without the row lock let
  // two deliveries arriving together blend from the same "before" and lose one.
  await tx.$queryRaw`SELECT "id" FROM "LubricantStock" WHERE "fuelType" = ${input.fuelType} FOR UPDATE`;
  const current: any = await tx.lubricantStock.upsert({
    where: { fuelType: input.fuelType },
    update: {},
    create: lubricantTankSeed(input.fuelType),
  });
  const beforeQty = Number(current.quantity ?? 0);
  const beforeWac = Number(current.wac ?? 0);
  const afterQty = beforeQty + input.quantity;
  // A TANK HAS A PHYSICAL SIZE (18 Nov 2026). 33,000 litres cannot go into
  // 31,784: the difference ends up on the ground at ₦1,750 a litre. Capacity 0
  // means "not set", so no delivery is refused by a number nobody entered.
  const capacity = Number(current.capacity ?? 0) || 0;
  if (capacity > 0 && afterQty > capacity) {
    throw new Error(
      'FUEL_CAPACITY: the ' + input.fuelType + ' tank holds ' + capacity.toLocaleString() +
      ' — ' + beforeQty.toLocaleString() + ' in it plus ' + input.quantity.toLocaleString() +
      ' would overflow by ' + (afterQty - capacity).toLocaleString() + '.',
    );
  }
  const newWac =
    input.unitCost && input.unitCost > 0 && afterQty > 0
      ? roundMoney((beforeQty * beforeWac + input.quantity * input.unitCost) / afterQty)
      : beforeWac;
  const count = await tx.lubricantRestock.count();
  const row = await tx.lubricantRestock.create({
    data: {
      reference: input.reference || lubricantRef(input.fuelType, count + 1),
      fuelType: input.fuelType,
      quantity: input.quantity,
      loggedBy: input.loggedBy,
      unitCost: input.unitCost && input.unitCost > 0 ? input.unitCost : null,
      previousQuantity: beforeQty,
      previousWac: beforeWac,
      newWac,
    },
  });
  /*
   * THE OWNER'S DIESEL RULE, IN ONE LINE (20 Nov 2026):
   *
   *   10,000 L left at ₦1,700 + 30,000 L bought at ₦1,800
   *     = (₦17,000,000 + ₦54,000,000) / 40,000 L = ₦1,775 per litre
   *
   * That blend — never the newest delivery's price — is what every pour after
   * it is charged, on direct and indirect cost alike. The delivery is recorded
   * in the price-change history because it moves that number.
   */
  if (Number(input.unitCost ?? 0) > 0) {
    await recordFuelPriceChange(tx, {
      fuelType: input.fuelType,
      pricePerLitre: newWac,
      previousPrice: beforeWac,
      changedBy: input.loggedBy,
      source: 'delivery',
      reference: row.reference,
    });
  }
  const stock = await tx.lubricantStock.update({
    where: { fuelType: input.fuelType },
    data: {
      quantity: afterQty,
      wac: newWac,
      // Provenance: a blend computed from at least one real priced delivery is
      // no longer the estimate the backfill seeded.
      ...(Number(input.unitCost ?? 0) > 0 ? { wacSource: 'delivery' } : {}),
    },
  });
  return { row, stock, previousWac: beforeWac, newWac };
}

/**
 * THE BLEND MOVING IS A FLEET-WIDE PRICE CHANGE (18 Nov 2026).
 *
 * A tanker at a much higher price re-prices every pour that follows it, quietly,
 * in a number nobody watches daily. The delivery that did it says so the day it
 * happens — with the volume, the purchase price and the blend before/after, so
 * the Transport Manager can decide whether the standing rate still makes sense.
 */
const BLEND_ALERT_PCT = 5;
async function fuelInbound(input: FuelInbound) {
  const result = await prisma.$transaction((tx) => applyFuelInbound(tx, input));
  // Unpriced litres move the volume but never the blend, and a tank with no
  // blend yet has no "before" to compare with: neither is news.
  // THE STANDING PRICE IS WHAT THE DESK QUOTES (18 Nov 2026). The blend is a
  // cost; the Transport Manager's price list is what a release estimate, a
  // partner slip and a walk-in bill read out. When a delivery walks the cost
  // away from it, every one of those documents is wrong until the price is set.
  try {
    const standing = Number((await lubricantPrices())[input.fuelType] ?? 0) || 0;
    if (standing > 0 && result.newWac > 0) {
      const gap = ((result.newWac - standing) / standing) * 100;
      if (Math.abs(gap) >= BLEND_ALERT_PCT) {
        await notify(
          'Lubricant',
          input.fuelType + ' price list is ' + Math.abs(Math.round(gap)) + '% off the blend',
          'The tank now blends at ₦' + Math.round(result.newWac).toLocaleString() + '/' +
            lubricantUnit(input.fuelType) + ' while the standing price is ₦' +
            Math.round(standing).toLocaleString() + ' — every quote, release estimate and ' +
            'partner bill still uses the standing price.',
          'warning',
          'Transport Manager,Platform Admin',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.price_gap' },
        );
      }
    }
  } catch (_) { /* a notification must never fail the delivery */ }
  if (!input.unitCost || result.previousWac <= 0) return result;
  const pct = ((result.newWac - result.previousWac) / result.previousWac) * 100;
  if (Math.abs(pct) < BLEND_ALERT_PCT) return result;
  const unit = lubricantUnit(input.fuelType);
  try {
    await notify(
      'Lubricant',
      input.fuelType + ' blend moved ' + (pct > 0 ? '+' : '') + pct.toFixed(1) + '%',
      input.quantity.toLocaleString() + ' ' + unit + ' at ₦' + Math.round(input.unitCost).toLocaleString() +
        '/' + unit + ' moved the blended cost from ₦' + Math.round(result.previousWac).toLocaleString() +
        ' to ₦' + Math.round(result.newWac).toLocaleString() +
        ' — every pour from now is charged the new blend.',
      'warning',
      'Transport Manager,Platform Admin',
      { module: 'Fuel & Lubricant', eventKey: 'fuel.blend_moved' },
    );
  } catch (_) { /* a notification must never fail the delivery */ }
  return result;
}

/** Unit caption the department reads: litres for diesel, KG for gas. */
function lubricantUnit(fuelType: string) {
  return fuelType === 'Gas' ? 'KG' : 'LITRES';
}

/** The Transport Manager's price per litre, per fuel type. */
async function lubricantPrices() {
  const rows = await prisma.fuelPrice.findMany();
  const out: Record<string, number> = { Diesel: 0, Gas: 0 };
  for (const r of rows) if (LUBRICANT_TYPES.includes(r.fuelType)) out[r.fuelType] = r.pricePerLitre;
  return out;
}

/** Money to two decimals — a blend is an average, not a floating-point spill. */
const roundMoney = (n: number) => Math.round(n * 100) / 100;

/**
 * THE TANK'S BLENDED PRICE PER LITRE (Weighted Average Cost, 18 Nov 2026).
 *
 * Diesel is bought in tankers at whatever the day costs and poured into a tank
 * that still holds the last delivery, so there is no single "the price" — the
 * litre that leaves the pump is a mixture. `LubricantStock.wac` holds the
 * volume-weighted average of everything that went in:
 *
 *   new_wac = (volume × wac + added × price) / (volume + added)
 *
 * The FuelPrice row stays the Transport Manager's STANDING rate and is only the
 * fallback for a tank that has never carried a priced delivery.
 */
async function wacAt(fuelType: string, when: Date): Promise<number> {
  // The blend in force at a moment is the one the last delivery before it left
  // behind — this is what prices an offline pour at the rate that was live when
  // the attendant actually fuelled the truck.
  const row: any = await prisma.lubricantRestock.findFirst({
    where: { fuelType, createdAt: { lte: when } },
    orderBy: { createdAt: 'desc' },
  });
  const stamped = Number(row?.newWac ?? 0);
  if (stamped > 0) return stamped;
  const stock: any = await prisma.lubricantStock.findUnique({ where: { fuelType } });
  const live = Number(stock?.wac ?? 0);
  if (live > 0) return live;
  const prices = await lubricantPrices();
  return Number(prices[fuelType] ?? 0);
}

/**
 * EVERY PRICE THE TANK HAS WORN (20 Nov 2026).
 *
 * The price list only ever held the CURRENT number, so "what was diesel on the
 * 3rd, and who moved it?" had no answer anywhere in the system. Each change is
 * now its own row: the price-list edit the Transport Manager makes, and the
 * blend a delivery moves when it lands. The Fuel Pricing screen reads this as
 * its price-change history, and nothing rewrites it afterwards.
 */
async function recordFuelPriceChange(
  db: any,
  input: {
    fuelType: string;
    pricePerLitre: number;
    previousPrice: number;
    changedBy: string;
    source: 'price-list' | 'delivery';
    reference?: string | null;
    at?: Date;
  },
) {
  const next = roundMoney(Number(input.pricePerLitre) || 0);
  const before = roundMoney(Number(input.previousPrice) || 0);
  // A price that did not move is not a change; a price of zero is not a price.
  if (!(next > 0)) return null;
  if (Math.abs(next - before) < 0.005) return null;
  return db.fuelPriceHistory.create({
    data: {
      fuelType: input.fuelType,
      pricePerLitre: next,
      previousPrice: before,
      changedBy: input.changedBy || 'System',
      source: input.source,
      reference: input.reference ?? null,
      ...(input.at ? { createdAt: input.at } : {}),
    },
  });
}

// The lifecycle gate every lubricant screen and route now shares with the
// UI: the Transport Manager's final approval IS the release, so 'released'
// is a status, not a litres figure somebody recorded beside the trip.
const LUBRICANT_RELEASED_STATUSES = ['Scheduled', 'Loaded', 'En Route', 'Offloading', 'Returning', 'Delayed', 'Completed', 'Returned to Customer', 'Returned to Fleet Ops'];
function lubricantGate(status: unknown) {
  return LUBRICANT_RELEASED_STATUSES.includes(String(status ?? '').trim()) ? 'released' : 'waiting';
}

function tripLubricantRequest(directCosts: any) {
  const dc = directCosts && typeof directCosts === 'object' ? directCosts : {};
  const type = LUBRICANT_TYPES.includes(dc.lubricantType) ? dc.lubricantType : null;
  const qty = Number(dc.lubricantQuantity);
  if (!type || !Number.isFinite(qty) || qty <= 0) return null;
  return { fuelType: type as string, quantity: qty };
}

/**
 * Dispatches waiting for lubricant: the load has a diesel/gas request and the
 * department has not dispensed for it yet. Newest first, so the newest truck in
 * the yard is the top row.
 */
/**
 * What the Transport Manager authorized for this dispatch, if anything.
 *
 * Stored on the trip's own directCosts JSON beside the request it answers,
 * so an authorization can never drift from the litre figure it is capping.
 */
function tripLubricantApproval(directCosts: any) {
  const dc = directCosts && typeof directCosts === 'object' ? directCosts : {};
  const litres = Number(dc.lubricantApprovedLitres);
  if (!Number.isFinite(litres) || litres <= 0) return null;
  return {
    litres,
    by: String(dc.lubricantApprovedBy || ''),
    at: String(dc.lubricantApprovedAt || ''),
  };
}

async function lubricantPending(limit = 200) {
  const trips = await prisma.trip.findMany({ orderBy: { createdAt: 'desc' }, take: 500 });
  const disbursed = await prisma.lubricantDisbursal.findMany({ select: { tripId: true } });
  const done = new Set(disbursed.map((d) => d.tripId));
  const pending = [];
  for (const t of trips) {
    if (done.has(t.id)) continue;
    // A truck on its way home is not waiting for diesel — only the outbound leg is.
    if (['Stopped', 'Declined', 'Completed', 'Returning', 'Returned'].includes(String(t.status))) continue;
    const req = tripLubricantRequest(t.directCosts);
    if (!req) continue;
    // THE DESK SEES ONLY WHAT THE TM HAS RELEASED (Fortune, 29 Oct 2026): his
    // final approval is the release — Scheduled or already moving. A dispatch
    // still Awaiting Approval or sitting Approved-but-unscheduled used to ride
    // this list with a gate: 'waiting' tag, and the desk read a card with a
    // Disburse button on work the TM had not cleared ("TM has not approved
    // fleet dispatch so why is it showing in diesel here"). The pour endpoint
    // already refuses an un-released trip; the board now agrees with it — no
    // card, no invitation.
    if (lubricantGate(t.status) !== 'released') continue;
    pending.push({ trip: t, request: req, gate: 'released' });
    if (pending.length >= limit) break;
  }
  return pending;
}

/** Driver / truck head / tail rows for a set of trips, keyed by trip id. */
/** Normalised key for matching a plate / tail number / name typed on a trip. */
function lubricantKey(value: any) {
  return String(value || '').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
}

/**
 * Driver / truck head / tail rows for a set of trips, keyed by trip id.
 *
 * Trips carry the ids rarely (none of the live ones did) — the dispatch board
 * stores the plate, the tail number and the driver's name — so every lookup
 * falls back to matching those strings. Without the fallback the detail modal's
 * "Vehicle & Operator Details" block came out empty.
 */
async function lubricantTripVehicles(trips: any[]) {
  const [drivers, heads, tails] = await Promise.all([
    prisma.driver.findMany(),
    prisma.truck.findMany(),
    prisma.tail.findMany(),
  ]);
  const driverById = new Map(drivers.map((d: any) => [d.id, d]));
  const headById = new Map(heads.map((h: any) => [h.id, h]));
  const tailById = new Map(tails.map((t: any) => [t.id, t]));

  const headByKey = new Map<string, any>();
  for (const h of heads) {
    for (const key of [lubricantKey(h.registration), lubricantKey((h as any).cabId)]) {
      if (key && !headByKey.has(key)) headByKey.set(key, h);
    }
  }
  const tailByKey = new Map<string, any>();
  for (const t of tails) {
    const key = lubricantKey(t.number);
    if (key && !tailByKey.has(key)) tailByKey.set(key, t);
  }
  const driverByName = new Map<string, any>();
  const driverByPhone = new Map<string, any>();
  for (const d of drivers) {
    const name = String(d.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (name && !driverByName.has(name)) driverByName.set(name, d);
    const phone = String(d.phone || '').replace(/\D/g, '').slice(-10);
    if (phone && !driverByPhone.has(phone)) driverByPhone.set(phone, d);
  }

  const out: Record<string, any> = {};
  for (const t of trips) {
    // "HEADPLATE / TAILNUMBER" is how the board stores the assigned vehicle.
    const parts = String(t.truckReg || '').split('/').map((p: string) => p.trim()).filter(Boolean);
    const headKey = parts.length > 1 ? parts[0] : undefined;
    const tailKey = lubricantKey(t.tailNumber) || lubricantKey(parts.length > 1 ? parts[1] : parts[0]);

    const head = (t.headId && headById.get(t.headId)) || (headKey ? headByKey.get(lubricantKey(headKey)) : undefined) || null;
    const tail = (t.tailId && tailById.get(t.tailId)) || (tailKey ? tailByKey.get(tailKey) : undefined) || null;
    const driver =
      (t.driverId && driverById.get(t.driverId)) ||
      driverByName.get(String(t.driverName || '').trim().toLowerCase().replace(/\s+/g, ' ')) ||
      null;
    out[t.id] = { driver: driver || null, head: head || null, tail: tail || null };
  }
  return out;
}

/** Inventory + money at a glance: the tank cards and the department's counters. */

// lubricant-approvals-endpoint-removed: the release is the Transport Manager's
// final approval in the request lifecycle; the legacy litres endpoint had no
// callers and was removed (scripts/server-patch-remove-lubricant-approvals.cjs).
app.get('/api/lubricant/overview', authenticate, async (_req: any, res) => {
  try {
    const stocks = await Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock));
    const [prices, restockCount, disbursals, pending, draws] = await Promise.all([
      lubricantPrices(),
      prisma.lubricantRestock.count(),
      prisma.lubricantDisbursal.findMany({ orderBy: { createdAt: 'desc' } }),
      lubricantPending(),
      // THE DESK'S OWN POURS (owner word, 17 Nov 2026). The tank is drawn from
      // two doors: the department logging a pour against a dispatch, and the
      // fuel desk dispensing a raised draw. This screen counted only the first,
      // so its "today" sat lower than the dashboard's for the same diesel. Both
      // doors are counted here now, which is what the dashboard already does.
      prisma.fuelRequest.findMany({
        where: { status: 'Dispensed' },
        select: { fuelType: true, quantity: true, amount: true, dispensedAt: true },
      }),
    ]);
    const now = new Date();
    const today = disbursals.filter((d) => isLagosToday(d.createdAt, now));
    const drawsToday = draws.filter((d) => isLagosToday(d.dispensedAt, now));
    const dayLitres: Record<string, number> = { Diesel: 0, Gas: 0 };
    let dayAmount = 0;
    // Only the two fuels the tanks hold: a stray type must not mint a third key
    // the client does not know how to render.
    const addPour = (fuelType: string, quantity: number, amount: number) => {
      if (!LUBRICANT_TYPES.includes(fuelType)) return;
      dayLitres[fuelType] += quantity;
      dayAmount += amount;
    };
    for (const d of today) addPour(d.fuelType, d.quantity, d.amount);
    for (const d of drawsToday) addPour(d.fuelType, Number(d.quantity ?? 0), Number(d.amount ?? 0));
    res.json({
      // A tank carries its own blended price now, and what is IN it is worth
      // volume × that price — the figure the Transport Manager reads as the
      // value of the stock he is holding (18 Nov 2026).
      stocks: stocks.map((s: any) => {
        const wac = Number(s.wac ?? prices[s.fuelType] ?? 0);
        const tank: any = {
          ...s,
          unit: lubricantUnit(s.fuelType),
          low: s.quantity < s.minLevel,
        };
        // The blend and what the tank is worth stay with the seat that owns the
        // money. `prices` still travels: it is the standing rate the dispatch
        // screen gates a pour on, not the tank's cost. Note the spread above
        // carries the row's own `wac`, so it has to be removed explicitly.
        if (userSeesFuelCost(_req)) {
          tank.wac = wac;
          tank.valuation = roundMoney(Number(s.quantity ?? 0) * wac);
        } else {
          delete tank.wac;
        }
        return tank;
      }),
      prices,
      counts: { restock: restockCount, disbursal: disbursals.length, requests: pending.length },
      daily: {
        litres: dayLitres,
        amount: dayAmount,
        trucks: new Set(today.map((d) => d.tripId)).size,
        draws: drawsToday.length,
      },
      totals: {
        litres: LUBRICANT_TYPES.reduce((acc, t) => {
          acc[t] =
            disbursals.filter((d) => d.fuelType === t).reduce((s, d) => s + d.quantity, 0) +
            draws.filter((d) => d.fuelType === t).reduce((s, d) => s + Number(d.quantity ?? 0), 0);
          return acc;
        }, {} as Record<string, number>),
        amount:
          disbursals.reduce((s, d) => s + d.amount, 0) +
          draws.reduce((s, d) => s + Number(d.amount ?? 0), 0),
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Restock records: buying diesel / gas back into the tank ----------------
app.get('/api/lubricant/restocks', authenticate, async (_req: any, res) => {
  try {
    const rows = await prisma.lubricantRestock.findMany({ orderBy: { createdAt: 'desc' } });
    // A restock row carries the purchase price and both sides of the blend. A
    // cost-blind seat reads the delivery; the money columns stay behind.
    if (!userSeesFuelCost(_req)) {
      return res.json(rows.map((r: any) => {
        const { unitCost, previousWac, newWac, ...visible } = r;
        return visible;
      }));
    }
    res.json(rows);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/lubricant/restocks', authenticate, authorize(...LUBRICANT_WRITE_ROLES), async (req: any, res) => {
  const fuelType = String(req.body?.fuelType || '').trim();
  const quantity = Number(req.body?.quantity);
  // RESTOCK-ACTOR — the person doing this IS the authenticated account: the
  // restock is stamped with the name on the token, never a name somebody typed
  // into a form (the modal no longer even asks).
  const loggedBy = actingUser(req);
  /*
   * THE PRICE IS THE TRANSPORT MANAGER'S — a rule, not a hidden field.
   *
   * The restock modal only renders the price box for that seat, which stops an
   * honest click and nothing else: any Lubricant, Inventory or Fleet Operations
   * session could POST `unitCost` straight at this route and move the tank's
   * blend. Checked before the litres are validated, so the answer is about the
   * desk and not about the form, and in the same words the pump uses.
   */
  const priceSent =
    req.body?.unitCost !== undefined &&
    req.body?.unitCost !== null &&
    String(req.body.unitCost).trim() !== '';
  if (priceSent && !userSeesFuelCost(req)) {
    return res.status(403).json({
      error: "The price per litre is the Transport Manager's — the desk logs litres, not money.",
    });
  }
  if (!LUBRICANT_TYPES.includes(fuelType)) return res.status(400).json({ error: 'fuelType must be Diesel or Gas' });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'quantity must be a positive number' });
  const unitCost = Number(req.body?.unitCost);
  const restockCost = Number.isFinite(unitCost) && unitCost > 0 ? unitCost : null;
  // FUEL-PRICE-REQUIRED: a delivery without its price would enter the tank at
  // the old blend and the weighted-average cost would never move.
  if (!restockCost) {
    return userSeesFuelCost(req)
      ? res.status(400).json({ error: 'Enter the price per ' + (fuelType === 'Gas' ? 'KG' : 'litre') + ' this delivery was bought at — the tank\'s blended cost depends on it.' })
      : res.status(403).json({ error: 'Deliveries are logged with their price — ask the Transport Manager or Procurement to log this one.' });
  }
  try {
    /*
     * THE BLEND IS RECALCULATED HERE, INSIDE ONE TRANSACTION (18 Nov 2026).
     *
     * The new tanker mixes with what the tank still holds, so the price per
     * litre is the volume-weighted average — never the last delivery's price
     * written over the old one. Every restock also records the state it found
     * (volume and blend before, the purchase price, the blend after), which is
     * the audit trail the Transport Manager reconciles against.
     */
    // The desk's delivery lands through the ONE inbound rule — the same blend,
    // the same audit columns and the same alert the procurement receipt gets.
    const { row, stock } = await fuelInbound({
      fuelType,
      quantity,
      unitCost: restockCost,
      loggedBy,
    });
    try {
      await notify('Lubricant', fuelType + ' Restocked',
        '+' + quantity.toLocaleString() + ' ' + lubricantUnit(fuelType) + ' logged by ' + loggedBy +
        ' — available now ' + stock.quantity.toLocaleString() + ' ' + lubricantUnit(fuelType) +
        (restockCost ? ' at ₦' + Math.round(restockCost).toLocaleString() + '/L — blended tank price now ₦' + Number((stock as any).wac ?? 0).toLocaleString() + '/L.' : '.'),
        'success', 'Lubricant,Lubricant Manager,Fleet Operations,Transport Manager',
        { module: 'Fuel & Lubricant', eventKey: 'fuel.restocked' });
    } catch (_) { /* notification must never fail the restock */ }
    // The blend leaves with the desk's own payload only for the seat that owns
    // the money; everyone else gets the tank's new level, not its price.
    const stockPayload: any = { ...stock, unit: lubricantUnit(fuelType) };
    if (!userSeesFuelCost(req)) delete stockPayload.wac;
    res.status(201).json({ ...row, stock: stockPayload });
  } catch (e: any) {
    // A delivery that would overflow the tank is refused with the number that
    // would have been lost, not a 500.
    if (String(e?.message || '').startsWith('FUEL_CAPACITY:')) {
      return res.status(409).json({ error: String(e.message).replace('FUEL_CAPACITY:', '').trim() });
    }
    res.status(500).json({ error: e.message });
  }
});

// ---- Disbursal requests: dispatches still waiting for lubricant -------------
app.get('/api/lubricant/requests', authenticate, async (_req: any, res) => {
  try {
    const pending = await lubricantPending();
    const vehicles = await lubricantTripVehicles(pending.map((p) => p.trip));
    const prices = await lubricantPrices();
    // What the pour WILL be charged is the tank's blend, not the standing rate
    // (18 Nov 2026) — the estimate beside a release must be the price the pump
    // will actually stamp onto the row.
    const stocks = await Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock));
    const wacOf = (fuelType: string) => {
      const s: any = stocks.find((row: any) => row.fuelType === fuelType);
      const blended = Number(s?.wac ?? 0);
      return blended > 0 ? roundMoney(blended) : prices[fuelType] || 0;
    };
    res.json(pending.map(({ trip, request }) => ({
      ...trip,
      ...vehicles[trip.id],
      request,
      approval: tripLubricantApproval(trip.directCosts),
      approvedByFleetOps: !!(trip.directCosts as any)?.lubricantApprovedLitres,
      unitPrice: wacOf(request.fuelType),
      estimatedAmount: wacOf(request.fuelType) * request.quantity,
    })));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Disbursal history ------------------------------------------------------
app.get('/api/lubricant/disbursals', authenticate, async (_req: any, res) => {
  try {
    const rows = await prisma.lubricantDisbursal.findMany({ orderBy: { createdAt: 'desc' }, take: 1000 });
    const trips = rows.length
      ? await prisma.trip.findMany({ where: { id: { in: Array.from(new Set(rows.map((r) => r.tripId))) } } })
      : [];
    const vehicles = await lubricantTripVehicles(trips);
    const tripById = new Map(trips.map((t) => [t.id, t]));
    res.json(rows.map((r) => {
      const trip = tripById.get(r.tripId);
      return {
        ...r,
        unit: lubricantUnit(r.fuelType),
        reference: dispatchRef(r.tripId),
        ...(vehicles[r.tripId] || { driver: null, head: null, tail: null }),
        approval: tripLubricantApproval(trip ? trip.directCosts : null),
        trip: trip || null,
      };
    }));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Dispense lubricant against a dispatch.
 *
 * The amount is quantity × the Transport Manager's price per litre, read here
 * and SNAPSHOT onto the row — the dispatcher cannot type a cost, and a later
 * price change never rewrites what a delivery already cost.
 */
app.post('/api/lubricant/disbursals', authenticate, authorize(...LUBRICANT_WRITE_ROLES), async (req: any, res) => {
  const tripId = String(req.body?.tripId || '').trim();
  const fuelType = String(req.body?.fuelType || '').trim();
  const quantity = Number(req.body?.quantity);
  const dispensedBy = String(req.body?.dispensedBy || '').trim();
  if (!tripId) return res.status(400).json({ error: 'tripId is required' });
  if (!LUBRICANT_TYPES.includes(fuelType)) return res.status(400).json({ error: 'fuelType must be Diesel or Gas' });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'quantity must be a positive number' });
  if (!dispensedBy) return res.status(400).json({ error: 'dispensedBy is required' });
  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) return res.status(404).json({ error: 'Dispatch not found' });
    const duplicate = await prisma.lubricantDisbursal.findFirst({ where: { tripId } });
    // The gate before the pump: a dispatch the Transport Manager has not
    // cleared (Requested / Approved / Awaiting Approval) cannot be drawn
    // from, and a declined or finished one is not a ticket at all. Stock
    // checks below only matter once the trip itself is allowed to fuel.
    if (['Stopped', 'Declined'].includes(String(trip.status ?? '').trim())) {
      return res.status(409).json({
        error:
          dispatchRef(tripId) +
          ' was ' +
          (String(trip.status).toLowerCase() === 'stopped' ? 'declined' : String(trip.status).toLowerCase()) +
          ' — there is nothing to dispense for.',
      });
    }
    if (lubricantGate(trip.status) !== 'released') {
      return res.status(409).json({
        error:
          'The Transport Manager has not cleared ' + dispatchRef(tripId) +
          ' yet (status: ' + (String(trip.status || 'Requested') || 'Requested') +
          ') — his approval is the release; ask him to approve the dispatch first.',
      });
    }

    if (duplicate) {
      return res.status(409).json({
        error: 'Lubricant was already dispensed for ' + dispatchRef(tripId) + ' (' +
          duplicate.quantity.toLocaleString() + ' ' + lubricantUnit(duplicate.fuelType) +
          ' by ' + duplicate.dispensedBy + '). One disbursal per dispatch.',
      });
    }
    // The authorization is a cap, not a suggestion: an attendant who is about
    // to dispense more than the Transport Manager released is stopped here,
    // with the figure that was released quoted back.
    const authorizedLitres = tripLubricantApproval((trip as any).directCosts);
    if (authorizedLitres && quantity > authorizedLitres.litres) {
      return res.status(409).json({
        error: 'The Transport Manager authorized ' + authorizedLitres.litres.toLocaleString() +
          ' ' + lubricantUnit(fuelType) + ' for ' + dispatchRef(tripId) + ' — ' +
          quantity.toLocaleString() + ' cannot be dispensed. Ask for the extra litres first.',
      });
    }
    const stock = await ensureLubricantStock(fuelType);
    if (quantity > stock.quantity) {
      return res.status(409).json({
        error: 'Only ' + stock.quantity.toLocaleString() + ' ' + lubricantUnit(fuelType) +
          ' of ' + fuelType + ' is in the tank — restock before dispensing ' + quantity.toLocaleString() + '.',
      });
    }
    /*
     * AN OFFLINE POUR IS PRICED AT THE BLEND IT POURED INTO (18 Nov 2026).
     *
     * The app writes the pour on the yard and syncs hours later; by then a
     * tanker may have landed and moved the blend. `dispensedAt` — the moment on
     * the phone — picks the blend the tank carried then, through the same
     * wacAt() the fuel-request door uses. Without it (or with an implausible
     * stamp: more than 30 days back, more than 5 minutes ahead) the pour is
     * priced now, which is what the desk meant by logging it now.
     */
    const nowAt = new Date();
    const pouredAt = pouredAtStamp(req.body?.dispensedAt, nowAt);
    const offNow = nowAt.getTime() - pouredAt.getTime() > 60_000;
    const prices = await lubricantPrices();
    // A DISPATCH POUR IS PRICED FROM THE TANK, not from the standing rate
    // (18 Nov 2026): the fuel in the tank is a blend of deliveries bought at
    // different prices, so what leaves it costs the blend. Snapshotted onto the
    // row below — a later delivery never re-prices this pour.
    // THE BLEND, NOT THE LAST DELIVERY (owner's diesel rule, 20 Nov 2026): a
    // litre leaving the tank costs the weighted average of everything in it.
    const tankWac = offNow ? await wacAt(fuelType, pouredAt) : Number((stock as any).wac ?? 0);
    const unitPrice = tankWac > 0 ? roundMoney(tankWac) : prices[fuelType] || 0;
    if (unitPrice <= 0) {
      return res.status(409).json({ error: 'The Transport Manager has not set the ' + fuelType + ' price per litre yet — the cost cannot be computed.' });
    }
    /*
     * THE LEDGER ROW IS APPROVED WHEN IT IS WRITTEN (17 Nov 2026).
     *
     * Disbursals used to land as `Pending` and wait for the Transport Manager's
     * endorsement screen. That screen is gone, so every fresh pour sat Pending
     * for ever — a queue nothing could clear, and a ledger that read "not yet
     * approved" about litres already in a tank. The pour is the record: the
     * desk has dispensed, priced from the TM's own price and capped by his
     * release, so the row is created Approved with no reviewer stamp (no
     * separate endorsement happened). A mistake is still flaggable afterwards
     * through PATCH /api/lubricant/disbursals/:id.
     */
    const row = await prisma.lubricantDisbursal.create({
      data: {
        tripId, fuelType, quantity, dispensedBy,
        unitPrice,
        // DISBURSAL-NO-UNITCOST: no such column — the price is unitPrice.
        amount: Math.round(quantity * unitPrice * 100) / 100,
        destination: trip.dropoff || null,
        status: 'Approved',
        reviewedBy: null,
        reviewedAt: null,
        // The pour sits in the ledger at the hour it happened, not the hour the
        // phone found signal — the wall's day and month depend on it.
        createdAt: pouredAt,
      } as any,
    });
    // ONE POUR AT A TIME (18 Nov 2026): the check above reads the tank, and two
    // attendants — or one phone that came back from the dead with an offline
    // pour — both passed it and both decremented, so the tank went negative with
    // the money already charged to two trucks. The decrement now demands the
    // quantity it is taking, and the record is withdrawn if it lost the race.
    const taken = await prisma.lubricantStock.updateMany({
      where: { fuelType, quantity: { gte: quantity } },
      data: { quantity: { decrement: quantity } },
    });
    if (taken.count === 0) {
      await prisma.lubricantDisbursal.delete({ where: { id: row.id } }).catch(() => {});
      const left = await ensureLubricantStock(fuelType);
      return res.status(409).json({
        error:
          'Another draw took the last of the ' + fuelType + ' while this one was being written — ' +
          Math.round(Number(left.quantity ?? 0)).toLocaleString() + ' ' + lubricantUnit(fuelType) +
          ' left in the tank, ' + quantity.toLocaleString() + ' asked for.',
      });
    }
    const after = await ensureLubricantStock(fuelType);
    try {
      await notify('Lubricant', 'Successful ' + fuelType.toLowerCase() + ' disbursal',
        quantity.toLocaleString() + ' ' + lubricantUnit(fuelType) + ' • ' + dispatchRef(tripId) +
        ' • ₦' + (row.amount).toLocaleString() + ' • dispensed by ' + dispensedBy,
        'success', 'Lubricant,Lubricant Manager,Fleet Operations,Transport Manager',
        { module: 'Fuel & Lubricant', eventKey: 'fuel.dispensed', refId: tripId, refLabel: dispatchRef(tripId) });
      if (after.quantity < after.minLevel) {
        await notify('Lubricant', fuelType + ' Inventory is running low',
          'Current Stock: ' + after.quantity.toLocaleString() + ' ' + lubricantUnit(fuelType) +
          ' (minimum ' + after.minLevel.toLocaleString() + ')',
          'warning', 'Lubricant,Lubricant Manager,Fleet Operations,Transport Manager',
          {
            module: 'Fuel & Lubricant',
            eventKey: 'fuel.low_stock',
            // The tank itself, so the alert is resolved against the record
            // rather than counted as a queue (owner report, 25 Nov 2026).
            refId: String(after.id),
            refLabel: fuelType,
            // Buying more is the Transport Manager's decision.
            actionRoles: ['Transport Manager'],
          });
      }
    } catch (_) { /* the disbursal stands even if the alert fails */ }
    res.status(201).json({ ...row, unit: lubricantUnit(fuelType), reference: dispatchRef(tripId), stock: after });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * The department's notification feed.
 *
 * Built from what actually happened (tanks low, trucks waiting, what was
 * dispensed and restocked) rather than only from pushed rows, so the page is
 * true the moment it opens — including for the alerts the department never
 * received because nobody had wired them.
 */
// ---- Lubricant review: flagging a pour that is wrong --------------------
app.patch('/api/lubricant/disbursals/:id', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  const status = String(req.body?.status || '').trim();
  const note = String(req.body?.note || '').trim();
  // Approved when written (see the POST above), so there is no Pending state to
  // move to any more: this is the error path only — flag a pour, unflag it.
  if (!['Approved', 'Declined'].includes(status)) {
    return res.status(400).json({ error: 'status must be Approved or Declined' });
  }
  try {
    const row = await prisma.lubricantDisbursal.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Disbursal record not found' });
    const reviewedBy = req.user.name || req.user.email || 'Transport Manager';
    const updated = await prisma.lubricantDisbursal.update({
      where: { id: row.id },
      data: { status, reviewedBy, reviewedAt: new Date(), reviewNote: note || null },
    });
    try {
      const unit = lubricantUnit(row.fuelType);
      const what = row.quantity.toLocaleString() + ' ' + unit + ' for ' + dispatchRef(row.tripId);
      await notify('Lubricant',
        status === 'Declined' ? 'Disbursal flagged' : 'Disbursal flag lifted',
        what + (status === 'Declined'
          ? ' was flagged by ' + reviewedBy + (note ? ' — ' + note : '') + '.'
          : ' stands — the flag was lifted by ' + reviewedBy + '.'),
        status === 'Declined' ? 'warning' : 'success',
        'Lubricant,Lubricant Manager,Fleet Operations,Transport Manager',
        {
          module: 'Fuel & Lubricant',
          eventKey: status === 'Declined' ? 'fuel.disbursal_flagged' : 'fuel.disbursal_cleared',
          refId: row.id,
          refLabel: dispatchRef(row.tripId),
        });
    } catch (_) { /* the review stands even if the alert fails */ }
    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Direct cost voucher: the TM endorses the cost sheet ---------------
app.post('/api/trips/:id/voucher', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  const status = String(req.body?.status || '').trim();
  const note = String(req.body?.note || '').trim();
  if (!['Pending', 'Approved', 'Declined'].includes(status)) {
    return res.status(400).json({ error: 'status must be Pending, Approved or Declined' });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!trip) return res.status(404).json({ error: 'Dispatch not found' });
    const dc = trip.directCosts && typeof trip.directCosts === 'object' ? { ...(trip.directCosts as any) } : {};
    const by = req.user.name || req.user.email || 'Transport Manager';
    dc.voucher = { status, by, at: new Date().toISOString(), note: note || null };
    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { directCosts: dc } });
    try {
      const what = dispatchRef(trip.id);
      await notify('Accounts', 'Voucher ' + (status === 'Approved' ? 'approved' : status === 'Declined' ? 'declined' : 'reopened'),
        what + "'s direct-cost voucher was " + (status === 'Approved' ? 'approved' : status === 'Declined' ? 'declined' : 'reopened') +
          ' by ' + by + (note ? ' — ' + note : '') + '.',
        status === 'Declined' ? 'warning' : 'success',
        'Accounts,Transport Manager,Fleet Operations',
        { module: 'Accounts', eventKey: 'accounts.voucher_' + status.toLowerCase(), refId: trip.id, refLabel: what });
    } catch (_) { /* the decision stands even if the alert fails */ }
    res.json({ ok: true, tripId: trip.id, voucher: (updated.directCosts as any)?.voucher ?? null });
  } catch (e: any) {
    console.error('POST /api/trips/:id/voucher failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not record the voucher decision.' });
  }
});

// ---- Accounts desk: the money actually leaves ------------------------
const DIRECT_COST_KEYS = ['tripAllowance', 'returnWaybill', 'motorBoy', 'ticket', 'extraAllowance', 'bonus'];
const DISBURSEMENT_STATUSES = ['Disbursed (Funds Released to Driver)', 'Reconciled (Journey Concluded)'];
const PENDING_DISBURSAL = 'Pending Disbursal';

function costSheet(trip: any) {
  return trip && trip.directCosts && typeof trip.directCosts === 'object' ? { ...(trip.directCosts as any) } : {};
}

// The Accounts desk records that the money left, and how.
app.post('/api/trips/:id/disbursement', authenticate, authorize('Accounts', 'Accountant', 'Platform Admin'), async (req: any, res) => {
  const body = req.body || {};
  const status = String(body.status || '').trim();
  if (status && status !== PENDING_DISBURSAL && !DISBURSEMENT_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Unknown disbursement status: ' + status });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!trip) return res.status(404).json({ error: 'Dispatch not found' });
    const dc = costSheet(trip);
    // The six figures stay the dispatch's own: the desk may correct one it was
    // configured with, but only with a real number.
    const amounts = body.amounts && typeof body.amounts === 'object' ? body.amounts : {};
    let corrected = 0;
    for (const key of DIRECT_COST_KEYS) {
      if (!(key in amounts)) continue;
      const value = Number((amounts as any)[key]);
      if (!Number.isFinite(value) || value < 0) {
        return res.status(400).json({ error: key + ' must be a number of naira or more' });
      }
      if (Number(dc[key] || 0) !== value) corrected += 1;
      dc[key] = value;
    }
    const by = req.user.name || req.user.email || 'Accounts';
    if (status === PENDING_DISBURSAL) {
      // Reopening: a disbursal recorded against the wrong truck has to be
      // withdrawable, or the board keeps a payment that never happened.
      delete dc.disbursement;
    } else {
      dc.disbursement = {
        paymentMethod: String(body.paymentMethod || '').trim(),
        bankRef: String(body.bankRef || '').trim(),
        officer: String(body.officer || '').trim(),
        status,
        at: new Date().toISOString(),
        by,
      };
    }
    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { directCosts: dc } });
    try {
      const what = dispatchRef(trip.id);
      const message = status === PENDING_DISBURSAL
        ? what + ' was reopened by Accounts - the disbursal captured against it was withdrawn.'
        : what + ' was ' + (status === DISBURSEMENT_STATUSES[1] ? 'reconciled' : 'disbursed') +
          ' by ' + by + (dc.disbursement.paymentMethod ? ' via ' + dc.disbursement.paymentMethod : '') +
          (dc.disbursement.bankRef ? ' (ref ' + dc.disbursement.bankRef + ')' : '') +
          (corrected ? ' - ' + corrected + ' cost figure(s) corrected on capture' : '') + '.';
      await notify('Accounts', 'Direct cost ' + (status === PENDING_DISBURSAL ? 'disbursal reopened' : 'disbursed'),
        message, status === PENDING_DISBURSAL ? 'warning' : 'success',
        'Accounts,Transport Manager,Fleet Operations',
        { module: 'Accounts', eventKey: 'accounts.disbursement_' + (status === PENDING_DISBURSAL ? 'reopened' : 'captured'),
          refId: trip.id, refLabel: what });
    } catch (_) { /* the record stands even if the alert fails */ }
    res.json({ ok: true, tripId: trip.id, directCosts: updated.directCosts });
  } catch (e: any) {
    console.error('POST /api/trips/:id/disbursement failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not record the disbursal.' });
  }
});

// A cost the six categories do not cover: a line the desk adds, or a correction
// to a category that was configured with the wrong figure.
app.post('/api/trips/:id/direct-cost', authenticate, authorize('Accounts', 'Accountant', 'Platform Admin'), async (req: any, res) => {
  const body = req.body || {};
  const key = String(body.key || '').trim();
  const label = String(body.label || '').trim();
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount < 0) {
    return res.status(400).json({ error: 'Amount must be a number of naira or more' });
  }
  if (!key && !label) {
    return res.status(400).json({ error: 'Name the cost, or pick the category it belongs to' });
  }
  if (key && !DIRECT_COST_KEYS.includes(key)) {
    return res.status(400).json({ error: 'Unknown direct cost category: ' + key });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!trip) return res.status(404).json({ error: 'Dispatch not found' });
    const dc = costSheet(trip);
    const by = req.user.name || req.user.email || 'Accounts';
    const at = new Date().toISOString();
    if (key) {
      dc[key] = amount;
    } else {
      const extras = Array.isArray(dc.extras) ? dc.extras.slice() : [];
      const existing = extras.findIndex((line: any) => String(line?.label || '').toLowerCase() === label.toLowerCase());
      // The same extra twice is the same cost corrected, not a second charge.
      if (existing >= 0) extras[existing] = { ...extras[existing], amount, at, by };
      else extras.push({ label, amount, at, by });
      dc.extras = extras;
    }
    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { directCosts: dc } });
    try {
      const what = dispatchRef(trip.id);
      await notify('Accounts', 'Direct cost added',
        what + ': ' + (key || label) + ' recorded at ' + 'NGN ' + amount.toLocaleString() + ' by ' + by + '.',
        'info', 'Accounts,Transport Manager,Fleet Operations',
        { module: 'Accounts', eventKey: 'accounts.direct_cost_added', refId: trip.id, refLabel: what });
    } catch (_) { /* the record stands even if the alert fails */ }
    res.json({ ok: true, tripId: trip.id, directCosts: updated.directCosts });
  } catch (e: any) {
    console.error('POST /api/trips/:id/direct-cost failed:', e?.message || e);
    res.status(500).json({ error: e?.message || 'Could not record the cost.' });
  }
});
app.get('/api/lubricant/notifications', authenticate, async (_req: any, res) => {
  try {
    const [stocks, pending, disbursals, restocks, pushed, fuelDesk] = await Promise.all([
      Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock)),
      lubricantPending(20),
      prisma.lubricantDisbursal.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.lubricantRestock.findMany({ orderBy: { createdAt: 'desc' }, take: 10 }),
      // The rows above are built from the events themselves, so OUR OWN persisted
      // Lubricant alerts are skipped here — they are what the bell is for, and the
      // page was otherwise showing every restock and disbursal twice.
      prisma.notification.findMany({ where: { AND: [{ category: { not: 'Lubricant' } }, { audience: { contains: 'Lubricant' } }] }, orderBy: { createdAt: 'desc' }, take: 30 }),
      // The desk's OWN queue: a walk-in buyer with a paper slip, or an internal
      // draw (a mechanic washing an engine). These live in FuelRequest, not on a
      // dispatch, so they are listed here rather than in the trip feed below —
      // this page is where the diesel attendant looks.
      // (Order matters: this must stay LAST, or `pushed` and `fuelDesk` swap and
      // the feed silently shows neither.)
      prisma.fuelRequest.findMany({ where: { status: { in: ['Requested', 'Authorized'] } }, orderBy: { createdAt: 'desc' }, take: 20 }),
    ]);
    const vehicles = await lubricantTripVehicles(pending.map((p) => p.trip));
    const feed: any[] = [];
    for (const s of stocks) {
      if (s.quantity < s.minLevel) {
        feed.push({
          id: 'low-' + s.fuelType, kind: 'low-stock', severity: 'warning',
          title: s.fuelType + ' Inventory is running low',
          body: 'Current Stock: ' + s.quantity.toLocaleString() + ' ' + lubricantUnit(s.fuelType),
          at: s.updatedAt,
        });
      }
    }
    for (const { trip, request } of pending) {
      const v = vehicles[trip.id] || {};
      feed.push({
        id: 'wait-' + trip.id, kind: 'request', severity: 'info', tripId: trip.id,
        title: 'New Dispatch waiting for Lubricant',
        body: (v.driver?.name || trip.driverName || 'Unassigned') + ' • ' + dispatchRef(trip.id) +
          ' • ' + request.quantity.toLocaleString() + ' ' + lubricantUnit(request.fuelType),
        at: trip.assignedAt || trip.updatedAt || trip.createdAt,
      });
    }
    for (const d of disbursals) {
      feed.push({
        id: 'dis-' + d.id, kind: 'disbursal', severity: 'success', tripId: d.tripId,
        title: 'Successful ' + String(d.fuelType).toLowerCase() + ' disbursal',
        body: d.quantity.toLocaleString() + ' ' + lubricantUnit(d.fuelType) + ' • ' + dispatchRef(d.tripId),
        at: d.createdAt,
      });
    }
    for (const f of fuelDesk) {
      const unit = lubricantUnit(f.fuelType);
      feed.push({
        id: 'fuel-' + f.id,
        kind: 'fuel-request',
        severity: f.status === 'Authorized' ? 'info' : 'warning',
        title: 'New ' + f.fuelType + ' request — ' + f.quantity.toLocaleString() + ' ' + unit + ' (' + f.reference + ')',
        body: (f.source === 'Walk-In Sale' ? 'Walk-in buyer' : 'Internal draw') +
          ' • ' + f.requestedBy +
          (f.requestedFor ? ' • ' + f.requestedFor : '') +
          (f.purpose ? ' • ' + f.purpose : '') +
          (f.status === 'Authorized' ? ' • cleared, dispense at the pump' : ' • the desk dispenses it'),
        at: f.createdAt,
      });
    }
    for (const r of restocks) {
      feed.push({
        id: 'res-' + r.id, kind: 'restock', severity: 'success',
        title: String(r.fuelType) + ' restocked',
        body: r.reference + ' • +' + r.quantity.toLocaleString() + ' ' + lubricantUnit(r.fuelType) + ' • ' + r.loggedBy,
        at: r.createdAt,
      });
    }
    for (const n of pushed) {
      feed.push({
        id: 'note-' + n.id, kind: 'note', severity: n.severity, persisted: true,
        title: n.title, body: n.body, at: n.createdAt,
      });
    }
    feed.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    res.json(feed);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Fuel prices: TM-managed price per litre — source of truth for all modules ----
app.get('/api/fuel-prices', authenticate, async (req: any, res) => {
  try {
    res.json(await prisma.fuelPrice.findMany({ orderBy: { fuelType: 'asc' } }));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/fuel-prices', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  const t = String(req.body?.fuelType || '').trim();
  const p = Number(req.body?.pricePerLitre);
  if (!['Diesel', 'Gas'].includes(t)) return res.status(400).json({ error: 'fuelType must be Diesel or Gas' });
  if (!Number.isFinite(p) || p <= 0) return res.status(400).json({ error: 'pricePerLitre must be a positive number' });
  try {
    const before = await prisma.fuelPrice.findUnique({ where: { fuelType: t } });
    const by = req.user.name || req.user.email;
    const row = await prisma.fuelPrice.upsert({
      where: { fuelType: t },
      update: { pricePerLitre: p, updatedBy: by },
      create: { fuelType: t, pricePerLitre: p, updatedBy: by },
    });
    // THE OLD NUMBER IS KEPT (20 Nov 2026): "who moved diesel, and from what?"
    // is now answerable on the Fuel Pricing screen instead of from memory.
    try {
      await recordFuelPriceChange(prisma, {
        fuelType: t,
        pricePerLitre: p,
        previousPrice: Number(before?.pricePerLitre ?? 0),
        changedBy: by,
        source: 'price-list',
      });
    } catch (_) { /* a history row must never fail the price change itself */ }
    try {
      await notify('Operations', 'Fuel Price Updated',
        `${t} price is now ₦${p.toLocaleString()} per litre (set by ${req.user.name || 'Transport Manager'}).`,
        'info', 'Transport Manager,Fleet Operations',
        { module: 'Fuel & Lubricant', eventKey: 'fuel.price_updated', refLabel: t });
    } catch (_) {}
    res.json(row);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/*
 * THE FUEL PRICING PAGE'S TWO HISTORY PANELS (20 Nov 2026).
 *
 *   GET /api/fuel-prices/history  — every price change, newest first: the
 *                                   Transport Manager's edits AND the blend a
 *                                   delivery moved, so the sheet explains
 *                                   itself without a second screen.
 *   GET /api/fuel-tank/layers     — the priced deliveries still in each tank,
 *                                   oldest first, plus the tank summary the
 *                                   cards print (on hand, blend, layered value).
 * Both are money screens, so only the seats that own the price may read them.
 */
app.get('/api/fuel-prices/history', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  try {
    const fuelType = String(req.query?.fuelType || '').trim();
    const requested = Number(req.query?.limit);
    const take = Number.isFinite(requested) && requested > 0 ? Math.min(500, Math.floor(requested)) : 200;
    const rows = await prisma.fuelPriceHistory.findMany({
      where: fuelType && LUBRICANT_TYPES.includes(fuelType) ? { fuelType } : {},
      orderBy: { createdAt: 'desc' },
      take,
    });
    res.json(rows);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- DIESEL / GAS REQUESTS: the desk's OWN queue ---------------------------
/*
 * Two requests reach the fuel desk that a dispatch never covers:
 *
 *   • a WALK-IN buyer walks into the yard holding a paper slip — "I want 50 L
 *     of diesel" — and the diesel attendant must SEE that request;
 *   • an INTERNAL draw on the tank: a yard mechanic washing an engine — "the
 *     boss wants 50 L of diesel to wash the engine" — which is Petroline
 *     asking Petroline, and still has to reach the man at the pump.
 *
 * Whoever takes the slip raises it (gate, fuel desk, Transport Manager, or the
 * mobile app). Every raise pushes a notification at the Lubricant desk AND
 * lands in this queue, so the attendant's screen is the one place the request
 * shows up. Dispensing is the single moment stock moves, priced from the
 * Transport Manager's own price per litre — no dispatcher types a cost.
 */
const FUEL_REQUEST_SOURCES = ['Walk-In Sale', 'Internal Use'];
// EVERY SPELLING THE FLEET OPS DESK SIGNS IN WITH (17 Nov 2026).
// The request screen has always let the fleet-ops *field* seats raise a draw,
// but this list only named 'Fleet Operations' — so the field seat filled the
// form, pressed Raise, and the API answered 403 "Forbidden: Insufficient
// privileges": a department that looks able to ask for diesel and cannot.
const FUEL_REQUEST_DESK_ROLES = [
  'Lubricant', 'Lubricant Manager', 'Lubricant Operations', 'Fuel Manager',
  'Fuel Management', 'Fleet Operations', 'Fleet Ops', 'Fleet Field Ops',
  'Fleet Field Operations', 'Transport Manager', 'Platform Admin',
];

/** FQ-00012 — the reference the slip, the desk screen and the ledger share. */
function fuelRequestRef(seq: number) {
  return 'FQ-' + String(seq).padStart(5, '0');
}

/** 'Walk-In Sale' for a buyer at the desk; otherwise an internal draw. */
function normaliseFuelSource(value: any) {
  const raw = String(value || '').trim().toLowerCase();
  if (/walk|customer|buyer|external|sale|yard buy/.test(raw)) return 'Walk-In Sale';
  return 'Internal Use';
}

/**
 * THE HIGHEST NUMBER EVER ISSUED — not the number of rows (18 Nov 2026).
 *
 * The sequence used to be `count() + 1`, and a count is not a sequence: delete
 * any draw and the counter walks BACKWARDS, so a number already printed on a
 * slip, carried by a notification and open on a colleague's screen is handed to
 * a brand-new draw. Two different draws then answer to one reference. The
 * highest reference on file only ever moves forward.
 */
async function highestFuelRequestSeq(): Promise<number> {
  const rows = await prisma.fuelRequest.findMany({
    where: { reference: { startsWith: 'FQ-' } },
    select: { reference: true },
  });
  let highest = 0;
  for (const row of rows) {
    const seq = Number(String(row.reference || '').slice(3));
    if (Number.isInteger(seq) && seq > highest) highest = seq;
  }
  return highest;
}

/** Allocate the next FQ reference without ever handing out the same one twice. */
async function createFuelRequestRow(data: any) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    // Re-read on every attempt: a concurrent raise that wins this number pushes
    // this one to the next free slot instead of duplicating it.
    const seq = (await highestFuelRequestSeq()) + 1;
    try {
      return await prisma.fuelRequest.create({ data: { ...data, reference: fuelRequestRef(seq) } });
    } catch (e: any) {
      if (e?.code !== 'P2002') throw e;
    }
  }
  throw new Error('Could not allocate a fuel request reference');
}

/** May this caller work the desk's queue (authorize / decline / dispense)? */
function mayWorkFuelDesk(req: any) {
  // heldRoles() keeps the single `role` even when the token carries no array —
  // the same empty-roles trap the notification bell fell into.
  const held: string[] = heldRoles(req);
  return FUEL_REQUEST_DESK_ROLES.some((r) => held.includes(r));
}

const isFuelPartner = (req: any) => String(req.user?.role || '') === 'Customer Portals (External)';

/**
 * WHICH OF THESE DRAWS CAME FROM A PARTNER'S OWN PORTAL ACCOUNT?
 *
 * A partner's diesel is filed as `source = 'Internal Use'` on purpose — it is a
 * draw on the yard's tank, never a walk-in sale. But `source` was then used as
 * THE HOE TEST ("an internal draw is Engineering's first"), so a CLIENT's
 * request was filed with the Head of Engineering instead of the Transport
 * Manager: the desk listed it as "Awaiting HOE validation" with no button, the
 * TM never received it, and the owner was told the request had gone nowhere.
 *
 * The raiser's ROLE is the honest test, and the API already uses it when it
 * authorises (PARTNER-FUEL-SKIPS-HOE). One query for the whole queue, so the
 * desk screen never fans out per row.
 */
/**
 * WHICH OF THESE DRAWS CAME FROM THE STORE'S OWN SEAT?
 *
 * The store's diesel is the one internal draw that passes the Head of
 * Engineering before the Transport Manager (owner word, 24 Nov 2026).
 * Operations, the workshop, the gate and a driver go straight to the TM, so the
 * raiser's ROLE — never `source`, which is 'Internal Use' for all of them — is
 * the honest test. One query for the whole queue.
 */
async function storeFuelRaisers(rows: any[]): Promise<Set<string>> {
  const ids = Array.from(new Set(
    rows.map((r) => r?.requestedById).filter(Boolean).map((id) => String(id)),
  ));
  if (!ids.length) return new Set();
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, role: true, roles: true },
  });
  return new Set(
    users
      .filter((u: any) =>
        [u.role, ...String(u.roles || '').split(',')]
          .map((r: string) => r.trim())
          .some((r: string) => STORE_FUEL_SEATS.includes(r)),
      )
      .map((u: any) => String(u.id)),
  );
}

async function partnerFuelRaisers(rows: any[]): Promise<Set<string>> {
  const ids = Array.from(new Set(
    rows.map((r) => r?.requestedById).filter(Boolean).map((id) => String(id)),
  ));
  if (!ids.length) return new Set();
  const users = await prisma.user.findMany({
    where: {
      id: { in: ids },
      OR: [
        { role: 'Customer Portals (External)' },
        { roles: { contains: 'Customer Portals (External)' } },
      ],
    },
    select: { id: true },
  });
  return new Set(users.map((u: any) => String(u.id)));
}

/** May this caller AUTHORISE a tank draw? The TM's word is the gate. */
const FUEL_AUTHORISER_ROLES = ['Transport Manager', 'Platform Admin'];
function mayAuthoriseFuel(req: any) {
  // heldRoles(), like every other seat test: a token without a `roles` array
  // still carries the single role, and reading only the array let the authoriser
  // fail his own gate.
  const held: string[] = heldRoles(req);
  return FUEL_AUTHORISER_ROLES.some((r) => held.includes(r));
}

/**
 * Raise a fuel request.
 *
 * The gate takes the paper, the desk takes the phone call, the mechanic walks
 * in — all of them raise it the same way, and the request is immediately the
 * Lubricant desk's work.
 */
// THE STORE RAISES ITS OWN DIESEL AND OILS (owner word, 14 Nov 2026). Only
// this door opens to them: authorising (TM) and dispensing (the desk) stay on
// FUEL_REQUEST_DESK_ROLES through mayWorkFuelDesk.
const STORE_FUEL_ASK_ROLES = ['Parts & Store', 'Parts and Store', 'Inventory'];
/**
 * THE ONLY SEATS WHOSE DIESEL PASSES ENGINEERING (owner word, 24 Nov 2026).
 *
 * "It is only store request that goes to head of engineering for approval.
 * Diesel request from operations department should go directly to TM." The
 * store's own draw is the shop floor's ask about what it burns; a draw raised
 * by Fleet Operations, the workshop, the gate or a driver is operations work
 * and goes straight to the man who authorises the tank.
 */
const STORE_FUEL_SEATS = ['Parts & Store', 'Parts and Store', 'Inventory', 'Head of Inventory', 'Store Floor Attendant'];
app.post('/api/fuel-requests', authenticate, authorize(...FUEL_REQUEST_DESK_ROLES, ...STORE_FUEL_ASK_ROLES, 'Customer Portals (External)'), async (req: any, res) => {
  // A PARTNER RAISES ITS OWN DIESEL (owner word, 14 Nov 2026). This used to be a
  // 403 — "raise it with the fuel desk" — which put a phone call between the
  // buyer and his own litres. It now rides the chain everything else rides:
  // partner asks, the Transport Manager authorises, the diesel desk dispenses.
  const partnerAsking = isFuelPartner(req);
  if (partnerAsking && String(req.body?.fuelType || 'Diesel') !== 'Diesel') {
    return res.status(403).json({ error: 'Partners can request diesel here; ask the desk for gas and oils.' });
  }
  const asked = String(req.body?.fuelType || 'Diesel');
  const fuelType = LUBRICANT_TYPES.includes(asked) ? asked : 'Diesel';
  const quantity = Number(req.body?.quantity);
  const requestedBy = String(req.body?.requestedBy || req.user?.name || '').trim();
  // A partner's draw is an internal draw on the yard: never a walk-in sale.
  const source = partnerAsking ? 'Internal Use' : normaliseFuelSource(req.body?.source);
  const typedFor = String(req.body?.requestedFor || '').trim();
  // File the row under the EXACT spelling the partner's own portal reads. A typed
  // variant ("silver steel", "SilverSteel") would sit outside the partner's queue
  // forever, because that queue matches the company name literally. This is the
  // same canonicalisation dispatch already uses for onBehalfOfPartner.
  // A partner's draw is FOR their own company, whatever they typed: the row
  // has to land in their own queue and in the TM's under one spelling.
  const partnerCompany = partnerAsking
    ? await partnerCompanyForUser(req.user.id, req.user.email, req.user.role)
    : null;
  const requestedFor = partnerAsking
    ? partnerCompany || requestedBy
    : typedFor
      ? await canonicalPartnerCompany(typedFor).catch(() => typedFor)
      : null;
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return res.status(400).json({ error: 'quantity is what is asked for — it must be a positive number of litres' });
  }
  if (!requestedBy) {
    return res.status(400).json({ error: 'requestedBy is who is asking: the buyer on the slip, the mechanic, or the department' });
  }
  /**
   * WHICH TRUCK IS THIS DIESEL FOR? (owner word, 17 Nov 2026.)
   *
   * The head desk picks a truck (its cap number / registration); the draw then
   * carries that head AND the dispatch the head is on right now, so the litres
   * can land on the haul they were actually burned by. A draw that names no
   * truck stays a yard draw, exactly as before.
   */
  let headId: string | null = null;
  let headReg: string | null = String(req.body?.plateNumber || '').trim() || null;
  let tiedTripId: string | null = null;
  try {
    const typedHeadId = String(req.body?.headId || '').trim();
    const truck: any = typedHeadId
      ? await prisma.truck.findUnique({ where: { id: typedHeadId }, select: { id: true, cabId: true, registration: true } })
      : headReg
        ? await prisma.truck.findFirst({
            where: { OR: [{ registration: headReg }, { cabId: headReg }] },
            select: { id: true, cabId: true, registration: true },
          })
        : null;
    if (truck) {
      headId = truck.id;
      headReg = truck.registration || truck.cabId || headReg;
    }
    if (headId || headReg) {
      // A dispatch's truckReg is written as "PLATE / TAIL" (BNG751ZF / B004), so
      // the head is matched BY CONTAINMENT — an exact compare found nothing and
      // the draw would have hung off the yard instead of the haul.
      const plates = [headReg, truck?.cabId, truck?.registration]
        .filter(Boolean)
        .map((p: any) => String(p).split('/')[0].trim())
        .filter(Boolean) as string[];
      const live: any = plates.length
        ? await prisma.trip.findFirst({
            where: {
              status: { in: ['Scheduled', 'Loaded', 'En Route', 'Offloading', 'Returning', 'Delayed'] },
              OR: plates.map((p) => ({ truckReg: { contains: p, mode: 'insensitive' } })),
            },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          })
        : null;
      tiedTripId = live?.id ?? null;
    }
  } catch {
    /* a draw without a truck is still a draw */
  }
  try {
    const row = await createFuelRequestRow({
      fuelType,
      quantity,
      source,
      requestedBy,
      requestedById: req.user?.id || null,
      requestedByEmail: req.user?.email || null,
      requestedFor,
      purpose: String(req.body?.purpose || '').trim() || null,
      buyerPhone: String(req.body?.buyerPhone || '').trim() || null,
      plateNumber: headReg,
      headId,
      tripId: tiedTripId,
      note: String(req.body?.note || '').trim() || null,
      // HIS OWN DRAW IS ALREADY HIS WORD. Without this the Transport Manager
      // raised a draw, the desk printed "Not yet approved" and the pump refused
      // the litres — the one man who authorises everyone unable to authorise
      // himself (owner word, 14 Nov 2026).
      status: mayAuthoriseFuel(req) ? 'Authorized' : 'Requested',
      authorizedBy: mayAuthoriseFuel(req) ? String(req.user?.name || requestedBy) : null,
      authorizedAt: mayAuthoriseFuel(req) ? new Date() : null,
      targetType: String(req.body?.targetType || '').trim() || null,
    });
    // ENGINEERING FIRST, THE DESK SECOND (owner word, 17 Nov 2026). A store's
    // internal draw used to ring the fuel desk and the Transport Manager the
    // moment it was raised — so it landed in their queue looking like their
    // work while the Head of Engineering had not seen it. An internal draw says
    // nothing to either until Engineering has cleared it: the HOE notice below
    // is the only alert the raise sends, and the desk and the TM hear about it
    // from the HOE approval notice, which is the first moment it is theirs.
    // ONLY THE STORE'S DIESEL PASSES ENGINEERING (owner word, 24 Nov 2026): a
    // draw raised by Operations, the workshop, the gate or a driver is the
    // Transport Manager's decision and never sits with the Head of Engineering.
    const storeAsking = heldRoles(req).some((r) => STORE_FUEL_SEATS.includes(r));
    const awaitsEngineering =
      storeAsking && source === 'Internal Use' && String(row.status) === 'Requested' && !partnerAsking;
    try {
      const unit = lubricantUnit(row.fuelType);
      const who = source === 'Walk-In Sale'
        ? row.requestedBy + ' is at the desk to buy'
        : row.requestedBy + ' raised an internal draw' + (requestedFor ? ' for ' + requestedFor : '');
      if (!awaitsEngineering) {
        await notify('Lubricant', 'New ' + row.fuelType + ' request — ' + row.quantity.toLocaleString() + ' ' + unit,
          row.reference + ' • ' + who + ': ' + row.quantity.toLocaleString() + ' ' + unit + ' of ' + row.fuelType +
          (row.purpose ? ' • ' + row.purpose : '') + '. The diesel desk dispenses it.',
          'warning', 'Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager',
          {
            module: 'Fuel & Lubricant',
            eventKey: 'fuel.request_raised',
            refId: row.id,
            refLabel: row.reference,
            actionRoles: ['Lubricant', 'Lubricant Manager', 'Fuel Manager'],
          });
        // THE ONE DECISION IS THE TRANSPORT MANAGER'S (owner word, 24 Nov 2026).
        // An operations draw no longer detours through Engineering, so nobody
        // else is being asked: the bell must say this draw waits on HIM, not
        // file it as news the desk will handle.
        if (String(row.status) === 'Requested') {
          await notify('Fuel & Lubricant', 'Diesel request needs your authorisation',
            row.reference + ' • ' + row.quantity.toLocaleString() + ' ' + unit + ' of ' + row.fuelType +
              (requestedFor ? ' for ' + requestedFor : '') + ' — raised by ' + row.requestedBy +
              (row.purpose ? ' • ' + row.purpose : '') + '. Authorise it and the desk pours.',
            'warning', 'Transport Manager,Platform Admin',
            {
              module: 'Fuel & Lubricant',
              eventKey: 'fuel.tm_authorisation',
              refId: row.id,
              refLabel: row.reference,
              actionRoles: ['Transport Manager'],
            });
        }
      }
    } catch (_) { /* the request stands even if the alert fails */ }
    // …and the department hears about it now (the same condition, once).
    if (awaitsEngineering) {
      try {
        await notify(
          'Engineering',
          'Fuel draw raised — HOE review needed',
          row.reference + ' • ' + row.quantity.toLocaleString() + ' ' + lubricantUnit(row.fuelType) + ' of ' + row.fuelType +
            (requestedFor ? ' for ' + requestedFor : '') + ' — raised by ' + row.requestedBy +
            '. Review it so the Transport Manager can authorise the draw.',
          'warning',
          // THE TM HEARS IT WHEN ENGINEERING CLEARS IT (owner word, 17 Nov 2026:
          // "Diesel and Lubricant requested by the store … is going directly
          // TM"). He was copied on the raise as news, which read on his bell as
          // work that had reached him before the Head of Engineering. The draw
          // is the department's until it is validated.
          'Head of Engineering,Engineering Manager,Platform Admin',
          { module: 'Engineering', eventKey: 'fuel.hoe_review_needed', refId: row.id, refLabel: row.reference,
            actionRoles: ['Head of Engineering', 'Engineering Manager'] },
        );
      } catch (_) { /* the draw stands even if the alert fails */ }
    }
    res.status(201).json({ ...row, unit: lubricantUnit(row.fuelType) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * The queue. ?status=Requested,Authorized · ?source=Walk-In Sale · ?mine=1
 *
 * A partner account only ever reads its OWN company's rows; staff read the
 * desk's queue. Tanks and prices ride along so the screen that dispenses can
 * never show a litre figure without the stock that backs it.
 */
app.get('/api/fuel-requests', authenticate, async (req: any, res) => {
  try {
    const statuses = String(req.query?.status || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const source = String(req.query?.source || '').trim();
    const where: any = {};
    if (statuses.length) where.status = { in: statuses };
    if (source) where.source = normaliseFuelSource(source);
    if (isFuelPartner(req)) {
      const company = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
      where.requestedFor = { equals: company || '\u0000', mode: 'insensitive' };
    } else if (String(req.query?.mine || '') === '1') {
      where.requestedById = String(req.user?.id || '');
    }
    const limit = Math.min(Number(req.query?.limit) || 200, 500);
    const [rows, prices, tanks, all] = await Promise.all([
      prisma.fuelRequest.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit }),
      lubricantPrices(),
      Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock)),
      prisma.fuelRequest.findMany({ select: { status: true, source: true } }),
    ]);
    const counts = { requested: 0, authorized: 0, dispensed: 0, declined: 0, walkIn: 0, internal: 0 };
    for (const r of all) {
      if (r.status === 'Requested') counts.requested += 1;
      else if (r.status === 'Authorized') counts.authorized += 1;
      else if (r.status === 'Dispensed') counts.dispensed += 1;
      else if (r.status === 'Declined') counts.declined += 1;
      if (r.source === 'Walk-In Sale') counts.walkIn += 1;
      else counts.internal += 1;
    }
    // THE TRANSPORT MANAGER'S EYES. A draw on his board has been shown to him,
    // so it is seen — and a partner's edit window closes at that moment, not
    // only when he presses a button. His own "mine" list is not a sighting.
    if (mayAuthoriseFuel(req) && String(req.query?.mine || '') !== '1') {
      const fresh = rows.filter((r: any) => r.status === 'Requested' && !(r as any).seenAt).map((r: any) => r.id);
      if (fresh.length) {
        const at = new Date();
        const by = req.user?.name || req.user?.email || 'Transport Manager';
        await prisma.fuelRequest.updateMany({
          where: { id: { in: fresh } },
          data: { seenBy: by, seenAt: at } as any,
        });
        for (const r of rows as any[]) {
          if (fresh.includes(r.id)) { r.seenBy = by; r.seenAt = at; }
        }
      }
    }
    const labelled = await withTruckLabels(rows, 'plateNumber');
    // Every screen asks the row itself whether a PARTNER raised it — the
    // `source` field cannot answer that (see partnerFuelRaisers).
    const partnerRaisers = await partnerFuelRaisers(rows as any[]);
    // The store's draw is the only one Engineering reviews (see storeFuelRaisers);
    // every row carries which queue it is on, so no screen re-derives the rule.
    const storeRaisers = await storeFuelRaisers(rows as any[]);
    res.json({
      requests: labelled.map((r) => ({
        ...r,
        unit: lubricantUnit(r.fuelType),
        unitPrice: r.unitPrice || prices[r.fuelType] || 0,
        estimatedAmount: r.amount || Math.round((prices[r.fuelType] || 0) * r.quantity * 100) / 100,
        raisedByPartner: Boolean(r.requestedById) && partnerRaisers.has(String(r.requestedById)),
        awaitingEngineering:
          r.source === 'Internal Use' && Boolean(r.requestedById) && storeRaisers.has(String(r.requestedById)),
      })),
      counts,
      tanks: tanks.map((s) => ({ ...s, unit: lubricantUnit(s.fuelType), low: s.quantity < s.minLevel })),
      prices,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * The diesel attendant's screen, in one request: what is waiting, what is
 * cleared and un-dispensed, what was dispensed today (and what is still
 * unpaid), plus the tanks. The mobile app polls exactly this.
 */
app.get('/api/fuel-requests/desk', authenticate, async (req: any, res) => {
  if (isFuelPartner(req) && !mayWorkFuelDesk(req)) {
    return res.status(403).json({ error: 'The fuel desk is a yard screen.' });
  }
  try {
    const [requested, cleared, awaitingTm, dispensed, prices, tanks] = await Promise.all([
      prisma.fuelRequest.findMany({ where: { status: 'Requested' }, orderBy: { createdAt: 'asc' } }),
      prisma.fuelRequest.findMany({ where: { status: 'Authorized' }, orderBy: { createdAt: 'asc' } }),
      // VALIDATED BY ENGINEERING, WAITING ON THE TM. These rows used to sit in
      // no list at all: not `waiting` (the desk cannot authorize an unchecked
      // draw), not `cleared` (nothing is cleared to pour yet), so the draw the
      // bell told him to decide was invisible on both screens.
      prisma.fuelRequest.findMany({ where: { status: 'HOE Approved' }, orderBy: { createdAt: 'asc' } }),
      prisma.fuelRequest.findMany({ where: { status: 'Dispensed' }, orderBy: { dispensedAt: 'desc' }, take: 50 }),
      lubricantPrices(),
      Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock)),
    ]);
    // AN INTERNAL DRAW IS ENGINEERING'S UNTIL THE HOE CLEARS IT (owner word,
    // 17 Nov 2026). The store's diesel showed up in the desk's waiting queue the
    // second it was raised, so it read as the Transport Manager's work before the
    // Head of Engineering had opened it. Those rows now sit in their own list,
    // named for where they are, and are not counted as the desk's queue.
    // A PARTNER'S DRAW IS NOT ENGINEERING'S (see partnerFuelRaisers): the owner's
    // rule is that a client's diesel goes straight to the Transport Manager. It
    // was filed here as "Still with the Head of Engineering" — unactionable, and
    // invisible to the man who has to authorise it.
    const partnerRaisers = await partnerFuelRaisers(requested);
    const isPartnerDraw = (r: any) => Boolean(r.requestedById) && partnerRaisers.has(String(r.requestedById));
    // ONLY THE STORE'S OWN DRAW WAITS ON ENGINEERING (owner word, 24 Nov 2026).
    // "Every internal draw" parked Operations' diesel with the Head of
    // Engineering and hid it from the man who authorises the tank.
    const storeRaisers = await storeFuelRaisers(requested);
    const isStoreDraw = (r: any) =>
      r.source === 'Internal Use' && Boolean(r.requestedById) && storeRaisers.has(String(r.requestedById));
    const waiting = requested.filter((r) => !isStoreDraw(r));
    const withEngineering = requested.filter((r) => isStoreDraw(r));
    const today = dispensed.filter((r) => isLagosToday(r.dispensedAt));
    const labels = new Map(
      (await withTruckLabels([...waiting, ...withEngineering, ...awaitingTm, ...cleared, ...today, ...dispensed], 'plateNumber')).map(
        (row: any) => [row.id, row],
      ),
    );
    const decorate = (r: any) => ({
      ...r,
      capNumber: (labels.get(r.id) as any)?.capNumber ?? null,
      truckLabel: (labels.get(r.id) as any)?.truckLabel ?? r.plateNumber ?? null,
      unit: lubricantUnit(r.fuelType),
      unitPrice: r.unitPrice || prices[r.fuelType] || 0,
      raisedByPartner: isPartnerDraw(r),
      // Which queue a Requested draw is actually sitting on.
      awaitingEngineering: isStoreDraw(r),
    });
    res.json({
      desk: 'Lubricant',
      waiting: waiting.map(decorate),
      /** Requested internal draws still with the Head of Engineering. */
      withEngineering: withEngineering.map(decorate),
      /** Engineering has cleared these — the Transport Manager authorises next. */
      awaitingTm: awaitingTm.map(decorate),
      cleared: cleared.map(decorate),
      today: today.map(decorate),
      recent: dispensed.map(decorate),
      counts: {
        waiting: waiting.length,
        withEngineering: withEngineering.length,
        awaitingTm: awaitingTm.length,
        cleared: cleared.length,
        dispensedToday: today.length,
        // Litres are litres: gas rides in KG, so it cannot be added to a diesel
        // volume. Money still covers both fuels.
        litresToday: today.filter((r) => r.fuelType === 'Diesel').reduce((s, r) => s + r.quantity, 0),
        salesToday: today.reduce((s, r) => s + r.amount, 0),
        unpaid: dispensed.filter((r) => r.paymentStatus === 'Unpaid').length,
      },
      tanks: tanks.map((s) => ({ ...s, unit: lubricantUnit(s.fuelType), low: s.quantity < s.minLevel })),
      prices,
      generatedAt: new Date().toISOString(),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/** The Transport Manager has now looked at this draw — stamp it once. */
app.post('/api/fuel-requests/:id/seen', authenticate, async (req: any, res) => {
  if (!mayAuthoriseFuel(req)) {
    return res.status(403).json({ error: 'Only the Transport Manager marks a draw seen.' });
  }
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Fuel request not found' });
    if ((row as any).seenAt) return res.json({ ...row, unit: lubricantUnit(row.fuelType) });
    const updated = await prisma.fuelRequest.update({
      where: { id: row.id },
      data: { seenBy: req.user?.name || req.user?.email || 'Transport Manager', seenAt: new Date() } as any,
    });
    res.json({ ...updated, unit: lubricantUnit(updated.fuelType) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * WITHDRAW A DRAW (19 Nov 2026).
 *
 * The page has always offered "Remove request" — its menu hides the item once
 * the draw is dispensed — but the live API never carried the DELETE route, so
 * every removal came back "API Error: 404" and the row stayed on the queue.
 * This is the route it was calling.
 *
 * Who may withdraw: the desks that work the queue (the Transport Manager, the
 * fuel desk, Fleet Operations, Platform Admin) and the person who raised the
 * slip. A partner withdraws its own company's draw only while it is still
 * Requested and unseen — the same window their correction has.
 *
 * A DISPENSED draw is history: its litres already left the tank, so it is
 * corrected on the record, never deleted.
 */
app.delete('/api/fuel-requests/:id', authenticate, async (req: any, res) => {
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Fuel request not found' });
    const email = String(req.user?.email || '').toLowerCase();
    const raisedByCaller =
      (!!row.requestedById && row.requestedById === req.user?.id) ||
      (!!row.requestedByEmail && String(row.requestedByEmail).toLowerCase() === email);
    if (isFuelPartner(req)) {
      const own = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
      const sameCompany =
        !!own && String(row.requestedFor || '').trim().toLowerCase() === own.trim().toLowerCase();
      if (!sameCompany) {
        return res.status(403).json({ error: "That draw is not your company's." });
      }
      if (String(row.status) !== 'Requested') {
        return res.status(409).json({
          error: 'The Transport Manager has already ' + (row.status === 'Declined' ? 'declined' : 'cleared') +
            ' this draw — it can no longer be withdrawn. Ask the desk to correct it.',
        });
      }
      /*
       * A SEEN DRAW IS STILL THE PARTNER'S OWN (owner word, 20 Nov 2026: "Partner
       * should be able to delete request for diesel").
       *
       * `seenAt` is stamped the moment the Transport Manager OPENED his desk —
       * it records that the row crossed his screen, not that he decided
       * anything. Blocking withdrawal on it meant every partner draw became
       * undeletable within seconds of being raised: the partner mistyped the
       * litres, tried to take it back, and was told the manager had "seen" it.
       * The decision is the status, and that is still guarded below.
       */
    } else if (!mayWorkFuelDesk(req) && !raisedByCaller) {
      return res.status(403).json({
        error: 'Only the fuel desk, Fleet Operations, the Transport Manager, or the person who raised it can withdraw a tank draw.',
      });
    }
    if (row.status === 'Dispensed') {
      return res.status(409).json({
        error: row.reference + ' was already dispensed (' + row.quantity.toLocaleString() + ' ' +
          lubricantUnit(row.fuelType) + ') — the litres have left the tank, so the record is corrected, not deleted.',
      });
    }
    await prisma.fuelRequest.delete({ where: { id: row.id } });
    // The queue must hear it: a withdrawn draw is work that no longer exists.
    try {
      const withdrew = String(row.requestedFor || '').trim();
      await notify(
        'Lubricant',
        'Diesel draw withdrawn — ' + row.reference,
        (withdrew ? withdrew + ' took back ' : 'Withdrawn: ') + row.quantity.toLocaleString() + ' ' +
          lubricantUnit(row.fuelType) + ' of ' + row.fuelType +
          ' raised by ' + row.requestedBy + '. Nothing is left to authorise or dispense.',
        'info',
        'Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager',
        { module: 'Fuel & Lubricant', eventKey: 'fuel.request_withdrawn', refId: row.id, refLabel: row.reference },
      );
    } catch (_) { /* the withdrawal stands even if the alert fails */ }
    res.json({ success: true, reference: row.reference });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * The desk's decision on a request: Authorize it (cleared to draw), push it
 * back to Requested, or Decline it with the reason on the row.
 */
app.patch('/api/fuel-requests/:id', authenticate, async (req: any, res) => {
  // THE PARTNER'S OWN HAND — for a moment only. A partner may correct a draw it
  // raised while the Transport Manager has not looked at it; once he has seen or
  // decided it, the row is his, not the raiser's.
  const partnerEditing = isFuelPartner(req);
  if (!mayWorkFuelDesk(req) && !partnerEditing) {
    return res.status(403).json({ error: 'Only the fuel desk, Fleet Operations or the Transport Manager decide on a tank draw.' });
  }
  // Status is optional now: the same endpoint also carries the raiser's
  // correction (quantity, fuel, who it is for, purpose, plate, note) so a TM
  // who mistyped the litres can fix the draw instead of deleting it.
  const hasStatus = req.body?.status !== undefined && String(req.body?.status || '').trim() !== '';
  const wanted = String(req.body?.status || '').trim();
  if (hasStatus && !['Requested', 'HOE Approved', 'Authorized', 'Declined'].includes(wanted)) {
    return res.status(400).json({ error: 'status must be Requested, HOE Approved, Authorized or Declined' });
  }
  // The chain runs Requested → HOE Approved → Authorized: the desk's
  // authorisation only lands on what the Head of Engineering validated (or a
  // walk-in sale, which never needs HOE review).
  if (hasStatus && wanted === 'Authorized') {
    const current = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    // ONLY THE STORE'S OWN DRAW PASSES ENGINEERING (owner word, 24 Nov 2026:
    // "It is only store request that goes to head of engineering for approval.
    // Diesel request from operations department should go directly to TM.").
    //
    // This gate used to test `source === 'Internal Use'`, which is every internal
    // draw alike — so Operations' diesel (FQ-00228 for Saba Steel) was refused
    // here with "needs the Head of Engineering's review" even though the board
    // showed it as the Transport Manager's to clear, and the HOE had no queue for
    // it either. The raiser's SEAT is the honest test, the same one the queue
    // uses (storeFuelRaisers); Operations, the workshop, the gate, a driver and a
    // partner's own request all authorise straight from the TM's desk.
    const raisedByPartner = current ? (await partnerFuelRaisers([current])).has(String((current as any).requestedById || '')) : false;
    const raisedByStore = current ? (await storeFuelRaisers([current])).has(String((current as any).requestedById || '')) : false;
    if (
      current &&
      current.source === 'Internal Use' &&
      raisedByStore &&
      !raisedByPartner &&
      !['HOE Approved', 'Authorized'].includes(current.status)
    ) {
      return res.status(400).json({ error: "The store's draw needs the Head of Engineering's review before the Transport Manager authorises it." });
    }
  }
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Fuel request not found' });
    if (partnerEditing) {
      const own = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
      if (!own || String(row.requestedFor || '').trim().toLowerCase() !== own.trim().toLowerCase()) {
        return res.status(403).json({ error: "That draw is not your company's." });
      }
      if (String(row.status) !== 'Requested') {
        return res.status(409).json({
          error: 'The Transport Manager has already ' + (row.status === 'Declined' ? 'declined' : 'cleared') +
            ' this draw — it can no longer be edited. Raise a new one if the litres are wrong.',
        });
      }
      if ((row as any).seenAt) {
        return res.status(409).json({
          error: 'The Transport Manager has seen this draw — it can no longer be edited. Raise a new one if the litres are wrong.',
        });
      }
      if (hasStatus || req.body?.requestedFor !== undefined || req.body?.paymentStatus !== undefined || req.body?.paymentRef !== undefined) {
        return res.status(403).json({
          error: "A partner corrects the litres, the purpose, the plate or the note — the decision is the Transport Manager's.",
        });
      }
    }
    const wantsFields =
      req.body?.quantity !== undefined ||
      req.body?.fuelType !== undefined ||
      req.body?.requestedFor !== undefined ||
      req.body?.purpose !== undefined ||
      req.body?.plateNumber !== undefined ||
      req.body?.note !== undefined;
    // A dispensed draw is history — its litres already left the tank, so the
    // quantity, fuel and decision on it can no longer change. Recording the
    // walk-in payment afterwards is the only write still allowed on it.
    if (row.status === 'Dispensed' && (hasStatus || wantsFields)) {
      return res.status(409).json({
        error: row.reference + ' was already dispensed (' + row.quantity.toLocaleString() +
          ' ' + lubricantUnit(row.fuelType) + ' by ' + (row.dispensedBy || 'the desk') + ') — one draw per request.',
      });
    }
    const by = req.user?.name || req.user?.email || 'Fuel desk';
    const data: any = {};
    // Deciding it is seeing it: the partner's edit window shuts here too.
    // `data` must exist before this: declared below, this block threw
    // before initialization and blocked every authorisation.
    if (hasStatus && !(row as any).seenAt) {
      data.seenBy = by;
      data.seenAt = new Date();
    }
    const reason = String(req.body?.reason || '').trim();
    if (hasStatus) data.status = wanted;
    if (hasStatus && wanted === 'Authorized') {
      data.authorizedBy = by;
      data.authorizedAt = new Date();
      data.declinedBy = null;
      data.declinedAt = null;
      data.declineReason = null;
    } else if (hasStatus && wanted === 'Declined') {
      data.declinedBy = by;
      data.declinedAt = new Date();
      data.declineReason = reason || null;
    } else if (hasStatus) {
      data.authorizedBy = null;
      data.authorizedAt = null;
    }
    // The raiser correcting his own draw before the pump pours it. A smaller
    // quantity never breaks the tank; a larger one is checked against stock
    // at dispense time, so the correction is always safe to accept here.
    if (req.body?.quantity !== undefined) {
      const litres = Number(req.body.quantity);
      if (!Number.isFinite(litres) || litres <= 0) {
        return res.status(400).json({ error: 'quantity must be a positive number of litres' });
      }
      data.quantity = litres;
    }
    if (req.body?.fuelType !== undefined) {
      const t = String(req.body.fuelType || '').trim();
      if (!['Diesel', 'Gas'].includes(t)) return res.status(400).json({ error: 'fuelType must be Diesel or Gas' });
      data.fuelType = t;
    }
    if (req.body?.requestedFor !== undefined) data.requestedFor = String(req.body.requestedFor || '').trim() || null;
    if (req.body?.purpose !== undefined) data.purpose = String(req.body.purpose || '').trim() || null;
    if (req.body?.plateNumber !== undefined) data.plateNumber = String(req.body.plateNumber || '').trim() || null;
    if (req.body?.note !== undefined) data.note = String(req.body.note || '').trim() || null;
    if (!hasStatus && !wantsFields && !req.body?.paymentStatus && req.body?.paymentRef === undefined) {
      return res.status(400).json({ error: 'Nothing to update.' });
    }
    // Payment can be recorded without dispensing again (the buyer came back).
    const paymentStatus = String(req.body?.paymentStatus || '').trim();
    if (['Paid', 'Unpaid', 'Credit'].includes(paymentStatus)) data.paymentStatus = paymentStatus;
    if (req.body?.paymentRef !== undefined) data.paymentRef = String(req.body.paymentRef || '').trim() || null;
    const updated = await prisma.fuelRequest.update({ where: { id: row.id }, data });
    try {
      const unit = lubricantUnit(row.fuelType);
      const what = row.reference + ' • ' + row.quantity.toLocaleString() + ' ' + unit + ' of ' + row.fuelType;
      if ((data.quantity !== undefined || data.fuelType !== undefined) && (!hasStatus || wanted === 'Requested')) {
        const nowFuel = String(data.fuelType ?? row.fuelType);
        await notify('Lubricant', 'Tank draw corrected — ' + row.reference,
          row.reference + ' was corrected by ' + by + ': now ' + Number(data.quantity ?? row.quantity).toLocaleString() + ' ' + lubricantUnit(nowFuel) + ' of ' + nowFuel + ' for ' + ((data.requestedFor ?? row.requestedFor) || row.requestedBy) + '.',
          'info', 'Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.request_corrected', refId: row.id, refLabel: row.reference });
      } else if (hasStatus && wanted === 'Authorized') {
        await notify('Lubricant', 'Diesel request cleared — dispense ' + row.quantity.toLocaleString() + ' ' + unit,
          what + ' for ' + (row.requestedFor || row.requestedBy) + ' was authorized by ' + by + '. Take it to the pump.',
          'info', 'Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.request_authorized', refId: row.id, refLabel: row.reference, actionRoles: ['Lubricant', 'Lubricant Manager', 'Fuel Manager'] });
      } else if (wanted === 'Declined') {
        await notify('Lubricant', 'Diesel request declined — ' + row.reference,
          what + ' was declined by ' + by + (reason ? ' — ' + reason : '') + '.',
          'warning', 'Lubricant,Lubricant Manager,Fuel Manager,Transport Manager,Fleet Operations',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.request_declined', refId: row.id, refLabel: row.reference });
      }
      if (paymentStatus === 'Paid' && row.status === 'Dispensed') {
        await notify('Lubricant', 'Payment recorded — ' + row.reference,
          what + ' marked paid' + (data.paymentRef ? ' (' + data.paymentRef + ')' : '') + ' by ' + by + '.',
          'success', 'Lubricant,Lubricant Manager,Fleet Operations,Accounts,Transport Manager',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.request_paid', refId: row.id, refLabel: row.reference });
      }
    } catch (_) { /* the decision stands even if the alert fails */ }
    res.json({ ...updated, unit: lubricantUnit(updated.fuelType) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Dispense against a request: the ONE write that moves the tank.
 *
 * The applied price per litre is the TANK'S BLEND — read here, snapshotted
 * onto the row and not open to a typed override (18 Nov 2026), so a later
 * delivery never re-prices what was already sold — and the litres leave the
 * tank in the same call. A walk-in desk often clears
 * and dispenses in one breath, so dispensing a Requested row authorizes it on
 * the way through — stamped, not skipped.
 */
/**
 * The Head of Engineering's verdict on an engineering lubricant draw:
 * validate it toward the Transfer Manager, or decline it with a reason.
 * Walk-in sales skip this desk — only engineering draws (targetType set) pass
 * through HOE review.
 */
app.post('/api/fuel-requests/:id/hoe-review', authenticate, authorize(...HOE_DECIDER_ROLES), async (req: any, res) => {
  const approve = req.body?.approve !== false;
  const reason = String(req.body?.reason || '').trim();
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Fuel request not found' });
    /*
     * A PARTNER'S DIESEL NEVER PASSES THIS DESK (owner word, 20 Nov 2026).
     *
     * The screen stopped routing a client's draw to Engineering, but this route
     * still accepted it: any Head of Engineering could approve — or DECLINE — a
     * partner's own diesel, and a decline here kills the draw. The raiser's role
     * is the test, exactly as PARTNER-FUEL-SKIPS-HOE uses it, so the two doors
     * agree about which draws are Engineering's.
     */
    const raiserRole = row.requestedById
      ? (await prisma.user.findUnique({ where: { id: String(row.requestedById) }, select: { role: true } }))?.role
      : null;
    if (raiserRole === 'Customer Portals (External)') {
      return res.status(403).json({
        error:
          row.reference +
          ' was raised by a partner — it goes straight to the Transport Manager, and this desk has nothing to decide on it.',
      });
    }
    // ONLY THE STORE'S DRAW IS ENGINEERING'S (owner word, 24 Nov 2026). The
    // raise already routes Operations, the workshop, the gate and a driver
    // straight to the Transport Manager; this door now agrees with it, so no
    // Head of Engineering can hold or decline a draw that was never his.
    if (!(await storeFuelRaisers([row])).has(String((row as any).requestedById || ''))) {
      return res.status(403).json({
        error:
          row.reference +
          ' came from Operations — it goes straight to the Transport Manager, and this desk has nothing to decide on it.',
      });
    }
    if (row.status !== 'Requested') {
      const who = row.reviewedBy || (row as any).declinedBy || null;
      return res.status(409).json({
        error: who
          ? 'Already ' + (row.status === 'Declined' ? 'declined' : 'approved') + ' by ' + who + hoeWhen(row.reviewedAt || (row as any).declinedAt) + ' — nothing more to do here.'
          : 'This request has already been reviewed.',
        reviewedBy: who,
      });
    }
    if (!approve && !reason) return res.status(400).json({ error: 'A reason is required to decline the request.' });
    const by = actingUser(req);
    const claim = await prisma.fuelRequest.updateMany({
      where: { id: row.id, status: 'Requested' },
      data: approve
        ? { status: 'HOE Approved', reviewedBy: by, reviewedAt: new Date() }
        : { status: 'Declined', declinedBy: by, declinedAt: new Date(), declineReason: reason },
    });
    const updated: any = await prisma.fuelRequest.findUnique({ where: { id: row.id } });
    if (claim.count === 0) {
      const who = updated?.reviewedBy || updated?.declinedBy || 'another Head of Engineering';
      return res.status(409).json({
        error: 'Already ' + (updated?.status === 'Declined' ? 'declined' : 'approved') + ' by ' + who + hoeWhen(updated?.reviewedAt || updated?.declinedAt) + ' — nothing more to do here.',
        reviewedBy: who,
      });
    }
    await settleHoeNotices(row.id);
    await notify('Lubricant', approve ? 'Lubricant draw validated — TM authorisation needed' : 'Lubricant draw declined by HOE', `${row.reference} • ${row.quantity.toLocaleString()} L of ${row.fuelType} for ${(row as any).targetType || row.requestedFor || 'internal use'} — ${approve ? 'validated by ' + by + ', awaiting the Transport Manager.' : 'declined: ' + reason}`, approve ? 'info' : 'warning', 'Transport Manager,Lubricant,Head of Engineering,Engineering Manager,Engineering,Platform Admin', { module: 'Fuel & Lubricant', eventKey: approve ? 'fuel.hoe_approved' : 'fuel.hoe_declined', refId: row.id, refLabel: row.reference, actionRoles: approve ? ['Transport Manager'] : [] });
    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/fuel-requests/:id/dispense', authenticate, async (req: any, res) => {
  if (!mayWorkFuelDesk(req)) {
    return res.status(403).json({ error: 'Only the fuel desk, Fleet Operations or the Transport Manager dispense from the tank.' });
  }
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Fuel request not found' });
    if (row.status === 'Declined') {
      return res.status(409).json({ error: row.reference + ' was declined' + (row.declineReason ? ' — ' + row.declineReason : '') + '. Raise a new request instead.' });
    }
    if (row.status === 'Dispensed') {
      return res.status(409).json({
        error: row.reference + ' was already dispensed: ' + row.quantity.toLocaleString() + ' ' +
          lubricantUnit(row.fuelType) + ' by ' + (row.dispensedBy || 'the desk') + '.',
      });
    }
    // APPROVAL GATE (owner word: nothing leaves the tank unapproved). The desk
    // screen only offers Dispense once the Transport Manager has authorised the
    // draw; the route used to accept any row that was not Declined/Dispensed, so
    // an engineering draw could be poured past the Head of Engineering and the
    // pump itself stamped the authoriser. The chain the UI prints is the chain
    // the API enforces: Requested -> (HOE Approved) -> Authorized -> Dispensed.
    if (row.status !== 'Authorized') {
      // Only the store's own draw waits on Engineering (see the PATCH gate);
      // Operations' diesel is the Transport Manager's to release.
      const waitingOnStore = row.status === 'Requested'
        ? (row.source === 'Internal Use' && (await storeFuelRaisers([row])).has(String((row as any).requestedById || '')))
        : false;
      return res.status(409).json({
        error:
          row.reference +
          ' has not been authorised yet' +
          (row.status === 'HOE Approved'
            ? ' — the Transport Manager still has to release the litres before the pump pours.'
            : waitingOnStore
              ? ' — the Head of Engineering reviews it first, then the Transport Manager authorises it.'
              : ' — the Transport Manager authorises the draw, then the desk dispenses it.'),
      });
    }
    const quantity = Number(req.body?.quantity ?? row.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return res.status(400).json({ error: 'quantity must be a positive number of litres' });
    }
    /*
     * OFFLINE SYNC (18 Nov 2026). The pump attendant's phone can pour with no
     * signal and sync hours later. When it does, it sends the exact moment the
     * fuel went in, so the pour is priced at the blend that was in force THEN —
     * a tanker that arrived while the phone was offline must not re-price a fill
     * that already happened. Bounded so a wild timestamp cannot rewrite history.
     */
    const now = new Date();
    const pouredAt = pouredAtStamp(req.body?.dispensedAt, now);
    const stock = await ensureLubricantStock(row.fuelType);
    if (quantity > stock.quantity) {
      return res.status(409).json({
        error: 'Only ' + stock.quantity.toLocaleString() + ' ' + lubricantUnit(row.fuelType) +
          ' of ' + row.fuelType + ' is in the tank — restock before dispensing ' + quantity.toLocaleString() + '.',
      });
    }
    const prices = await lubricantPrices();
    // THE APPLIED UNIT COST IS THE TANK'S BLEND (18 Nov 2026), read once and
    // snapshotted onto the row: history is locked at the price that was live
    // when this truck fuelled, so a later tanker cannot move an old trip's cost.
    // For an offline pour the blend is the one in force at `pouredAt`.
    /*
     * THE BLEND IS THE ONLY PRICE A POUR CAN CARRY (18 Nov 2026).
     *
     * This route let the Transport Manager type a rate at the pump, which
     * quietly undid the tank's weighted average: a litre drawn from a tank
     * holding two deliveries at different prices was charged whatever was
     * typed, and the diesel discrepancy the blend exists to remove walked
     * straight back in through the front door. The applied cost is the blend in
     * force when the fuel went in — read here, snapshotted onto the row, and
     * not editable by anybody, including the seat that owns the price. A
     * delivery is priced where it enters the tank; a pour only reads the result.
     */
    if (
      req.body?.unitPrice !== undefined &&
      req.body?.unitPrice !== null &&
      String(req.body.unitPrice).trim() !== ''
    ) {
      return res.status(400).json({
        error:
          "The applied price is the tank's blended cost — it cannot be typed at the pump. Log the delivery with its own price instead.",
      });
    }
    const offNow = now.getTime() - pouredAt.getTime() > 60_000;
    // THE BLEND, NOT THE LAST DELIVERY (owner's diesel rule, 20 Nov 2026):
    //   10,000 L at ₦1,700 + 30,000 L at ₦1,800 = ₦71m / 40,000 L = ₦1,775.
    // Every pour is charged that, on direct cost and indirect cost alike.
    const blended = offNow ? await wacAt(row.fuelType, pouredAt) : Number((stock as any).wac ?? 0);
    /*
     * COST IS NOT PRICE (18 Nov 2026).
     *
     * The blend was written into `unitPrice`, and `unitPrice` is what the partner
     * is billed — so the company sold diesel at its own average and earned
     * nothing on it. A draw for an outside company is billed at the Transport
     * Manager's standing price and costs the tank's blend; a draw for our own
     * truck passes through at cost. Both are snapshotted, so the margin on a sale
     * is a fact about that sale instead of a guess made months later.
     */
    const costPrice = blended > 0 ? roundMoney(blended) : Number(prices[row.fuelType] ?? 0) || 0;
    if (costPrice <= 0) {
      return res.status(409).json({ error: 'The Transport Manager has not set the ' + row.fuelType + ' price per litre yet — the amount cannot be computed.' });
    }
    const outbound = String(row.requestedFor ?? '').trim();
    const external = String(row.source ?? '') === 'Walk-In Sale'
      || (!!outbound && !/^petroline$/i.test(outbound));
    const standing = Number(prices[row.fuelType] ?? 0) || 0;
    const unitPrice = external && standing > 0 ? roundMoney(standing) : costPrice;
    const by = String(req.body?.dispensedBy || '').trim() || req.user?.name || req.user?.email || 'Fuel desk';
    const paymentStatus = ['Paid', 'Unpaid', 'Credit'].includes(String(req.body?.paymentStatus || '').trim())
      ? String(req.body.paymentStatus).trim()
      : row.paymentStatus || 'Unpaid';
    const amount = Math.round(quantity * unitPrice * 100) / 100;
    const updated = await prisma.fuelRequest.update({
      where: { id: row.id },
      data: {
        quantity,
        unitPrice,
        // What those litres cost the tank — the other half of the margin.
        unitCost: costPrice,
        amount,
        status: 'Dispensed',
        dispensedBy: by,
        dispensedAt: pouredAt,
        paymentStatus,
        paymentRef: String(req.body?.paymentRef || '').trim() || row.paymentRef || null,
        // A desk that clears and draws in one motion still leaves the stamp.
        authorizedBy: row.authorizedBy || by + ' (at the pump)',
        authorizedAt: row.authorizedAt || now,
        note: String(req.body?.note || '').trim() || row.note || null,
      },
    });
    // THE TRUCK'S DISPATCH PAYS FOR ITS OWN DIESEL (owner word, 17 Nov 2026).
    // A draw tied to a head whose truck is on a load becomes a line on that
    // dispatch's cost sheet, so direct cost moves the moment the pump pours —
    // and only once per draw (the reference is the guard).
    try {
      if (row.tripId) {
        const trip: any = await prisma.trip.findUnique({
          where: { id: row.tripId },
          select: { id: true, directCosts: true },
        });
        if (trip) {
          const sheet: any =
            trip.directCosts && typeof trip.directCosts === 'object' ? { ...(trip.directCosts as any) } : {};
          const draws: any[] = Array.isArray(sheet.fuelDraws) ? [...sheet.fuelDraws] : [];
          if (!draws.some((d: any) => d && d.ref === row.reference)) {
            draws.push({
              ref: row.reference,
              fuelType: row.fuelType,
              litres: quantity,
              cost: amount,
              plate: row.plateNumber || '',
              at: pouredAt.toISOString(),
              by,
            });
            sheet.fuelDraws = draws;
            await prisma.trip.update({ where: { id: trip.id }, data: { directCosts: sheet } });
          }
        }
      }
    } catch {
      /* the disbursal stands even if the cost line cannot be written */
    }
    const after = await prisma.lubricantStock.update({
      where: { fuelType: row.fuelType },
      data: { quantity: { decrement: quantity } },
    });
    try {
      const unit = lubricantUnit(row.fuelType);
      await notify('Lubricant', 'Successful ' + row.fuelType.toLowerCase() + ' disbursal at the desk',
        quantity.toLocaleString() + ' ' + unit + ' of ' + row.fuelType + ' • ' + row.reference +
        ' • ₦' + amount.toLocaleString() + ' • dispensed by ' + by +
        (paymentStatus === 'Paid' ? ' (paid)' : ' (' + paymentStatus.toLowerCase() + ')') + '.',
        'success', 'Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager,Accounts',
        { module: 'Fuel & Lubricant', eventKey: 'fuel.dispensed', refId: row.id, refLabel: row.reference });
      if (after.quantity < after.minLevel) {
        await notify('Lubricant', row.fuelType + ' Inventory is running low',
          'Current Stock: ' + after.quantity.toLocaleString() + ' ' + unit + ' (minimum ' + after.minLevel.toLocaleString() + ')',
          'warning', 'Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.low_stock', refId: String(after.id), refLabel: row.fuelType, actionRoles: ['Transport Manager'] });
      }
      if (paymentStatus === 'Unpaid') {
        await notify('Lubricant', 'Payment pending — ' + row.reference,
          '₦' + amount.toLocaleString() + ' for ' + quantity.toLocaleString() + ' ' + unit + ' of ' + row.fuelType +
          ' (' + (row.requestedFor || row.requestedBy) + ') is still UNPAID. Collect it at the desk.',
          'warning', 'Lubricant,Lubricant Manager,Fleet Operations,Accounts,Transport Manager',
          { module: 'Fuel & Lubricant', eventKey: 'fuel.payment_pending', refId: row.id, refLabel: row.reference, actionRoles: ['Lubricant', 'Lubricant Manager'] });
      }
    } catch (_) { /* the disbursal stands even if an alert fails */ }
    res.status(201).json({ ...updated, unit: lubricantUnit(row.fuelType), stock: after });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * ONE feed for the mobile / recipient screen.
 *
 * The recipient's phone should not have to ask five endpoints which work is
 * his: this returns exactly what his ROLE must see — the desk's diesel queue,
 * the dispatch requests still awaiting a decision, the trucks waiting at the
 * pump, and his own raises with their current status. Every section is scoped
 * by role, so the same URL serves the diesel attendant, the Transport Manager,
 * the gate and a partner's own login.
 */
app.get('/api/worklist', authenticate, async (req: any, res) => {
  try {
    const me = String(req.user?.id || '');
    const myRoles: string[] = Array.from(new Set([
      String(req.user?.role || ''),
      ...(Array.isArray(req.user?.roles) ? req.user.roles : []),
    ].filter(Boolean))) as string[];
    const partner = isFuelPartner(req);
    const company = partner ? await partnerCompanyForUser(req.user.id, req.user.email, req.user.role) : null;
    const desk = mayWorkFuelDesk(req);
    const seesDispatch = !partner;

    const fuelWhere: any = partner
      ? { requestedFor: { equals: company || '\u0000', mode: 'insensitive' }, status: { in: ['Requested', 'Authorized', 'Dispensed'] } }
      : { status: { in: desk ? ['Requested', 'Authorized'] : ['Requested', 'Authorized'] } };

    const [fuel, mine, trips, pending] = await Promise.all([
      prisma.fuelRequest.findMany({ where: fuelWhere, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.fuelRequest.findMany({ where: { requestedById: me }, orderBy: { createdAt: 'desc' }, take: 25 }),
      seesDispatch
        ? prisma.trip.findMany({ where: { status: { in: ['Requested', 'Awaiting Approval'] } }, orderBy: { createdAt: 'desc' }, take: 100 })
        : prisma.trip.findMany({ where: { customer: { equals: company || '\u0000', mode: 'insensitive' } }, orderBy: { createdAt: 'desc' }, take: 25 }),
      desk ? lubricantPending(50) : Promise.resolve([] as any[]),
    ]);

    res.json({
      user: { id: me, name: req.user?.name || null, role: req.user?.role || null, roles: myRoles, partnerCompany: company || null },
      fuelRequests: fuel.map((r) => ({
        id: r.id, reference: r.reference, fuelType: r.fuelType, quantity: r.quantity,
        unit: lubricantUnit(r.fuelType), source: r.source, status: r.status,
        requestedBy: r.requestedBy, requestedFor: r.requestedFor, purpose: r.purpose,
        amount: r.amount, paymentStatus: r.paymentStatus, createdAt: r.createdAt,
        needs: r.status === 'Requested' ? 'Clear it at the desk' : 'Dispense at the pump',
      })),
      dispatchRequests: trips.map((t) => ({
        id: t.id, reference: dispatchRef(t.id), status: t.status, customer: t.customer,
        requestedTruckType: t.requestedTruckType, pickup: t.pickup, dropoff: t.dropoff,
        cargo: t.cargo, customerConsignee: t.customerConsignee, createdAt: t.createdAt,
        raisedOnBehalf: (t.directCosts as any)?.raisedOnBehalf || null,
      })),
      pumpQueue: pending.map(({ trip, request, gate }) => ({
        tripId: trip.id, reference: dispatchRef(trip.id), fuelType: request.fuelType,
        quantity: request.quantity, unit: lubricantUnit(request.fuelType), gate,
        truckReg: trip.truckReg, driverName: trip.driverName, dropoff: trip.dropoff,
      })),
      mine: mine.map((r) => ({
        id: r.id, reference: r.reference, status: r.status, fuelType: r.fuelType,
        quantity: r.quantity, unit: lubricantUnit(r.fuelType), source: r.source,
        dispensedBy: r.dispensedBy, dispensedAt: r.dispensedAt, createdAt: r.createdAt,
      })),
      counts: {
        fuelWaiting: fuel.filter((r) => r.status === 'Requested').length,
        fuelCleared: fuel.filter((r) => r.status === 'Authorized').length,
        dispatchWaiting: trips.filter((t) => ['Requested', 'Awaiting Approval'].includes(String(t.status))).length,
        pumpQueue: pending.length,
      },
      generatedAt: new Date().toISOString(),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// --- push notifications (server-patch-push-notifications) ---
// Every new notification is pushed to the phones of the people who can see it
// in their own feed (notificationScope + notDismissed — the bell's own rules),
// flagged "Action needed" for the roles that must act on it.
const PUSH_SEND_URL = 'https://exp.host/--/api/v2/push/send';
const PUSH_PRICE_ROLES = ['Transport Manager', 'Platform Admin', 'Accounts', 'Finance'];
const pushHttps: any = require('https');

app.post('/api/push-tokens', authenticate, async (req: any, res: any) => {
  const token = String(req.body?.token || '').trim();
  if (!/^Expo(nent)?PushToken\[[^\]]+\]$/.test(token)) {
    return res.status(400).json({ error: 'A valid Expo push token is required.' });
  }
  const platform = String(req.body?.platform || '').slice(0, 16) || null;
  await prisma.$executeRawUnsafe(
    'INSERT INTO "PushToken" ("token", "userId", "platform", "createdAt", "updatedAt") ' +
      "VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) " +
      'ON CONFLICT ("token") DO UPDATE SET "userId" = EXCLUDED."userId", "platform" = EXCLUDED."platform", ' +
      "\"updatedAt\" = (now() AT TIME ZONE 'UTC')",
    token,
    String(req.user.id),
    platform,
  );
  res.json({ ok: true });
});

// No sign-in needed: a phone that signed out with no signal removes its token
// later, and removing a token only stops pushes to that one phone.
app.delete('/api/push-tokens', async (req: any, res: any) => {
  const token = String(req.body?.token || '').trim();
  if (token) await prisma.$executeRawUnsafe('DELETE FROM "PushToken" WHERE "token" = $1', token);
  res.json({ ok: true });
});

function pushPost(payload: any): Promise<any> {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const request = pushHttps.request(
      PUSH_SEND_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (response: any) => {
        let text = '';
        response.on('data', (chunk: any) => {
          text += chunk;
        });
        response.on('end', () => {
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            resolve(null);
          }
        });
      },
    );
    request.on('error', () => resolve(null));
    request.setTimeout(15000, () => {
      request.destroy();
      resolve(null);
    });
    request.write(body);
    request.end();
  });
}

/** "75 litres • DIS-1 • \u20A6975 • dispensed by Musa" → no amount, for people who do not price fuel. */
function pushWithoutPrices(text: string): string {
  return text
    .replace(/\s*[\u2022\u00B7]\s*\u20A6\s?[\d,.]+/g, '')
    .replace(/\s*\u20A6\s?[\d,.]+/g, '')
    .trim();
}

let pushBusy = false;

async function pushNewNotifications() {
  if (pushBusy) return;
  pushBusy = true;
  try {
    // Claim what nobody has pushed yet — atomic, so two API processes never
    // both send one. Older than 30 minutes is news nobody wants buzzing now.
    const rows: any[] = await prisma.$queryRawUnsafe(
      'UPDATE "Notification" SET "pushedAt" = (now() AT TIME ZONE \'UTC\') WHERE "id" IN (' +
        'SELECT "id" FROM "Notification" WHERE "pushedAt" IS NULL ' +
        'AND "createdAt" > (now() AT TIME ZONE \'UTC\') - INTERVAL \'30 minutes\' ' +
        'ORDER BY "createdAt" ASC LIMIT 100 FOR UPDATE SKIP LOCKED) ' +
        'RETURNING "id", "title", "body", "module", "eventKey", "refId", "actionRoles"',
    );
    if (!rows.length) return;
    const holders: any[] = await prisma.$queryRawUnsafe('SELECT "token", "userId" FROM "PushToken"');
    if (!holders.length) return;
    const tokensOf = new Map<string, string[]>();
    for (const h of holders) {
      const key = String(h.userId);
      tokensOf.set(key, [...(tokensOf.get(key) || []), String(h.token)]);
    }
    const people = (await (prisma as any).user.findMany({ where: { status: 'Active' } })).filter((u: any) =>
      tokensOf.has(String(u.id)),
    );
    const ids = rows.map((r: any) => r.id);
    const messages: any[] = [];
    for (const u of people) {
      const roles: string[] = Array.from(
        new Set([u.role, ...String(u.roles || '').split(',').map((r: string) => r.trim()).filter(Boolean)]),
      );
      // Read exactly as this person would — their own feed's rules.
      const asReader: any = { user: { id: u.id, email: u.email, name: u.name, role: u.role, roles }, query: {}, params: {}, headers: {} };
      let visible: any[] = [];
      try {
        visible = await prisma.notification.findMany({
          where: { AND: [{ id: { in: ids } }, await notificationScope(asReader), notDismissed(asReader)] },
          select: { id: true },
        });
      } catch (e) {
        console.error('[push] could not read the feed of', u.id, e);
        continue;
      }
      const seesPrices = roles.some((r: string) => PUSH_PRICE_ROLES.includes(r));
      for (const v of visible) {
        const row = rows.find((r: any) => String(r.id) === String(v.id));
        if (!row) continue;
        const mustAct = (row.actionRoles || []).some((r: string) => roles.includes(r));
        const text = String(row.body || '');
        for (const to of tokensOf.get(String(u.id)) || []) {
          messages.push({
            to,
            title: mustAct ? 'Action needed: ' + row.title : row.title,
            body: (seesPrices ? text : pushWithoutPrices(text)).slice(0, 300),
            sound: 'default',
            priority: mustAct ? 'high' : 'default',
            channelId: mustAct ? 'action' : 'updates',
            data: {
              notificationId: String(row.id),
              userId: String(u.id),
              module: row.module || null,
              eventKey: row.eventKey || null,
              refId: row.refId || null,
              actionRequired: mustAct,
            },
          });
        }
      }
    }
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      const reply = await pushPost(chunk);
      const tickets: any[] = Array.isArray(reply?.data) ? reply.data : [];
      for (let k = 0; k < tickets.length; k += 1) {
        // The app was removed or the token replaced — stop sending to it.
        if (tickets[k]?.details?.error === 'DeviceNotRegistered') {
          await prisma.$executeRawUnsafe('DELETE FROM "PushToken" WHERE "token" = $1', chunk[k].to).catch(() => {});
        }
      }
    }
    if (messages.length) console.log('[push] sent', messages.length, 'for', rows.length, 'notification(s)');
  } catch (e) {
    console.error('[push] run failed', e);
  } finally {
    pushBusy = false;
  }
}

if (!(global as any).__fleetopsxPushTimer) {
  (global as any).__fleetopsxPushTimer = setInterval(() => {
    void pushNewNotifications();
  }, 10000);
}
// --- end push notifications ---

app.get('/api/notifications', authenticate, async (req: any, res) => {
  // Filters: ?module=Engineering · ?action=1 (only what needs a decision) ·
  // ?unread=1. Read state is per user, so the row is returned with THIS
  // caller's own reading state rather than the shared legacy flag.
  const notifModule = String(req.query?.module || '').trim();
  const notifAction = String(req.query?.action || '') === '1';
  const notifUnread = String(req.query?.unread || '') === '1';
  const where: any = { AND: [await notificationScope(req), notDismissed(req)] };
  if (notifModule) where.AND.push({ module: notifModule });
  if (notifAction) {
    // A reader's own queue: rows whose action roles include one of the DESK's
    // spellings. Exact role strings here meant the Engineering seat got 1 row
    // while its own head's queue held 37, and the store got 0 while 71 waited
    // (17 Nov 2026) — the same family fix the summary already uses.
    const askedRoles = seatedRoles(req);
    where.AND.push({ actionRoles: { hasSome: askedRoles } });
  }
  if (notifUnread) where.AND.push(unreadForUser(req));
  const notifRows = await prisma.notification.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    // A cap, not a guess: without ?limit this answered with EVERY notification
    // ever raised (3.9 MB for the Transport Manager). The bell, the badge poller
    // and the notifications page read the newest rows; 300 covers them and the
    // client can still ask for a specific window.
    take: req.query?.limit ? Math.min(Number(req.query.limit) || 50, 500) : 300,
  });
  const me = String(req.user?.id || '');
  const myRoles = seatedRoles(req);
  const readIds = new Set(
    notifRows
      .filter((row: any) => row.read || (row.readBy || []).includes(me))
      .map((row: any) => row.id),
  );
  // The oversight lane's list is its queue: a row is marked `open` only while
  // the record it names is still waiting (see openDecisionIds), so the bell can
  // show the same decisions its number counts and leave the history to the
  // centre.
  const decisionList = decisionSeat(req);
  const openDecisions = decisionList ? await openForSeat(req, notifRows) : new Set<string>();

  // ONE response. A second res.json() here sent the same list twice and threw
  // ERR_HTTP_HEADERS_SENT on every poll — the desk's bell polled this route, so
  // the error log filled with a crash that was never a crash. The richer body
  // (per-reader `read`, `actionRequired`, `actionRoles`) is the survivor.
  res.json(
    notifRows.map((row: any) => ({
      ...row,
      read: readIds.has(row.id),
      actionRequired: waitsOn(row, myRoles),
      ...(decisionList ? { open: openDecisions.has(row.id) } : {}),
      actionRoles: row.actionRoles || [],
      readBy: undefined,
    })),
  );
});

app.post('/api/notifications', authenticate, async (req, res) => {
  // Every row is filed under its module and marked as work or news, so a
  // caller that only knows its title and audience still produces a row the
  // Transport Manager can filter, sort and count.
  const filed = classifyNotification(req.body || {});
  /*
   * THE SAME RULE AS notify() — BECAUSE THIS IS THE ROUTE THAT BROKE IT
   * (18 Nov 2026). The fleet registry posts its asset-status rows from the
   * browser through this endpoint, so `notify()`'s dedupe never saw them: one
   * truck collected 45 "Asset Status Changed" rows for the same id, each with a
   * badge and a toast. A repeat inside the window returns the row that already
   * exists instead of minting another — a day's window for a STATE, two minutes
   * for everything else.
   */
  const postedKey = req.body?.eventKey ? String(req.body.eventKey) : null;
  const postedRef = req.body?.refId ? String(req.body.refId) : null;
  if (postedKey && postedRef) {
    const since = REPEATED_EVENT_KEYS.has(postedKey)
      ? startOfLagosDay()
      : new Date(Date.now() - 2 * 60 * 1000);
    const duplicate = await prisma.notification.findFirst({
      where: { eventKey: postedKey, refId: postedRef, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
    });
    if (duplicate) return res.json({ ...duplicate, duplicate: true });
  }
  res.json(
    await prisma.notification.create({
      data: {
        ...req.body,
        module: req.body?.module || filed.module,
        actionRequired: req.body?.actionRequired ?? filed.actionRequired,
        actionRoles: Array.isArray(req.body?.actionRoles) ? req.body.actionRoles : [],
        eventKey: req.body?.eventKey ?? null,
        refId: req.body?.refId ?? null,
        refLabel: req.body?.refLabel ?? null,
      },
    }),
  );
});
app.patch('/api/notifications/:id', authenticate, async (req: any, res) => {
  // Reading is recorded against the person who read it. The shared `read`
  // column is left alone so legacy rows keep their original meaning.
  const wantsRead = req.body?.read !== false;
  const row = await prisma.notification.findUnique({ where: { id: req.params.id } });
  if (!row) return res.status(404).json({ error: 'Notification not found' });
  const me = String(req.user?.id || '');
  const readBy = Array.from(new Set([...(row.readBy || []), ...(wantsRead ? [me] : [])]));
  const next = wantsRead ? readBy : readBy.filter((id) => id !== me);
  res.json(await prisma.notification.update({ where: { id: row.id }, data: { readBy: next } }));
});
// A notification is dismissed FOR ONE USER: shared rows (audience null, or a
// whole role) must never vanish from somebody else's center.
function notDismissed(req: any) {
  return { NOT: { dismissedBy: { has: String(req.user?.id || "") } } };
}

async function dismissForUser(req: any, where: any) {
  const rows = await prisma.notification.findMany({
    where: { AND: [where, await notificationScope(req), notDismissed(req)] },
    select: { id: true, dismissedBy: true },
  });
  const me = String(req.user?.id || "");
  for (const row of rows) {
    await prisma.notification.update({
      where: { id: row.id },
      data: { dismissedBy: [...(row.dismissedBy || []), me] },
    });
  }
  return rows.length;
}

app.delete('/api/notifications/:id', authenticate, async (req: any, res) => {
  const removed = await dismissForUser(req, { id: req.params.id });
  if (removed === 0) return res.status(404).json({ error: 'Notification not found' });
  res.json({ ok: true, removed });
});

/** Body: { ids?: string[], read?: boolean } — ids removes those, read clears the read ones. */
app.post('/api/notifications/clear', authenticate, async (req: any, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : null;
  const where = ids ? { id: { in: ids } } : req.body?.read === true ? { read: true } : {};
  const removed = await dismissForUser(req, where);
  res.json({ ok: true, removed });
});

app.post('/api/notifications/mark-all-read', authenticate, async (req: any, res) => {
  // Optionally narrowed to one module — "I have read what Engineering sent".
  const markModule = String(req.body?.module || '').trim();
  const me = String(req.user?.id || '');
  const where: any = { AND: [await notificationScope(req), notDismissed(req), { NOT: { readBy: { has: me } } }] };
  if (markModule) where.AND.push({ module: markModule });
  /**
   * ONE STATEMENT, NOT ONE ROUND TRIP PER ROW (18 Nov 2026).
   *
   * The Transport Manager's centre holds thousands of unread rows, and this used
   * to update them one at a time — the button looked like it did nothing and the
   * request timed out before it finished. "Mark all as read" is a bulk read; it
   * is now a single append of this user's id to `readBy`, which is still theirs
   * alone (colleagues' arrays are untouched).
   */
  const ids = await prisma.notification.findMany({ where, select: { id: true } });
  const marked = ids.length;
  const CHUNK = 2000;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const list = ids.slice(i, i + CHUNK).map((r) => r.id).join(',');
    await prisma.$executeRaw`
      UPDATE "Notification"
         SET "readBy" = array_append(COALESCE("readBy", ARRAY[]::text[]), ${me})
       WHERE id = ANY(string_to_array(${list}, ','))
         AND NOT (${me} = ANY(COALESCE("readBy", ARRAY[]::text[])))`;
  }
  res.json({ ok: true, marked });
});

// --- MESSAGES / CONVERSATIONS (enterprise chat) ---
// The contextual communication layer: one thread per dispatch (created lazily
// and idempotently), PLUS direct messages and department groups between staff.
// Per-user read receipts, message reactions, recall/edit, presence and typing
// signals live here too, so every department's Messages nav points at the same
// truth.
const CHAT_THREAD_STATUSES = [
  'Scheduled',
  'Loaded',
  'En Route',
  'Offloading',
  'Returning',
  'Delayed',
  'Completed',
];

/** The company a partner user belongs to — the key that scopes what they may read. */
async function partnerCompanyOf(req: any): Promise<string> {
  try {
    const u = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { partnerCompanyName: true, email: true, role: true },
    });
    return (
      u?.partnerCompanyName?.trim() ||
      partnerCompanyFromEmailFallback(u?.email || '', u?.role || '') ||
      ''
    ).trim();
  } catch {
    return '';
  }
}

function isPartnerRequest(req: any): boolean {
  return req.user?.role === 'Customer Portals (External)';
}

/**
 * LANGUAGE POLICY — enterprise chat is on the record with partners watching.
 * Profanity, abuse and "go to hell" style attacks are refused at the door and
 * anything that slipped through an older client is purged.
 */
const BANNED_LANGUAGE =
  /\b(fuck|fucking|motherfuck|shit|bitch|bastard|asshole|arsehole|dickhead|cunt|nigga|nigger|retard|go\s*to\s*hell|hell\s+bro|fuck\s+you)\b/i;
function messageRejectedByPolicy(body: string): string | null {
  return BANNED_LANGUAGE.test(body)
    ? 'Blocked by the language policy — this thread is on the record. Keep it professional.'
    : null;
}

/** First name from a full name or email — used in notification copy. */
function firstName(name: string): string {
  const n = String(name || '').trim();
  if (!n) return 'A colleague';
  if (n.includes('@')) return n.split('@')[0] || 'A colleague';
  return n.split(/\s+/)[0] || n;
}
/**
 * EMPTY THREADS are noise, not future: a conversation does not exist until
 * somebody writes in it. Trip threads, DMs and groups alike stay out of the
 * sidebar while they have zero messages — the moment a first message lands
 * (and only then) the thread becomes a chat. Nothing is ever deleted.
 */
function isEmptyThread(c: any): boolean {
  const raw = Array.isArray(c?.messages) ? c.messages : [];
  return raw.length === 0;
}

/**
 * Every dispatched trip gets exactly one thread, created the first time anyone
 * opens Messages. Idempotent: a trip already carrying a conversation is skipped,
 * so history and existing messages are never touched.
 */
/**
 * NOTHING IS PRE-CREATED ANY MORE (17 Nov 2026).
 *
 * A dispatch used to get one conversation stuffed with every seat by name —
 * Transport Manager, Fleet Operations, Tracking, Security, Partner — and every
 * staff account could read and write in it. That is a room, not a chat: the
 * Tracking desk and the Procurement desk ended up on the same page and the
 * Transport Manager watched both. Threads now open per PERSON on first visit
 * (myDispatchThread), so there is nothing to create ahead of the first word.
 */
async function ensureDispatchThreads() {
  return;
}

/** Is this user one of the accounts in the thread? */
function isThreadMember(convo: any, userId: string) {
  const ids: string[] = Array.isArray(convo?.memberIds) ? convo.memberIds.map(String) : [];
  return Boolean(userId) && ids.includes(userId);
}

/** The active partner-portal accounts behind a company name. */
async function partnerUserIdsForCompany(company: string): Promise<string[]> {
  const wanted = String(company || '').trim().toLowerCase();
  if (!wanted) return [];
  const rows = await prisma.user.findMany({
    where: { status: 'Active', role: 'Customer Portals (External)' },
    select: { id: true, partnerCompanyName: true, email: true, role: true },
  });
  return rows
    .filter((u: any) => {
      const own = String(
        u.partnerCompanyName || partnerCompanyFromEmailFallback(u.email, u.role) || '',
      )
        .trim()
        .toLowerCase();
      return Boolean(own) && (own === wanted || samePartnerCompany(own, wanted));
    })
    .map((u: any) => String(u.id));
}

/**
 * MY conversation on a dispatch — the account that opened it, and the partner's
 * own portal accounts. Found when it exists, created on first visit.
 */
async function myDispatchThread(tripId: string, user: any) {
  const uid = String(user?.id || '');
  const threads = await prisma.conversation.findMany({ where: { tripId } });
  const mine = threads.find((c: any) => isThreadMember(c, uid));
  if (mine) return mine;
  const trip: any = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { customer: true, truckReg: true, driverName: true, dropoff: true },
  });
  const partnerIds = await partnerUserIdsForCompany(String(trip?.customer || ''));
  return prisma.conversation.create({
    data: {
      kind: 'trip',
      name: (trip?.customer || 'Petroline') + ' · ' + (trip?.dropoff || 'Dispatch'),
      subtitle: [trip?.truckReg, trip?.driverName]
        .filter((v: any) => v && String(v).trim() && v !== 'Unassigned')
        .join(' · '),
      tripId,
      participants: [user?.role || 'Ops', 'Partner'],
      memberIds: Array.from(new Set([uid, ...partnerIds])),
      messages: [],
      unread: 0,
      lastAt: '',
    },
  });
}

/** How far THIS user has read in each conversation (0 = never opened). */
async function readMapFor(userId: string, conversationIds: string[]) {
  const map = new Map<string, number>();
  if (!conversationIds.length) return map;
  const rows = await prisma.conversationRead.findMany({
    where: { userId, conversationId: { in: conversationIds } },
  });
  for (const r of rows) map.set(r.conversationId, new Date(r.lastReadAt as any).getTime());
  return map;
}

function messageTime(m: any): number {
  const raw = m?.at || m?.time;
  const t = raw ? new Date(raw).getTime() : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
}

/**
 * May this viewer READ this conversation?
 *
 * P2P (17 Nov 2026): a thread belongs to the accounts IN it. A dispatch thread
 * is no longer the dispatch's public room, so "same partner company" is not
 * access — being one of the two people is. The workshop's truck file stays the
 * department's own, and its send gate checks the roles.
 */
async function canAccessConversation(req: any, convo: any): Promise<boolean> {
  const uid = String(req.user?.id || '');
  if (!isPartnerRequest(req) && convo?.kind === 'maintenance') return true;
  return isThreadMember(convo, uid);
}

/** Self-visible chat participants of the STAFF directory (partners excluded). */
async function chatDirectory() {
  const rows = await prisma.user.findMany({
    where: { status: 'Active', role: { not: 'Customer Portals (External)' } },
    select: { id: true, name: true, email: true, role: true, roles: true, phone: true },
    orderBy: { name: 'asc' },
  });
  return rows.map((u: any) => {
    const extra = String(u.roles || '').split(',').map((r: string) => r.trim()).filter(Boolean);
    const roles = Array.from(new Set([u.role, ...extra])).filter(Boolean);
    const initials = String(u.name || '?').split(' ').map((p: string) => p[0]).join('').slice(0, 2).toUpperCase();
    return { id: u.id, name: u.name, email: u.email, role: u.role, roles, phone: u.phone || '', initials };
  });
}

/** Staff user IDs allowed into a DM/group thread (the caller plus the picked members). */
async function chatMemberIds(memberIds: any[]): Promise<string[]> {
  const wanted = (Array.isArray(memberIds) ? memberIds : []).map((v: any) => String(v)).filter(Boolean);
  if (!wanted.length) return [];
  const rows = await prisma.user.findMany({
    where: { id: { in: wanted }, role: { not: 'Customer Portals (External)' } },
    select: { id: true },
  });
  return rows.map((r: any) => r.id);
}

/**
 * One conversation, as THIS reader should see it: self-flagged bubbles, unread
 * derived from their own read position, reactions and recall/edit carried on
 * each message.
 */
function serializeConversation(c: any, viewerId: string, readAt: number) {
  const raw = Array.isArray(c.messages)
    ? c.messages
    : [];
  let unread = 0;
  const messages = raw.map((m: any) => {
    const at = m.at || m.time || '';
    const mine = Boolean(m.authorId) && m.authorId === viewerId;
    if (!mine && messageTime(m) > readAt) unread += 1;
    return {
      id: m.id,
      author: m.author || 'Unknown',
      authorId: m.authorId || null,
      role: m.role || 'Ops',
      // Live policy sweep: anything abusive that predates the filter is
      // silenced here too — the record keeps its shape, the words are gone.
      body: m.recalled ? '' : messageRejectedByPolicy(String(m.body || '')) ? '' : String(m.body || ''),
      at,
      time: at,
      self: mine,
      reactions: Array.isArray(m.reactions) ? m.reactions : [],
      editedAt: m.editedAt || null,
      recalled: Boolean(m.recalled),
    };
  });
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    subtitle: c.subtitle,
    tripId: c.tripId || null,
    participants: Array.isArray(c.participants) ? c.participants : [],
    memberIds: Array.isArray(c.memberIds) ? c.memberIds : [],
    lastAt: c.lastAt || (messages.length ? messages[messages.length - 1].at : ''),
    unread,
    messages,
  };
}

/**
 * ONE WRITE AT A TIME PER THREAD (17 Nov 2026).
 *
 * A thread's messages live in a single JSON column and every send was a
 * read-modify-write of it: two desks typing at once both read the same list,
 * both appended their own line, and the slower save erased the other's words.
 * Measured on the live desk — six quick messages delivered two, and a thread
 * with two people typing lost half of a nine-message burst.
 *
 * Every mutation of the list (send, edit, recall, react) now takes a row lock
 * on the conversation first, so concurrent writes queue up and every word
 * lands, in the order it was typed.
 */
async function withConversationLock<T>(conversationId: string, work: (tx: any) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx: any) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversationId}))`;
    return work(tx);
  });
}

/** Shared helper: the sender of a message becomes its first reader. */
async function markSelfRead(userId: string, conversationId: string, at: Date) {
  await prisma.conversationRead.upsert({
    where: { userId_conversationId: { userId, conversationId } },
    update: { lastReadAt: at },
    create: { userId, conversationId, lastReadAt: at },
  });
}

app.get('/api/conversations', authenticate, async (req: any, res) => {
  try {
    await ensureDispatchThreads();
    const all = await prisma.conversation.findMany({ orderBy: { updatedAt: 'desc' } });
    // A chat exists from its first message on — empty threads are invisible
    // to every reader (they reappear the instant somebody writes in them).
    // A TRUCK's maintenance thread is the exception: Engineering opens it to
    // ask about that truck, so it must be there before the first word.
    const audible = all.filter((c: any) => c.kind === 'maintenance' || !isEmptyThread(c));
    let visible = audible;
    if (isPartnerRequest(req)) {
      const company = await partnerCompanyOf(req);
      const companyKey = company.toLowerCase();
      const uid = String(req.user.id);
      const tripIds = audible.filter((c: any) => c.tripId).map((c: any) => c.tripId);
      const trips = tripIds.length
        ? await prisma.trip.findMany({
            where: { id: { in: tripIds } },
            select: { id: true, customer: true },
          })
        : [];
      const mine = new Set(
        trips.filter((t: any) => samePartnerCompany(t.customer, company)).map((t: any) => t.id),
      );
      // Partners see the threads they are IN — their own dispatch chats with a
      // named person, and the company chat staff opened with them. Being of the
      // same company is no longer access to somebody else's conversation.
      visible = audible.filter((c: any) => isThreadMember(c, uid));
      void companyKey;
      void mine;
    } else {
      // Staff see the threads they are IN — their own dispatch chats, their
      // DMs and groups — plus the workshop's truck files, which stay the
      // department's because a repair is argued by the whole workshop.
      const uid = String(req.user.id);
      visible = audible.filter(
        (c: any) => c.kind === 'maintenance' || isThreadMember(c, uid),
      );
    }
    const read = await readMapFor(req.user.id, visible.map((c: any) => c.id));
    /**
     * NAME THE PERSON, NOT THE ROOM (17 Nov 2026).
     *
     * A partner holds one thread per staff account now, so two dispatch rows
     * both called "Saba Steel · PH" would be the same confusion in the other
     * direction. The partner reads who is talking to them; staff keep the
     * partner's name, because that is who they are writing to.
     */
    const partnerView = isPartnerRequest(req);
    const viewersName = new Map<string, { name: string; role: string }>();
    if (partnerView) {
      const uid = String(req.user.id);
      const others = new Set<string>();
      for (const c of visible) {
        for (const id of (Array.isArray(c.memberIds) ? c.memberIds : []).map(String)) {
          if (id && id !== uid) others.add(id);
        }
      }
      if (others.size) {
        const rows = await prisma.user.findMany({
          where: { id: { in: Array.from(others) } },
          select: { id: true, name: true, role: true },
        });
        for (const u of rows) {
          if (u.role !== 'Customer Portals (External)') {
            viewersName.set(u.id, { name: u.name, role: u.role });
          }
        }
      }
    }
    res.json(
      visible.map((c: any) => {
        const payload = serializeConversation(c, req.user.id, read.get(c.id) || 0);
        if (partnerView && viewersName.size) {
          const uid = String(req.user.id);
          const other = (Array.isArray(c.memberIds) ? c.memberIds : [])
            .map(String)
            .find((id: string) => id !== uid && viewersName.has(id));
          if (other) {
            const who = viewersName.get(other)!;
            payload.name = who.name;
            payload.subtitle = [who.role, payload.subtitle].filter(Boolean).join(' · ');
          }
        }
        return payload;
      }),
    );
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/** Sidebar badge: how many messages are waiting for THIS user. */
app.get('/api/conversations/unread', authenticate, async (req: any, res) => {
  try {
    await ensureDispatchThreads();
    const all = await prisma.conversation.findMany();
    const audible = all.filter((c: any) => !isEmptyThread(c));
    let visible = audible;
    if (isPartnerRequest(req)) {
      const company = await partnerCompanyOf(req);
      const uid = String(req.user.id);
      const tripIds = audible.filter((c: any) => c.tripId).map((c: any) => c.tripId);
      const trips = tripIds.length
        ? await prisma.trip.findMany({
            where: { id: { in: tripIds } },
            select: { id: true, customer: true },
          })
        : [];
      const mine = new Set(
        trips.filter((t: any) => samePartnerCompany(t.customer, company)).map((t: any) => t.id),
      );
      // Same rule as the list: only the threads this account is in.
      visible = audible.filter((c: any) => isThreadMember(c, uid));
      void mine;
    } else {
      const uid = String(req.user.id);
      visible = audible.filter(
        (c: any) => c.kind === 'maintenance' || isThreadMember(c, uid),
      );
    }
    const read = await readMapFor(req.user.id, visible.map((c: any) => c.id));
      let count = 0;
    for (const c of visible) {
      const raw = Array.isArray(c.messages) ? c.messages : [];
      const readAt = read.get(c.id) || 0;
      for (const m of raw) {
        if (m.authorId === req.user.id) continue;
        if (m.recalled) continue;
        if (messageTime(m) > readAt) count += 1;
      }
    }
    res.json({ count });
  } catch {
    res.json({ count: 0 });
  }
});

/**
 * START A NEW CONVERSATION — direct message or department group.
 *
 * The Transport Manager picks colleagues from the staff directory; a DM to one
 * person reuses the thread that already exists between the two (never a second
 * inbox for the same pair). Groups carry every picked member. Only staff can
 * create these; partners stay on their dispatch threads.
 */
app.post('/api/conversations', authenticate, async (req: any, res) => {
  try {
    if (isPartnerRequest(req)) {
      return res.status(403).json({ error: 'Partners chat on their dispatch threads only' });
    }
    const kind = ['direct', 'group', 'partner'].includes(String(req.body?.kind))
      ? String(req.body.kind)
      : 'direct';
    // PARTNER CHAT — pick a partner company; a thread opens with every staff
    // contact behind that partner's portal as members (the partner accounts
    // see it on their own sidebar once the first message lands).
    if (kind === 'partner') {
      const companyKey = String(req.body?.partnerName || req.body?.partnerId || '').trim().toLowerCase();
      if (!companyKey) return res.status(400).json({ error: 'Name the partner company' });
      const partnerUsers = await prisma.user.findMany({
        where: { status: 'Active', role: 'Customer Portals (External)' },
        select: { id: true, partnerCompanyName: true, email: true, role: true },
      });
      const memberIds = partnerUsers
        .filter((u) => {
          const company = String(u.partnerCompanyName || partnerCompanyFromEmailFallback(u.email, u.role) || '').trim().toLowerCase();
          return company === companyKey;
        })
        .map((u) => u.id);
      if (!memberIds.length) {
        return res.status(400).json({ error: 'That partner has no active portal account to chat with yet' });
      }
      // Reuse the existing partner-company thread (one thread per partner).
      const allPartnerThreads = await prisma.conversation.findMany({ where: { kind: 'partner', tripId: null } });
      for (const c of allPartnerThreads) {
        const ids = Array.isArray(c.memberIds) ? c.memberIds.map(String) : [];
        if (memberIds.every((m) => ids.includes(m))) {
          const read = await readMapFor(req.user.id, [c.id]);
          return res.json(serializeConversation(c, req.user.id, read.get(c.id) || 0));
        }
      }
      const companyDisplay = String(req.body?.partnerName || req.body?.partnerId || '').trim();
      const created = await prisma.conversation.create({
        data: {
          kind: 'partner',
          name: companyDisplay,
          subtitle: 'Partner chat',
          tripId: null,
          participants: ['Partner', req.user?.role || 'Ops'],
          memberIds: Array.from(new Set([String(req.user.id), ...memberIds])),
          messages: [],
          unread: 0,
          lastAt: '',
        },
      });
      return res.json(serializeConversation(created, req.user.id, 0));
    }
    // DISPATCH CHAT — open the dispatch thread directly (it already exists);
    // reusing means there is never a second thread for one dispatch.
    if (String(req.body?.tripId || '').trim()) {
      // ONE THREAD PER PERSON. Opening a dispatch gives the caller their OWN
      // conversation with the partner — never somebody else's page.
      const tripId = String(req.body.tripId).trim();
      const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { id: true } });
      if (!trip) return res.status(404).json({ error: 'That dispatch does not exist' });
      const mineThread = await myDispatchThread(tripId, req.user);
      const read = await readMapFor(req.user.id, [mineThread.id]);
      return res.json(serializeConversation(mineThread, req.user.id, read.get(mineThread.id) || 0));
    }
    const members = await chatMemberIds(req.body?.memberIds);
    const me = String(req.user.id);
    const allMembers = Array.from(new Set([me, ...members]));

    if (kind === 'direct') {
      const other = allMembers.filter((id) => id !== me);
      if (other.length !== 1) {
        return res.status(400).json({ error: 'A direct message needs exactly one colleague' });
      }
      // Reuse the DM thread that already exists between this exact pair.
      const existing = await prisma.conversation.findFirst({
        where: { kind: 'direct', tripId: null },
      });
      for (const c of (await prisma.conversation.findMany({ where: { kind: 'direct', tripId: null } }))) {
        const ids = Array.isArray(c.memberIds) ? c.memberIds.map(String) : [];
        if (ids.length === 2 && ids.includes(me) && ids.includes(other[0]!)) {
          const read = await readMapFor(me, [c.id]);
          return res.json(serializeConversation(c, me, read.get(c.id) || 0));
        }
      }
    }

    const name = String(req.body?.name || '').trim();
    if (kind === 'group' && !name) {
      return res.status(400).json({ error: 'A group needs a name' });
    }

    const convo = await prisma.conversation.create({
      data: {
        kind,
        name: name || 'Direct message',
        subtitle: kind === 'group' ? `${allMembers.length} members` : '',
        tripId: null,
        participants: [req.user?.role || 'Ops'],
        memberIds: allMembers,
        messages: [],
        unread: 0,
        lastAt: '',
      },
    });
    res.json(serializeConversation(convo, me, 0));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * SEND — into any thread the caller may write to. Trip threads are open to all
 * staff (that is the dispatch's room); DMs and groups only to their members.
 */
app.post('/api/conversations/:id/messages', authenticate, async (req: any, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessConversation(req, convo))) {
      return res.status(403).json({ error: 'This conversation belongs to another company' });
    }
    const isStaff = !isPartnerRequest(req);
    // P2P: only the people in a thread write in it — a dispatch thread is two
    // accounts' conversation now, not the dispatch's room.
    if (convo.kind !== 'maintenance') {
      const uid = String(req.user.id);
      if (!isThreadMember(convo, uid)) {
        return res.status(403).json({ error: 'You are not part of this conversation' });
      }
    }
    // A TRUCK'S THREAD IS THE DEPARTMENT'S, NOT THE COMPANY'S. "Open to the
    // whole Engineering department" was implemented as "any signed-in staff
    // member", so a gate guard could post into a repair argument between the
    // workshop and the Transport Manager. Same seats the log opens it for.
    if (isStaff && convo.kind === 'maintenance') {
      const ENGINEERING_THREAD_ROLES = ['Engineering', 'Engineering & Maintenance', 'Engineering and Maintenance', 'Head of Engineering', 'Engineering Manager', 'Transport Manager', 'Platform Admin', 'Fleet Field Ops', 'Fleet Field Operations'];
      if (!heldRoles(req).some((r) => ENGINEERING_THREAD_ROLES.includes(r))) {
        return res.status(403).json({ error: "A truck's thread belongs to the Engineering department" });
      }
    }
    const body = String(req.body?.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Message body is required' });
    // Language policy: refuse abuse before it can ever reach the thread.
    const rejected = messageRejectedByPolicy(body);
    if (rejected) return res.status(400).json({ error: rejected });
    // Append under the thread's lock: the list is re-read inside the lock, so a
    // message written a millisecond earlier cannot be overwritten by this one.
    const at = new Date().toISOString();
    const updated = await withConversationLock(convo.id, async (tx) => {
      const fresh = await tx.conversation.findUnique({ where: { id: convo.id } });
      const messages = Array.isArray(fresh?.messages) ? [...(fresh!.messages as any[])] : [];
      messages.push({
        id: 'm' + (messages.length + 1) + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
        author: req.user?.name || req.user?.email || 'Unknown',
        authorId: req.user?.id || null,
        role: isPartnerRequest(req) ? 'Partner' : req.user?.role || 'Ops',
        body,
        at,
        reactions: [],
      });
      return tx.conversation.update({
        where: { id: convo.id },
        data: { messages, lastAt: at },
      });
    });
    // The sender has by definition read their own thread up to this message.
    await markSelfRead(req.user.id, convo.id, new Date(at));
    // NOTIFY — everyone else in the thread learns work came in. Trip threads
    // reach staff through the role audience (that is how every dispatch alert
    // already travels); DMs and groups file a member-targeted row:
    // `dismissedBy` carries user ids, so the feed is scoped per person.
    // Best-effort: the message has already delivered either way.
    void (async () => {
      try {
        if (convo.tripId) {
          await notify(
            'Messages',
            'New Message in Dispatch Thread',
            `${req.user?.name || 'A colleague'} wrote in ${convo.name || 'the dispatch thread'}: "${body.slice(0, 90)}"`,
            'info',
            'Transport Manager,Fleet Operations,Tracking,Security,Lubricant,Engineering,Parts & Store,Accounts,HR,Driver,Fleet Field Ops,Head of Engineering',
            { module: 'Fleet Operations', eventKey: `chat.msg.${convo.id}`, refId: convo.tripId, refLabel: convo.name },
          );
        } else {
          const memberIds: string[] = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
          const others = memberIds.filter((id: string) => id !== String(req.user.id));
          if (!others.length) return;
          // `audience` accepts real user ids too (the reader filter matches
          // against the whole comma list), so each member gets one row and
          // nobody outside the thread does.
          const sender = firstName(String(req.user?.name || req.user?.email || 'A colleague'));
          await notify(
            'Messages',
            convo.kind === 'group' ? `${sender} in ${convo.name}` : `New message from ${sender}`,
            body.slice(0, 90),
            'info',
            others.join(','),
            { module: 'Fleet Operations', eventKey: `chat.msg.${convo.id}`, refId: convo.id, refLabel: convo.name },
          );
        }
      } catch {
        /* notification is best-effort; the message itself already delivered */
      }
    })();
    res.json(serializeConversation(updated, req.user.id, new Date(at).getTime()));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * EDIT or RECALL a message — the author's own words, their own correction.
 * A recalled message keeps its slot in the thread (so replies still make sense)
 * but its body is replaced by a recall marker and stops counting as unread.
 */
app.patch('/api/conversations/:id/messages/:messageId', authenticate, async (req: any, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessConversation(req, convo))) {
      return res.status(403).json({ error: 'This conversation belongs to another company' });
    }
    let failure: any = null;
    const updated = await withConversationLock(convo.id, async (tx) => {
      const fresh = await tx.conversation.findUnique({ where: { id: convo.id } });
      const messages = Array.isArray(fresh?.messages) ? [...(fresh!.messages as any[])] : [];
      const idx = messages.findIndex((m: any) => m.id === req.params.messageId);
      if (idx === -1) {
        failure = { code: 404, error: 'Message not found' };
        return null;
      }
      const m = messages[idx]!;
      if (String(m.authorId || '') !== String(req.user.id)) {
        failure = { code: 403, error: 'You can only change your own messages' };
        return null;
      }
      if (req.body?.recall) {
        m.recalled = true;
        m.body = '';
        delete m.editedAt;
      } else {
        const next = String(req.body?.body || '').trim();
        if (!next) {
          failure = { code: 400, error: 'Message body is required' };
          return null;
        }
        m.body = next;
        m.editedAt = new Date().toISOString();
      }
      messages[idx] = m;
      return tx.conversation.update({
        where: { id: convo.id },
        data: { messages },
      });
    });
    if (failure) return res.status(failure.code).json({ error: failure.error });
    res.json(serializeConversation(updated, req.user.id, Date.now()));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * REACT to a message — one emoji per person, toggled by re-sending it. Any
 * reader of the thread may react; the reaction is stamped with their name so
 * the bubble can say who felt what.
 */
app.post('/api/conversations/:id/messages/:messageId/reactions', authenticate, async (req: any, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessConversation(req, convo))) {
      return res.status(403).json({ error: 'This conversation belongs to another company' });
    }
    const emoji = String(req.body?.emoji || '').trim();
    if (!emoji) return res.status(400).json({ error: 'Emoji is required' });
    const me = String(req.user.id);
    let failure: any = null;
    const updated = await withConversationLock(convo.id, async (tx) => {
      const fresh = await tx.conversation.findUnique({ where: { id: convo.id } });
      const messages = Array.isArray(fresh?.messages) ? [...(fresh!.messages as any[])] : [];
      const idx = messages.findIndex((m: any) => m.id === req.params.messageId);
      if (idx === -1) {
        failure = { code: 404, error: 'Message not found' };
        return null;
      }
      if (messages[idx]!.recalled) {
        failure = { code: 400, error: 'Message was recalled' };
        return null;
      }
      const m = messages[idx]!;
      const reactions: any[] = Array.isArray(m.reactions) ? [...m.reactions] : [];
      const existingIdx = reactions.findIndex(
        (r: any) => String(r.userId) === me && r.emoji === emoji,
      );
      if (existingIdx !== -1) {
        reactions.splice(existingIdx, 1); // toggle off
      } else {
        // One emoji per person: replace any other reaction they had on this message.
        const mineIdx = reactions.findIndex((r: any) => String(r.userId) === me);
        if (mineIdx !== -1) reactions.splice(mineIdx, 1);
        reactions.push({ emoji, userId: me, name: req.user?.name || 'Unknown' });
      }
      m.reactions = reactions;
      messages[idx] = m;
      return tx.conversation.update({
        where: { id: convo.id },
        data: { messages },
      });
    });
    if (failure) return res.status(failure.code).json({ error: failure.error });
    res.json(serializeConversation(updated, req.user.id, Date.now()));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/** Mark read up to now (opening the thread). */
app.patch('/api/conversations/:id', authenticate, async (req: any, res) => {
  const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
  if (!convo) return res.status(404).json({ error: 'Not found' });
  if (!(await canAccessConversation(req, convo))) {
    return res.status(403).json({ error: 'This conversation belongs to another company' });
  }
  const raw = Array.isArray(convo.messages) ? (convo.messages as any[]) : [];
  const latest = raw.reduce((max: number, m: any) => Math.max(max, messageTime(m)), 0);
  const readAt = latest ? new Date(latest) : new Date();
  await prisma.conversationRead.upsert({
    where: { userId_conversationId: { userId: req.user.id, conversationId: convo.id } },
    update: { lastReadAt: readAt },
    create: { userId: req.user.id, conversationId: convo.id, lastReadAt: readAt },
  });
  res.json({ ok: true });
});

/**
 * GROUP MEMBERSHIP — view, add and remove the people in a DM/group thread.
 * Only existing members may change the roster. Removing someone never deletes
 * history: their past messages stay, they just stop receiving new ones (and
 * the thread leaves their list).
 */
app.get('/api/conversations/:id/members', authenticate, async (req: any, res) => {
  const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
  if (!convo) return res.status(404).json({ error: 'Not found' });
  if (!(await canAccessConversation(req, convo))) {
    return res.status(403).json({ error: 'This conversation belongs to another company' });
  }
  const ids: string[] = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
  const rows = ids.length
    ? await prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, email: true, role: true, roles: true, lastSeen: true },
      })
    : [];
  res.json(rows.map((u: any) => {
    const extra = String(u.roles || '').split(',').map((r: string) => r.trim()).filter(Boolean);
    return {
      id: u.id,
      name: u.name,
      role: u.role,
      initials: String(u.name || '?').split(' ').map((p: string) => p[0]).join('').slice(0, 2).toUpperCase(),
      online: u.lastSeen ? Date.now() - new Date(u.lastSeen as any).getTime() < 90_000 : false,
    };
  }));
});

app.post('/api/conversations/:id/members', authenticate, async (req: any, res) => {
  try {
    if (isPartnerRequest(req)) return res.status(403).json({ error: 'Partners do not manage group rosters' });
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: 'Not found' });
    if (convo.tripId) return res.status(400).json({ error: 'A dispatch thread carries its own participants' });
    const ids: string[] = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
    if (!ids.includes(String(req.user.id))) {
      return res.status(403).json({ error: 'Only members of this conversation can add people' });
    }
    const additions = await chatMemberIds(Array.isArray(req.body?.memberIds) ? req.body.memberIds : [req.body?.memberId].filter(Boolean));
    if (!additions.length) return res.status(400).json({ error: 'Name the colleagues to add' });
    const next = Array.from(new Set([...ids, ...additions]));
    const updated = await prisma.conversation.update({
      where: { id: convo.id },
      data: { memberIds: next, subtitle: `${next.length} members` },
    });
    const read = await readMapFor(req.user.id, [convo.id]);
    res.json(serializeConversation(updated, req.user.id, read.get(convo.id) || 0));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/conversations/:id/members/:memberId', authenticate, async (req: any, res) => {
  try {
    if (isPartnerRequest(req)) return res.status(403).json({ error: 'Partners do not manage group rosters' });
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: 'Not found' });
    if (convo.tripId) return res.status(400).json({ error: 'A dispatch thread carries its own participants' });
    const ids: string[] = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
    if (!ids.includes(String(req.user.id))) {
      return res.status(403).json({ error: 'Only members of this conversation can remove people' });
    }
    if (req.params.memberId === String(req.user.id)) {
      return res.status(400).json({ error: 'Leaving a group is not available yet — ask another member to remove you' });
    }
    const next = ids.filter((id: string) => id !== req.params.memberId);
    if (next.length === ids.length) return res.status(404).json({ error: 'That person is not in this group' });
    if (convo.kind === 'direct' && next.length < 2) {
      return res.status(400).json({ error: 'A direct message keeps its two people' });
    }
    const updated = await prisma.conversation.update({
      where: { id: convo.id },
      data: { memberIds: next, subtitle: convo.kind === 'group' ? `${next.length} members` : convo.subtitle },
    });
    const read = await readMapFor(req.user.id, [convo.id]);
    res.json(serializeConversation(updated, req.user.id, read.get(convo.id) || 0));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * READ RECEIPTS — who has SEEN this thread up to when. Returns one entry per
 * member with the time they last read through; the client stamps the check
 * marks under my messages accordingly (seen when the LAST other member's
 * read position passes the message's time).
 */
app.get('/api/conversations/:id/receipts', authenticate, async (req: any, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessConversation(req, convo))) {
      return res.status(403).json({ error: 'This conversation belongs to another company' });
    }
    const ids: string[] = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
    const participants: string[] = convo.tripId || !ids.length
      ? [] // trip threads keep the read positions private to the sender
      : ids;
    if (!participants.length) return res.json([]);
    const rows = await prisma.conversationRead.findMany({
      where: { conversationId: convo.id, userId: { in: participants } },
    });
    const users = await prisma.user.findMany({
      where: { id: { in: participants } },
      select: { id: true, name: true },
    });
    const names = new Map(users.map((u: any) => [u.id, u.name]));
    const seen = new Map(rows.map((r: any) => [r.userId, new Date(r.lastReadAt as any).toISOString()]));
    res.json(participants
      .filter((id) => id !== String(req.user.id))
      .map((id) => ({
        userId: id,
        name: names.get(id) || 'Member',
        lastReadAt: seen.get(id) || null,
      })));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * PRESENCE — a lightweight heartbeat from every signed-in desk. Stays last-seen
 * in the User row (no new table), so the directory can show who is online now
 * versus hours ago, without any extra infrastructure.
 */
app.post('/api/chat/presence', authenticate, async (req: any, res) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { lastSeen: new Date() },
    });
    res.json({ ok: true });
  } catch {
    res.json({ ok: false });
  }
});

/**
 * CHAT TARGETS — what the New Chat picker offers, in one read:
 *   colleagues  — staff directory (departments for the grouped menu)
 *   partners    — partner companies and the staff users behind their portals
 *   dispatches  — open (not finished) dispatches, so a chat can be started
 *                 straight onto the dispatch someone is calling about
 * Starters POST /api/conversations with the same shapes as before — a partner
 * target reseolves to everyone in that company's portal as members.
 */
app.get('/api/chat/targets', authenticate, async (req: any, res) => {
  try {
    const [everyone, companies, trips] = await Promise.all([
      chatDirectory(),
      partnerCompanies(),
      prisma.trip.findMany({
        where: { status: { notIn: ['Completed', 'Stopped', 'Requested', 'Draft', 'Approved', 'Awaiting Approval'] } },
        select: { id: true, customer: true, dropoff: true, truckReg: true, driverName: true },
        orderBy: { updatedAt: 'desc' },
        take: 40,
      }),
    ]);
    const now = Date.now();
    const seen = await prisma.user.findMany({
      where: { id: { in: everyone.map((u: any) => u.id) } },
      select: { id: true, lastSeen: true, typingIn: true, typingAt: true, partnerCompanyName: true },
    });
    const meta = new Map(seen.map((s: any) => [s.id, s]));
    const ONLINE_MS = 90_000;
    const live = everyone.map((u: any) => {
      const m = meta.get(u.id);
      const last = m?.lastSeen ? new Date(m.lastSeen as any).getTime() : 0;
      const typingAt = m?.typingAt ? new Date(m.typingAt as any).getTime() : 0;
      return {
        ...u,
        online: now - last < ONLINE_MS,
        lastSeenAt: m?.lastSeen ? new Date(m.lastSeen as any).toISOString() : null,
        typingIn: now - typingAt < 8_000 ? String(m?.typingIn || '') : '',
        partnerCompanyName: m?.partnerCompanyName || null,
      };
    });
    // Partner portals as companies (grouped), with their member ids.
    const partnerUsers = live.filter((u: any) => u.roles.includes('Customer Portals (External)'));
    void partnerUsers;
    const byCompany = new Map<string, { id: string; name: string; memberIds: string[] }>();
    const partnerUserRows = await prisma.user.findMany({
      where: { status: 'Active', role: 'Customer Portals (External)' },
      select: { id: true, name: true, partnerCompanyName: true, email: true, role: true },
    });
    for (const u of partnerUserRows) {
      const company = String(u.partnerCompanyName || partnerCompanyFromEmailFallback(u.email, u.role) || '').trim();
      if (!company) continue;
      const key = company.toLowerCase();
      const row = byCompany.get(key) || { id: key, name: company, memberIds: [] };
      row.memberIds.push(u.id);
      byCompany.set(key, row);
    }
    // Fill in the known companies (from dispatch history) even when no portal account is live yet.
    for (const c of companies) {
      const key = c.company.toLowerCase();
      if (!byCompany.has(key)) byCompany.set(key, { id: key, name: c.company, memberIds: [] });
    }
    res.json({
      colleagues: live.filter((u: any) => !u.roles.includes('Customer Portals (External)')),
      partners: Array.from(byCompany.values()).sort((a, b) => a.name.localeCompare(b.name)),
      dispatches: trips.map((t: any) => ({
        id: t.id,
        tripId: t.id,
        label: `${t.customer || 'Petroline'} · ${t.dropoff || ''}`.trim(),
        truck: t.truckReg || '',
        driver: t.driverName || '',
      })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * TYPING — a short-lived signal, also carried on the User row. It is read with
 * presence, and its timestamp is the only truth: anything older than a few
 * seconds is simply nobody typing anymore.
 */
app.post('/api/chat/typing', authenticate, async (req: any, res) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: {
        lastSeen: new Date(),
        typingIn: String(req.body?.conversationId || ''),
        typingAt: new Date(),
      },
    });
    res.json({ ok: true });
  } catch {
    res.json({ ok: false });
  }
});

app.get('/api/chat/directory', authenticate, async (req: any, res) => {
  try {
    const everyone = await chatDirectory();
    const now = Date.now();
    const seen = await prisma.user.findMany({
      where: { id: { in: everyone.map((u: any) => u.id) } },
      select: { id: true, lastSeen: true, typingIn: true, typingAt: true },
    });
    const meta = new Map(seen.map((s: any) => [s.id, s]));
    res.json(
      everyone.map((u: any) => {
        const m = meta.get(u.id);
        const last = m?.lastSeen ? new Date(m.lastSeen as any).getTime() : 0;
        const typingAt = m?.typingAt ? new Date(m.typingAt as any).getTime() : 0;
        const ONLINE_MS = 90_000; // heartbeat every 45s ⇒ online within 90
        return {
          ...u,
          online: now - last < ONLINE_MS,
          lastSeenAt: m?.lastSeen ? new Date(m.lastSeen as any).toISOString() : null,
          typingIn: now - typingAt < 8_000 ? String(m?.typingIn || '') : '',
        };
      }),
    );
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// --- AUDIT / LOGIN REPORTS ---
/*
 * AUDIT:READ — the audit trail, queried properly.
 *
 * The old endpoint returned the whole table every poll: unfiltered,
 * unpaginated, growing forever. This one does the server-side work the admin
 * page needs — module/user/kind filters, a search across action+record,
 * a date range, paging — and returns the FACETS (every module and user with
 * live counts) so the page can render its filter chips without guessing.
 */
app.get('/api/audit', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (req: any, res) => {
  try {
    const q = String(req.query?.q || '').trim();
    const module = String(req.query?.module || '').trim();
    const user = String(req.query?.user || '').trim();
    const kind = String(req.query?.kind || '').trim(); // Created | Updated | Deleted | Logged Out | System
    const from = String(req.query?.from || '').trim(); // YYYY-MM-DD
    const to = String(req.query?.to || '').trim(); // YYYY-MM-DD
    const limit = Math.min(Math.max(parseInt(String(req.query?.limit || '300'), 10) || 300, 1), 1000);
    const offset = Math.max(parseInt(String(req.query?.offset || '0'), 10) || 0, 0);

    // PLUMBING-OFF-TRAIL (owner, 29 Oct 2026): the modules that exist for the
    // machine — push-token registration churn, api/health probes — are not
    // business acts. They stayed in the table but never reach the board: the
    // client reads this trail to follow DISPATCH work, and a wall of
    // "Anonymous Deleted push-tokens" reads as back-end noise ("why should
    // they be seeing this?"). Sign-ins live in the Sign-in Reports tab.
    const PLUMBING_MODULES = ['push-tokens', 'api', 'health'];
    // SYSTEM-OFF-BOARD (Fortune, 3 Nov 2026): the machine's own rows — duty-sync
    // frees, supersede closes — are recorded in the database (the trail stays
    // complete and immutable) but they are not human acts and the board no
    // longer shows them. This page answers "who did what"; the machine's
    // bookkeeping is invisible here unless someone explicitly asks for it.
    const SYSTEM_ACTOR = 'System';

    const where: any = {};
    if (module) where.module = module;
    else where.module = { notIn: PLUMBING_MODULES };
    if (user) where.user = user;
    else where.user = { not: SYSTEM_ACTOR };
    if (kind === 'System') where.user = SYSTEM_ACTOR;
    else if (kind) where.action = { startsWith: kind, mode: 'insensitive' };
    if (q) {
      where.OR = [
        { action: { contains: q, mode: 'insensitive' } },
        { record: { contains: q, mode: 'insensitive' } },
        { module: { contains: q, mode: 'insensitive' } },
        { user: { contains: q, mode: 'insensitive' } },
      ];
    }
    const range: any = {};
    if (from) {
      const d = new Date(from + 'T00:00:00.000Z');
      if (!isNaN(d.getTime())) range.gte = d;
    }
    if (to) {
      const d = new Date(to + 'T23:59:59.999Z');
      if (!isNaN(d.getTime())) range.lte = d;
    }
    if (range.gte || range.lte) where.timestamp = range;

    const [rows, total, byModule, byUser] = await Promise.all([
      prisma.auditLog.findMany({ where, orderBy: { timestamp: 'desc' }, take: limit, skip: offset }),
      prisma.auditLog.count({ where }),
      // Facets read the WHOLE trail (not the current filter) — the chips must
      // keep their counts even while one module is selected. The plumbing
      // modules stay off the chip rail for the same reason they stay off the
      // board: they are the machine's work, not the business's.
      prisma.auditLog.groupBy({ by: ['module'], _count: { _all: true }, where: { module: { notIn: PLUMBING_MODULES } } }),
      prisma.auditLog.groupBy({ by: ['user'], _count: { _all: true }, where: { user: { not: SYSTEM_ACTOR } } }),
    ]);
    const modules = byModule
      .map((m: any) => ({ name: m.module, count: m._count._all }))
      .sort((a: any, b: any) => b.count - a.count);
    const users = byUser
      .map((u: any) => ({ name: u.user, count: u._count._all }))
      .sort((a: any, b: any) => b.count - a.count);
    /*
     * HUMAN LABELS (Fortune, 4 Nov 2026: "what did he do and what did it
     * change?"): a record column of raw UUIDs answers nothing. Every UUID
     * reference is resolved into the thing it names — the dispatch with its
     * truck and driver, the truck with its cap, the tail, the staff member —
     * and returned as `recordLabel` beside the raw id. One batch read per
     * table keeps the page fast.
     */
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const refIds = Array.from(
      new Set(
        rows
          .map((r: any) => String(r.record || '').trim())
          .filter((v: string) => uuidRe.test(v)),
      ),
    );
    const labels = new Map<string, string>();
    if (refIds.length) {
      const [refTrips, refTrucks, refTails, refDrivers] = await Promise.all([
        prisma.trip.findMany({
          where: { id: { in: refIds } },
          select: { id: true, truckReg: true, driverName: true, dropoff: true, customer: true },
        }),
        prisma.truck.findMany({ where: { id: { in: refIds } }, select: { id: true, cabId: true, registration: true } }),
        prisma.tail.findMany({ where: { id: { in: refIds } }, select: { id: true, number: true } }),
        prisma.driver.findMany({ where: { id: { in: refIds } }, select: { id: true, name: true, staffId: true } }),
      ]);
      for (const t of refTrips) {
        labels.set(
          t.id,
          `dispatch ${dispatchRef(t.id)} — ${t.truckReg || 'truck TBD'}` +
            (t.driverName ? ` · ${t.driverName}` : '') +
            (t.dropoff ? ` → ${t.dropoff}` : ''),
        );
      }
      for (const t of refTrucks) labels.set(t.id, `truck ${t.cabId || ''} (${t.registration || ''})`.replace(' ()', ''));
      for (const t of refTails) labels.set(t.id, `tail ${t.number}`);
      for (const d of refDrivers) labels.set(d.id, `staff ${d.name}${d.staffId ? ` (${d.staffId})` : ''}`);
    }
    const enriched = rows.map((r: any) => {
      const rec = String(r.record || '').trim();
      return { ...r, recordLabel: labels.get(rec) || null };
    });
    res.json({ rows: enriched, total, modules, users, limit, offset });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Server error' });
  }
});
/*
 * AUDIT:LOGINS — who signed in, who failed, who signed out. Failed attempts
 * are now written by the login route, so a probing session is visible.
 */
app.get('/api/login-reports', authenticate, authorize('Transport Manager', 'Platform Admin', 'HR'), async (req: any, res) => {
  try {
    const where: any = {};
    const status = String(req.query?.status || '').trim();
    if (status) where.status = status;
    res.json(await prisma.loginReport.findMany({ where, orderBy: { timestamp: 'desc' }, take: 5000 }));
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Server error' });
  }
});

// --- DASHBOARD ---
app.get('/api/dashboard/overview', authenticate, async (_req, res) => {
  const [trips, trucks, drivers, expensesAgg, gateEntries, workOrders, inventory, procurement, alerts] = await Promise.all([
    prisma.trip.findMany(),
    prisma.truck.findMany(),
    prisma.driver.findMany(),
    prisma.expense.findMany(),
    prisma.gateEntry.findMany(),
    prisma.workOrder.findMany(),
    prisma.inventoryItem.findMany(),
    prisma.procurementRequest.findMany(),
    prisma.notification.findMany({ where: { read: false }, orderBy: { createdAt: 'desc' }, take: 5 })
  ]);
  
  res.json({
    trips,
    trucks,
    drivers,
    expenses: expensesAgg,
    gateEntries,
    workOrders,
    inventory,
    procurement,
    alerts
  });
});

app.get('/health', (_req, res) => res.json({ status: 'ok', time: new Date() }));
app.get('/api/health', (_req, res) => res.json({ status: 'ok', time: new Date() }));

/*
 * ONE PLACE FOR A WRITE THAT CANNOT LAND.
 *
 * A delete or an edit aimed at a row that is already gone used to answer with
 * Express's HTML error page and a 500 — "Internal Server Error" on the desk's
 * screen, which reads like the app fell over and never says whether the write
 * happened. Prisma's own vocabulary is precise, so translate it once, here,
 * for every route: P2025 is a missing record (404), P2002 a duplicate (409),
 * P2003/P2014 a reference to something that does not exist (400). Anything
 * else stays a 500, but as JSON, and it is logged — a silent 500 in this app
 * is an empty list nobody can file.
 */
app.use((err: any, req: any, res: any, _next: any) => {
  if (res.headersSent) return;
  const code = String(err?.code || '');
  if (code === 'P2025') {
    return res.status(404).json({ error: 'That record is not on the register — it may already have been removed.' });
  }
  if (code === 'P2002') return res.status(409).json({ error: 'That record already exists.' });
  if (code === 'P2003' || code === 'P2014') {
    return res.status(400).json({ error: 'That change refers to something that does not exist.' });
  }
  const status = Number(err?.status);
  console.error(`[api] ${req?.method} ${req?.originalUrl} failed:`, err?.message || err);
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: err?.message || 'Server error' });
});

// ---- TANK DIPS: the reconciliation the Transport Manager signs ------------
/*
 * THE BOOK CAN ONLY TELL YOU ABOUT ARITHMETIC (18 Nov 2026).
 *
 * The tank card's variance is derived from the ledger itself — closing balance
 * minus inbound plus disbursed — so it can only reveal a gap in the book, never
 * a short delivery or a litre drawn off the stick. What settles a tank is a
 * physical reading. A dip stores the book figure it was taken against, the
 * litres actually in the tank, the difference and what that difference is worth
 * at the blend — so "415 L unexplained" becomes a naira number the Manager can
 * sign, and the tank moves to what the stick says in the same act.
 */
/** The money on a dip belongs with the blend it was valued at. */
const stripDipMoney = (row: any) => ({ ...row, unitWac: null, varianceValue: null });

app.get('/api/lubricant/dips', authenticate, async (req: any, res) => {
  try {
    const fuelType = String(req.query.fuelType || '').trim();
    const rows = await prisma.lubricantDip.findMany({
      where: LUBRICANT_TYPES.includes(fuelType) ? { fuelType } : {},
      orderBy: { createdAt: 'desc' },
      take: 60,
    });
    // The litres are the department's business; the money on the dip is the
    // Transport Manager's, exactly like the blend itself.
    if (userSeesFuelCost(req)) return res.json(rows);
    return res.json(rows.map(stripDipMoney));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * WAC AUDIT: does each line's stored average match what its own ledger says?
 *
 * The store's ₦272M valuation rests on `currentWac`, and most of those numbers
 * were backfilled from `unitCost` rather than computed from purchases — so they
 * are "the last known price", not an average. This rebuilds the average from the
 * Purchase rows that do exist (and lets Issues/Returns move quantity at it) and
 * reports every line where the two disagree by more than 1%. It writes nothing:
 * it is the answer to "how much of the valuation is evidenced?".
 *
 * A line whose purchases predate the movement ledger cannot be rebuilt at all;
 * the note says so instead of pretending the two agree.
 */
app.get('/api/inventory/wac-audit', authenticate, authorize('Transport Manager', 'Platform Admin', 'Head of Procurement', 'Head of Inventory', ...PROCUREMENT_ROLES), async (_req, res) => {
  try {
    const items = await prisma.inventoryItem.findMany({
      select: { sku: true, name: true, stock: true, unitCost: true, currentWac: true, lastPurchasePrice: true },
    });
    const moves = await prisma.inventoryMovement.findMany({
      where: { kind: { in: ['Purchase', 'Issue', 'Return'] } },
      orderBy: { actedAt: 'asc' },
      select: { sku: true, kind: true, quantity: true, unitCost: true },
    });
    const book = new Map<string, { qty: number; value: number }>();
    for (const m of moves) {
      const row = book.get(m.sku) ?? { qty: 0, value: 0 };
      const qty = Math.abs(Number(m.quantity ?? 0));
      if (m.kind === 'Purchase' && Number(m.unitCost ?? 0) > 0) {
        row.qty += qty;
        row.value += qty * Number(m.unitCost);
      } else if (row.qty > 0.0001) {
        // Outgoing units leave at the average; a return puts them back at it.
        const wac = row.value / row.qty;
        const out = Math.min(qty, row.qty);
        row.qty += m.kind === 'Return' ? out : -out;
        row.value += m.kind === 'Return' ? out * wac : -out * wac;
      }
      book.set(m.sku, row);
    }
    let covered = 0;
    let storedValue = 0;
    let ledgerValue = 0;
    const mismatches: any[] = [];
    for (const item of items) {
      const row = book.get(item.sku);
      if (!row || row.qty <= 0.0001) continue;
      covered += 1;
      const stored = Number((item as any).currentWac ?? 0) || Number(item.unitCost ?? 0) || 0;
      const ledger = row.value / row.qty;
      storedValue += stored;
      ledgerValue += ledger;
      if (Math.abs(ledger - stored) / Math.max(1, ledger) > 0.01) {
        mismatches.push({
          sku: item.sku,
          name: item.name,
          stock: item.stock,
          stored: roundMoney(stored),
          ledger: roundMoney(ledger),
        });
      }
    }
    mismatches.sort((a, b) => Math.abs(b.ledger - b.stored) - Math.abs(a.ledger - a.stored));
    res.json({
      lines: items.length,
      covered,
      mismatchCount: mismatches.length,
      mismatches: mismatches.slice(0, 40),
      storedValue: roundMoney(storedValue),
      ledgerValue: roundMoney(ledgerValue),
      note: 'Only lines whose purchases are on the movement ledger can be rebuilt; a sheet upload before 18 Nov left no purchase row.',
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/lubricant/dips', authenticate, authorize('Transport Manager', 'Platform Admin'), async (req: any, res) => {
  const fuelType = String(req.body?.fuelType || '').trim();
  const dip = Number(req.body?.dipQuantity);
  if (!LUBRICANT_TYPES.includes(fuelType)) return res.status(400).json({ error: 'fuelType must be Diesel or Gas' });
  if (!Number.isFinite(dip) || dip < 0) {
    return res.status(400).json({ error: 'dipQuantity is the litres on the stick — zero or more.' });
  }
  const measuredBy = String(req.body?.measuredBy || '').trim() || actingUser(req);
  // A READING OF ZERO IS A MIS-ENTRY, NOT A LOSS (owner word, 20 Nov 2026). On
  // 20 Nov a "0" was typed against a book of 24,084 L: the whole tank was booked
  // as a ₦42,147,000 fuel loss and the stock was set to nothing, so the cost
  // boards carried a 43-million error nobody could trace. A tank that is full on
  // the book and empty on the stick is a slip of the finger, so it is refused —
  // unless the caller says the tank really is empty.
  const held: any = await prisma.lubricantStock.findUnique({ where: { fuelType } });
  const bookNow = Number(held?.quantity ?? 0);
  if (dip === 0 && bookNow > 0 && req.body?.confirmEmpty !== true) {
    return res.status(400).json({
      error: 'A dip of 0 against a book of ' + bookNow.toLocaleString() + ' ' + lubricantUnit(fuelType) +
        ' would book the whole tank as a loss. Type the litres actually on the stick — send confirmEmpty: true only if the tank really is empty.',
    });
  }
  try {
    const result = await prisma.$transaction(async (tx) => {
      const stock: any = await tx.lubricantStock.upsert({
        where: { fuelType },
        update: {},
        create: lubricantTankSeed(fuelType),
      });
      const book = Number(stock.quantity ?? 0);
      const wac = Number(stock.wac ?? 0);
      const variance = Math.round((dip - book) * 100) / 100;
      const row = await tx.lubricantDip.create({
        data: {
          fuelType,
          bookQuantity: book,
          dipQuantity: dip,
          variance,
          unitWac: wac,
          varianceValue: roundMoney(variance * wac),
          measuredBy,
          note: String(req.body?.note || '').trim() || null,
        },
      });
      // The stick is the truth the tank is reconciled to; the difference is now
      // on the record rather than quietly carried forward in the book.
      //
      // A SHORT TANK IS A LOSS, NOT A SMALLER TANK (18 Nov 2026). The dip moved
      // the quantity, which quietly shrank the asset: 415 litres could vanish
      // and Total Cost never carried the ₦726,000. The shortfall is booked as an
      // Other expense in the same transaction, so the wall's Other line and
      // Accounts' indirect show the money instead of the tank just being worth
      // less. An excess is not income and is left on the dip record only.
      if (variance < 0 && wac > 0) {
        await tx.expense.create({
          data: {
            requester: measuredBy,
            department: 'Fuel & Lubricant',
            type: 'Other',
            category: 'Fuel Loss',
            amount: roundMoney(Math.abs(variance) * wac),
            description: fuelType + ' dip short by ' + Math.abs(variance).toLocaleString() + ' ' +
              lubricantUnit(fuelType) + ' against a book of ' + book.toLocaleString() +
              ' — valued at the tank blend.',
            status: 'Approved',
          },
        });
      }
      const updated = await tx.lubricantStock.update({ where: { fuelType }, data: { quantity: dip } });
      return { row, stock: updated, book };
    });
    const row = result.row;
    const unit = lubricantUnit(fuelType);
    try {
      const missing = Number(row.variance) < 0;
      await notify(
        'Lubricant',
        fuelType + ' tank dip — ' + (missing ? Math.abs(Number(row.variance)).toLocaleString() + ' ' + unit + ' missing'
          : Number(row.variance) > 0 ? '+' + Number(row.variance).toLocaleString() + ' ' + unit + ' over'
          : 'tank matches the book'),
        'Book ' + Number(row.bookQuantity).toLocaleString() + ' · dip ' + Number(row.dipQuantity).toLocaleString() +
          unit + (Number(row.varianceValue) !== 0 && Number(row.unitWac) > 0
            ? ' · valued at ₦' + Math.abs(Number(row.varianceValue)).toLocaleString() + ' at the blend'
            : '') + ' · measured by ' + measuredBy,
        missing ? 'warning' : 'info',
        'Transport Manager,Platform Admin,Fleet Director',
        { module: 'Fuel & Lubricant', eventKey: 'fuel.dip', refId: row.id, refLabel: fuelType + ' dip' },
      );
    } catch (_) { /* notification must never fail the dip */ }
    const seesMoney = userSeesFuelCost(req);
    const stock: any = { ...result.stock };
    if (!seesMoney) delete stock.wac;
    res.status(201).json({ ...(seesMoney ? row : stripDipMoney(row)), stock });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- PARTNER FUEL STATEMENT ----------------------------------------------
/*
 * THE BLEND HAS TO BE DEFENSIBLE TO THE PARTNER, NOT JUST TO THE DESK
 * (18 Nov 2026). A partner draw is charged the blend at the moment it pours and
 * the row keeps that figure, but nothing ever added the rows up for the partner.
 * This is the invoice: every draw in the period with the price it was actually
 * charged, the litres and the money, then what is still owed — Unpaid and
 * Credit — aged by how long it has sat.
 */
/**
 * QUOTE vs INVOICE (18 Nov 2026).
 *
 * The Transport Manager approves a price per unit; the vendor's delivery note
 * carries another. Nothing compared the two, so the one control that decides
 * whether a supplier honoured its own quote was missing. Every received PO whose
 * invoice price differs from the approved price is listed, with the money it
 * cost on the quantity actually delivered.
 */
app.get('/api/procurement/variance', authenticate, authorize('Transport Manager', 'Platform Admin', 'Head of Procurement', 'Head of Inventory', ...PROCUREMENT_ROLES), async (_req, res) => {
  try {
    const rows = await prisma.procurementRequest.findMany({
      where: { status: { in: ['Procured', 'Received', 'Delivered', 'Completed'] } },
      orderBy: { updatedAt: 'desc' },
      take: 400,
    });
    const findings: any[] = [];
    let totalVariance = 0;
    for (const row of rows as any[]) {
      const quoted = Number(row.unitPrice ?? 0) || 0;
      const invoiced = Number(row.receivedUnitCost ?? 0) || 0;
      if (!(quoted > 0) || !(invoiced > 0)) continue;
      const delta = invoiced - quoted;
      if (Math.abs(delta) < 0.01) continue;
      const qty = Number(row.receivedQuantity ?? row.quantity ?? 0) || 0;
      const money = Math.round(delta * qty * 100) / 100;
      totalVariance += money;
      findings.push({
        id: row.id,
        part: row.partName || row.sku || row.id,
        vendor: row.vendor || '',
        quantity: qty,
        quoted: roundMoney(quoted),
        invoiced: roundMoney(invoiced),
        pct: Math.round((delta / quoted) * 1000) / 10,
        money,
        receivedAt: row.receivedAt ?? row.updatedAt ?? null,
      });
    }
    findings.sort((a, b) => Math.abs(b.money) - Math.abs(a.money));
    res.json({ received: rows.length, count: findings.length, totalVariance: roundMoney(totalVariance), rows: findings.slice(0, 40) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/fuel-requests/statement', authenticate, authorize('Transport Manager', 'Platform Admin', 'Accounts', 'Lubricant Manager'), async (req: any, res) => {
  try {
    const company = String(req.query.company || '').trim();
    if (!company) return res.status(400).json({ error: 'company is the partner the statement is for — pick one.' });
    const now = new Date();
    const fromRaw = req.query.from ? new Date(String(req.query.from)) : new Date(now.getFullYear(), now.getMonth(), 1);
    const toRaw = req.query.to ? new Date(String(req.query.to)) : now;
    if (!Number.isFinite(fromRaw.getTime()) || !Number.isFinite(toRaw.getTime())) {
      return res.status(400).json({ error: 'from and to must be dates.' });
    }
    const rows = await prisma.fuelRequest.findMany({
      where: {
        requestedFor: { equals: company, mode: 'insensitive' },
        status: 'Dispensed',
        dispensedAt: { gte: fromRaw, lte: toRaw },
      },
      orderBy: { dispensedAt: 'asc' },
    });
    const day = 86_400_000;
    let litres = 0, amount = 0, paid = 0, unpaid = 0, credit = 0;
    // What the litres on this statement COST the tank, so the margin is a figure
    // the Transport Manager can defend when the partner asks for a discount.
    let costTotal = 0;
    // Draws dispensed before the blend existed carry no cost. Their margin is
    // unknown, not the whole amount — counting it would invent ₦73M of margin.
    let unknownCost = 0;
    // Only the draws that carry a cost can contribute a margin — a margin over
    // half a statement is a worse answer than no margin at all.
    let knownAmount = 0;
    const ageing = [
      { bucket: '0–30 days', amount: 0, count: 0 },
      { bucket: '31–60 days', amount: 0, count: 0 },
      { bucket: '60+ days', amount: 0, count: 0 },
    ];
    const lines = rows.map((r: any) => {
      const qty = Number(r.quantity ?? 0);
      const money = Number(r.amount ?? 0);
      const costKnown = Number((r as any).unitCost ?? 0) > 0;
      const costOf = costKnown ? qty * Number((r as any).unitCost) : 0;
      litres += qty;
      amount += money;
      if (costKnown) {
        costTotal += costOf;
        knownAmount += money;
      } else unknownCost += 1;
      const state = String(r.paymentStatus ?? 'Unpaid');
      if (state === 'Paid') paid += money;
      else if (state === 'Credit') credit += money;
      else unpaid += money;
      if (state !== 'Paid') {
        const at = r.dispensedAt ? new Date(r.dispensedAt).getTime() : new Date(r.createdAt).getTime();
        const days = Math.max(0, Math.floor((now.getTime() - at) / day));
        const idx = days <= 30 ? 0 : days <= 60 ? 1 : 2;
        ageing[idx].amount += money;
        ageing[idx].count += 1;
      }
      return {
        id: r.id,
        reference: r.reference,
        dispensedAt: r.dispensedAt ?? r.createdAt,
        fuelType: r.fuelType,
        quantity: qty,
        unitPrice: Number(r.unitPrice ?? 0),
        // Cost and margin per draw: a sale billed at the standing price against
        // the tank's blend, or our own truck passing through at cost.
        unitCost: costKnown ? Number((r as any).unitCost) : null,
        cost: costKnown ? roundMoney(costOf) : null,
        margin: costKnown ? roundMoney(money - costOf) : null,
        amount: money,
        paymentStatus: state,
        paymentRef: r.paymentRef ?? null,
        plateNumber: r.plateNumber ?? null,
        source: r.source,
      };
    });
    res.json({
      company,
      from: fromRaw.toISOString(),
      to: toRaw.toISOString(),
      lines,
      totals: {
        draws: lines.length,
        litres: Math.round(litres * 100) / 100,
        amount: Math.round(amount * 100) / 100,
        paid: Math.round(paid * 100) / 100,
        unpaid: Math.round(unpaid * 100) / 100,
        // Cost of the same litres and what the sales earned: a partner
        // billed at the standing price against the tank's blend.
        cost: roundMoney(costTotal),
        margin: roundMoney(knownAmount - costTotal),
        unknownCost,
        valuedDraws: rows.length - unknownCost,
        outstanding: Math.round((unpaid + credit) * 100) / 100,
      },
      ageing: ageing.map((a) => ({ ...a, amount: Math.round(a.amount * 100) / 100 })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ---- WHAT THE COMPANY IS HOLDING -----------------------------------------
/*
 * Tank + shelf is the largest working capital the business carries, and neither
 * figure reached the executive wall. One read, for the seats that already see
 * cost, so the wall does not have to borrow the tank's blend from a payload that
 * deliberately hides it from everyone else.
 */
app.get('/api/wall/assets', authenticate, authorize('Fleet Director', 'Transport Manager', 'Platform Admin', 'Accounts', 'Fleet Operations'), async (_req, res) => {
  try {
    const stocks = await prisma.lubricantStock.findMany();
    const items = await prisma.inventoryItem.findMany({ select: { stock: true, unitCost: true, currentWac: true } });
    const tanks = stocks.map((s: any) => ({
      fuelType: s.fuelType,
      quantity: Number(s.quantity ?? 0),
      wac: Number(s.wac ?? 0),
      value: roundMoney(Number(s.quantity ?? 0) * Number(s.wac ?? 0)),
      unit: lubricantUnit(s.fuelType),
    }));
    let storeValue = 0;
    let unpricedLines = 0;
    for (const item of items) {
      const onShelf = Math.max(0, Number(item.stock ?? 0));
      if (onShelf <= 0) continue;
      const cost = Number((item as any).currentWac ?? 0) || Number(item.unitCost ?? 0);
      if (!(cost > 0)) unpricedLines += 1;
      storeValue += onShelf * cost;
    }
    const tankValue = roundMoney(tanks.reduce((sum, tank) => sum + tank.value, 0));
    res.json({
      tanks,
      tankValue,
      storeValue: roundMoney(storeValue),
      storeLines: items.length,
      unpricedLines,
      total: roundMoney(tankValue + storeValue),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
