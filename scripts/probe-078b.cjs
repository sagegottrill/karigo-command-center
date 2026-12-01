// Probe v2: audit trail for the two KRD280YL trips + how the closure paths stamp.
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const ids = [
    'c51485e6-07e2-4703-a061-1f70d020b65d', // Nov 2-3 trip, TM stamp
    '3d6013af-3e5c-4212-9555-d3f71e547509', // Oct 23 trip, S.1 stamp Nov 2 morning
  ];
  for (const id of ids) {
    console.log(`===== AUDIT for trip ${id} =====`);
    const rows = await p.$queryRawUnsafe(
      `SELECT "timestamp","user","module","action","record","device","ip" FROM "AuditLog" WHERE "record" ILIKE $1 OR "record" ILIKE $2 ORDER BY "timestamp" DESC LIMIT 40`,
      `%${id}%`,
      `%${id.slice(0, 8)}%`,
    );
    if (!rows.length) console.log('(no audit rows matching)');
    for (const r of rows) {
      console.log(
        [
          new Date(r.timestamp).toISOString(),
          r.user,
          r.module,
          r.action,
          String(r.record).slice(0, 160),
          r.device || '',
          r.ip || '',
        ].join(' | '),
      );
    }
  }
  // Also: who are users with these names?
  const users = await p.user.findMany({
    where: {
      OR: [
        { name: { contains: 'S.1 Petroline' } },
        { name: { contains: 'Transport Manager' } },
        { role: { contains: 'Security' } },
      ],
    },
    select: { name: true, email: true, role: true, roles: true, lastLoginAt: true },
  });
  console.log('\n===== relevant user accounts =====');
  for (const u of users) {
    console.log(`${u.name} | ${u.email} | role=${u.role || ''} | roles=${u.roles || ''} | lastLogin=${u.lastLoginAt?.toISOString?.() || 'never'}`);
  }
  await p.$disconnect();
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
