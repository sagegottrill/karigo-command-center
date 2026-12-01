// Probe v3: the directCosts.returnedBy truth object for every KRD280YL trip.
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const trips = await p.trip.findMany({
    where: { truckReg: { contains: '280YL' } },
    orderBy: { updatedAt: 'desc' },
    take: 8,
  });
  for (const t of trips) {
    const dc = t.directCosts || {};
    console.log('='.repeat(80));
    console.log(
      `trip ${t.id}`,
      `status=${t.status}`,
      `created=${t.createdAt.toISOString()}`,
      `dispatched=${t.dispatchedAt?.toISOString?.() || '-'}`,
      `updated=${t.updatedAt.toISOString()}`,
    );
    console.log(`gateOutBy=${t.gateOutBy} gateInBy=${t.gateInBy} eta=${t.eta}`);
    console.log('directCosts.returnedBy =', JSON.stringify(dc.returnedBy ?? dc['ReturnedBy'] ?? null, null, 1));
    console.log('other directCosts keys:', Object.keys(dc).filter((k) => k !== 'returnedBy').join(', '));
  }
  const users = await p.user.findMany({
    where: { OR: [{ name: { contains: 'S.1' } }, { name: { contains: 'Security' } }, { role: { contains: 'Security' } }] },
    select: { name: true, email: true, role: true, roles: true, lastSeen: true },
  });
  console.log('\n===== security-ish accounts =====');
  for (const u of users) {
    console.log(
      `${u.name} | ${u.email} | role=${u.role || ''} | roles=${u.roles || ''} | lastSeen=${u.lastSeen?.toISOString?.() || 'never'}`,
    );
  }
  await p.$disconnect();
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
