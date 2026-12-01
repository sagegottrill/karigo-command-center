import { PrismaClient } from '@prisma/client';
import jwt from 'jsonwebtoken';

const prisma = new PrismaClient();
const tm = await prisma.user.findFirst({ where: { role: 'Transport Manager' } });
const token = jwt.sign(
  { id: tm.id, email: tm.email, role: tm.role, roles: String(tm.roles || '').split(',').map((r) => r.trim()).filter(Boolean), name: tm.name },
  process.env.JWT_SECRET,
  { expiresIn: '1h' },
);
const base = 'http://127.0.0.1:' + (process.env.PORT || '4000');
const get = async (p) => (await fetch(base + p, { headers: { authorization: 'Bearer ' + token } })).json();

const trucks = await get('/api/trucks');
const tails = await get('/api/tails');
const key = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const matches = (hay, q) => hay.toLowerCase().includes(q.toLowerCase()) || key(hay).includes(key(q));

console.log('trucks', Array.isArray(trucks) ? trucks.length : JSON.stringify(trucks).slice(0, 200));
console.log('tails ', Array.isArray(tails) ? tails.length : JSON.stringify(tails).slice(0, 200));

const headOf = (t) => `${t.capNumber ?? ''} ${t.number ?? ''} ${t.registration ?? ''} ${t.make ?? ''} ${t.location ?? ''} ${t.status ?? ''} ${t.cabId ?? ''}`;
const tailOf = (t) => `${t.number ?? ''} ${t.registration ?? ''} ${t.type ?? ''} ${t.location ?? ''} ${t.status ?? ''} ${t.destination ?? ''} ${t.headId ?? ''}`;

const q = 'P092';
console.log('\n--- heads matching', q);
for (const t of Array.isArray(trucks) ? trucks : []) if (matches(headOf(t), q)) console.log(JSON.stringify(t));
console.log('\n--- tails matching', q);
for (const t of Array.isArray(tails) ? tails : []) if (matches(tailOf(t), q)) console.log(JSON.stringify(t));

console.log('\n--- any tail row containing B021 or P092 anywhere');
for (const t of Array.isArray(tails) ? tails : []) {
  const s = JSON.stringify(t);
  if (/b021|p092/i.test(s)) console.log(s);
}
await prisma.$disconnect();
