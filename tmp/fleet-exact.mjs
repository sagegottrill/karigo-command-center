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
const key = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const matches = (hay, q) => hay.toLowerCase().includes(q.toLowerCase()) || key(hay).includes(key(q));

const trucks = await get('/api/trucks');
const tails = await get('/api/tails');
console.log('sample truck', JSON.stringify(trucks[0]));
console.log('sample tail ', JSON.stringify(tails[0]));

// exact page haystack, minus pairOf (driver), which names a person not a truck
const q = 'P092';
const headHit = trucks.filter((t) => {
  const hay = `${t.capNumber ?? ''} ${t.number ?? ''} ${t.cabId ?? ''} ${t.registration ?? ''} ${t.make ?? ''} ${t.location ?? ''} ${t.status ?? ''}`;
  return matches(hay, q);
});
const tailHit = tails.filter((t) => {
  const hay = `${t.number ?? ''} ${t.registration ?? ''} ${t.type ?? ''} ${t.location ?? ''} ${t.status ?? ''}`;
  return matches(hay, q);
});
console.log(`heads matching ${q}:`, headHit.map((t) => t.cabId));
console.log(`tails matching ${q}:`, tailHit.map((t) => t.number));

// What DOES carry B021 anywhere?
const t2 = trucks.filter((t) => JSON.stringify(t).toLowerCase().includes('b021'));
console.log('trucks whose whole record mentions b021:', t2.map((t) => t.cabId));
await prisma.$disconnect();
