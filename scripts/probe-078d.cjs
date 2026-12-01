// Probe v4: what happened around 2026-11-03T13:48 (trip + truck both touched).
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const rows = await p.$queryRawUnsafe(
    `SELECT "timestamp","user","module","action","record","device","ip" FROM "AuditLog" WHERE "timestamp" BETWEEN $1 AND $2 ORDER BY "timestamp" ASC`,
    new Date('2026-11-03T13:30:00Z'),
    new Date('2026-11-03T14:20:00Z'),
  );
  console.log(`audit rows 13:30–14:20 Nov 3 (${rows.length}):`);
  for (const r of rows) {
    console.log(
      [new Date(r.timestamp).toISOString(), r.user, r.module, r.action, String(r.record).slice(0, 200), r.ip || ''].join(' | '),
    );
  }
  // Truck check-up history: any work order / inspection for 280YL?
  const wos = await p.workOrder.findMany({ where: { truckReg: { contains: '280YL' } } });
  console.log('\nWorkOrders for 280YL:', JSON.stringify(wos, null, 1));
  const cp = await p.trackingCheckpoint.findMany({
    where: { tripId: 'c51485e6-07e2-4703-a061-1f70d020b65d' },
    orderBy: { at: 'asc' },
  });
  console.log('\ntracking checkpoints for c51485e6:', JSON.stringify(cp, null, 1));
  await p.$disconnect();
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
