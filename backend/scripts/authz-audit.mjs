/**
 * AUTHORIZATION AUDIT — one pass over the whole API and the whole client.
 *
 * Why this exists: "who may call this" grew two mechanisms (declarative
 * authorize() and ad-hoc inline checks) and dozens of hand-typed role lists, so
 * a fix applied to one copy left the others deciding. This script prints the
 * inventory and flags the patterns that caused the repeat bugs:
 *
 *   1. write routes with NO gate at all
 *   2. the same resource guarded two different ways (authorize vs inline)
 *   3. role lists that differ only by spelling/aliases
 *   4. client screens that retype a role pair instead of asking the helper
 *
 * Run: node backend/scripts/authz-audit.mjs   (read-only, no server needed)
 */
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const API = path.join(ROOT, 'backend/index.ts');
const SRC = path.join(ROOT, 'src');

const src = fs.readFileSync(API, 'utf8');
const lines = src.split(/\r?\n/);

const ALIASES = {
  'Engineering & Maintenance': 'Engineering',
  'Engineering and Maintenance': 'Engineering',
  'Parts and Store': 'Parts & Store',
  'Fleet Field Ops': 'Fleet Field Operations',
  'Procurement Officer': 'Procurement',
  'Procurement Clerk': 'Procurement',
  'Procurement Manager': 'Procurement',
  'Head of Procurement': 'Procurement',
  'Purchasing Officer': 'Procurement',
  Buyer: 'Procurement',
  'Loading Operations': 'Loading',
};
const norm = (r) => ALIASES[r] || r;

// --- role-list constants, expanded through spreads -------------------------
const lists = {};
for (const m of src.matchAll(/const ([A-Z][A-Z0-9_]*) = \[([\s\S]*?)\];/g)) {
  lists[m[1]] = {
    items: [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1]),
    spreads: [...m[2].matchAll(/\.\.\.([A-Z][A-Z0-9_]*)/g)].map((x) => x[1]),
  };
}
const expand = (name, seen = new Set()) => {
  if (seen.has(name) || !lists[name]) return [];
  seen.add(name);
  return [...lists[name].items, ...lists[name].spreads.flatMap((s) => expand(s, seen))];
};

// --- routes ---------------------------------------------------------------
const routes = [];
for (let i = 0; i < lines.length; i++) {
  const m = /^app\.(get|post|patch|put|delete)\(\s*'([^']+)'/.exec(lines[i]);
  if (!m) continue;
  let end = i + 1;
  const body = [];
  while (end < lines.length && !/^app\.(get|post|patch|put|delete)\(/.test(lines[end])) {
    if (body.length < 80) body.push(lines[end]);
    end++;
  }
  const stmt = lines[i] + '\n' + body.join('\n');
  const authIdx = stmt.indexOf('authorize(');
  let roles = null;
  if (authIdx >= 0) {
    let depth = 0, out = '';
    for (let k = authIdx + 'authorize('.length; k < stmt.length; k++) {
      const c = stmt[k];
      if (c === '(') depth++;
      if (c === ')') { if (depth === 0) break; depth--; }
      out += c;
    }
    roles = [...new Set([...[...out.matchAll(/'([^']+)'/g)].map((x) => x[1]), ...[...out.matchAll(/\.\.\.([A-Z][A-Z0-9_]*)/g)].flatMap((x) => expand(x[1]))])];
  }
  // Inline gates come in two shapes: a named helper taking req, and a direct
  // read of the token (req.user.role / roles / id). Both ARE guards — the audit
  // exists to find ungated writes, not to police which shape a gate takes.
  // Missing the direct shape made it flag trips DELETE, which does check.
  const inlineGates = [...new Set([
    ...[...stmt.matchAll(/([a-zA-Z][\w]*)\s*\(\s*req\s*\)/g)]
      .map((x) => x[1])
      .filter((n) => /^(can|is|may|has|roles|held|partner)/.test(n)),
    ...(/req\.user(\?\.|\.)(role|roles|id)/.test(stmt) ? ["direct req.user check"] : []),
  ])];
  routes.push({ method: m[1].toUpperCase(), path: m[2], line: i + 1, roles, inlineGates });
}

const WRITE = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
// Self-scoped by design: a person's own session, own token, own read state.
const SELF_SCOPED = [
  /^\/api\/auth\//, /^\/api\/users\/me\//, /^\/api\/notifications/, /^\/api\/push-tokens/,
  /^\/api\/conversations/, /^\/api\/chat\//, /^\/api\/partner-sites/,
];

const findings = [];

// 1. write routes with no gate and no recognised inline check
for (const r of routes) {
  if (!WRITE.has(r.method) || r.roles) continue;
  const selfScoped = SELF_SCOPED.some((re) => re.test(r.path));
  if (!selfScoped && r.inlineGates.length === 0) {
    findings.push({ kind: 'NO GATE', route: r, detail: 'write route with neither authorize() nor an inline gate' });
  }
}

// 2. same resource, guarded two different ways
const resourceKey = (p) => p.replace(/\/:id/g, '').replace(/\/:[a-zA-Z]+/g, '');
const byResource = {};
for (const r of routes) (byResource[resourceKey(r.path)] ||= []).push(r);
for (const [res, rs] of Object.entries(byResource)) {
  const styles = new Set(rs.map((r) => (r.roles ? 'authorize()' : r.inlineGates.length ? 'inline' : 'none')));
  // A write route stricter than its sibling is not automatically a bug — but a
  // DELETE nobody can reach while the PATCH is open usually is.
  if (styles.size > 1 && /^\/api\/(inventory|fuel|restock|procurement|trips|work-orders)/.test(res)) {
    findings.push({ kind: 'MIXED GUARD', detail: `${res} is guarded ${[...styles].join(' + ')}`, routes: rs });
  }
}

// 3. role lists that differ only by spelling
const seenSets = {};
for (const r of routes) {
  if (!r.roles) continue;
  const key = r.roles.map(norm).sort().join('|');
  const raw = r.roles.slice().sort().join('|');
  (seenSets[key] ||= new Set()).add(raw);
}
for (const [key, spellings] of Object.entries(seenSets)) {
  if (spellings.size > 1) findings.push({ kind: 'SPELLING DRIFT', detail: key, spellings: [...spellings] });
}

console.log(`routes: ${routes.length} | guarded by authorize(): ${routes.filter((r) => r.roles).length} | inline-only: ${routes.filter((r) => !r.roles && r.inlineGates.length).length} | ungated: ${routes.filter((r) => !r.roles && !r.inlineGates.length).length}`);
console.log('\n=== FINDINGS ===');
if (!findings.length) console.log('none');
for (const f of findings) {
  if (f.kind === 'NO GATE') console.log(`\n[NO GATE] ${f.route.method} ${f.route.path} (line ${f.route.line}) — ${f.detail}`);
  else if (f.kind === 'MIXED GUARD') {
    console.log(`\n[MIXED GUARD] ${f.detail}`);
    for (const r of f.routes) console.log(`   ${r.method.padEnd(6)} ${r.path.padEnd(46)} ${r.roles ? 'authorize(' + r.roles.length + ' roles)' : r.inlineGates.length ? 'inline: ' + r.inlineGates.join(',') : 'NO GATE'} (line ${r.line})`);
  } else if (f.kind === 'SPELLING DRIFT') {
    console.log(`\n[SPELLING DRIFT] same role set, ${f.spellings.length} spellings:`);
    for (const s of f.spellings) console.log(`   ${s}`);
  }
}

// 4. client: screens that retype the TM/Admin pair instead of the helper
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
const files = walk(SRC).filter((f) => /\.(tsx?|jsx?)$/.test(f));
const literalPair = /\["Transport Manager",\s*"Platform Admin"\]/;
const helperUse = /rolesCanAuthorizeRequests/;
const offenders = files.filter((f) => literalPair.test(fs.readFileSync(f, 'utf8')));
const helperUsers = files.filter((f) => helperUse.test(fs.readFileSync(f, 'utf8')));
console.log(`\n=== CLIENT ===\nscreens using the shared helper: ${helperUsers.length}`);
for (const f of helperUsers) console.log('   ok  ' + path.relative(ROOT, f));
console.log(`screens still retyping the pair: ${offenders.length}`);
for (const f of offenders) console.log('   fix ' + path.relative(ROOT, f));
