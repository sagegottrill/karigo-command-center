import { PrismaClient } from '@prisma/client';
import jwt from 'jsonwebtoken';

const prisma = new PrismaClient();
const tm = await prisma.user.findFirst({ where: { role: 'Transport Manager' } });
const token = jwt.sign(
  {
    id: tm.id,
    email: tm.email,
    role: tm.role,
    roles: String(tm.roles || '').split(',').map((r) => r.trim()).filter(Boolean),
    name: tm.name,
  },
  process.env.JWT_SECRET,
  { expiresIn: '1h' },
);
const base = 'http://127.0.0.1:' + (process.env.PORT || '4000');
const get = async (p) => {
  const r = await fetch(base + p, { headers: { authorization: 'Bearer ' + token } });
  return r.json();
};

const s = await get('/api/notifications/summary');
console.log('bell unread   ', s.unread, '| mode', s.bellMode, '| backlog', s.backlog);
console.log('rail per module', JSON.stringify((s.modules || []).map((m) => [m.module, m.unread, 'of', m.total])));

const rail = (moduleName) => (s.modules || []).find((m) => m.module === moduleName)?.unread ?? 0;
console.log('rail Engineering       ', rail('Engineering'));
console.log('rail Diesel & Gas      ', rail('Fuel & Lubricant'));
console.log('rail Procurement       ', rail('Procurement'));
console.log('rail Store & Inventory ', rail('Inventory'));
await prisma.$disconnect();
