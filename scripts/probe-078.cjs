// Probe: every trip + audit trail for truck KRD280YL / P078, from the LIVE database.
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  // 1. The truck row itself
  const trucks = await p.truck.findMany({
    where: { OR: [{ registration: { contains: '280YL' } }, { registration: { contains: 'P078' } }, { cabId: { contains: 'P078' } }] },
  });
  console.log('TRUCK ROWS:', JSON.stringify(trucks, null, 1));

  // 2. All trips involving that reg / driver
  const trips = await p.trip.findMany({
    where: {
      OR: [
        { truckReg: { contains: '280YL' } },
        { driverName: { contains: 'Sanusi' } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: 15,
  });
  console.log(`TRIPS (${trips.length}):`);
  for (const t of trips) {
    console.log(
      [
        t.id,
        `status=${t.status}`,
        `truckReg=${t.truckReg}`,
        `driver=${t.driverName}`,
        `eta=${t.eta}`,
        `gateOutBy=${t.gateOutBy}`,
        `gateInBy=${t.gateInBy}`,
        `assignedAt=${t.assignedAt?.toISOString?.()}`,
        `approvedAt=${t.approvedAt?.toISOString?.()}`,
        `dispatchedAt=${t.dispatchedAt?.toISOString?.()}`,
        `updated=${t.updatedAt?.toISOString?.()}`,
        `created=${t.createdAt?.toISOString?.()}`,
      ].join(' | '),
    );
  }

  // 3. Audit entries mentioning the reg (discover columns first)
  const auditCols = await p.$queryRawUnsafe(
    `SELECT column_name FROM information_schema.columns WHERE table_name='AuditLog' ORDER BY ordinal_position`,
  );
  const cols = auditCols.map((r) => r.column_name);
  console.log('\nAuditLog columns:', cols.join(','));
  const audits = await p.$queryRawUnsafe(
    `SELECT * FROM "AuditLog" WHERE "details"::text ILIKE '%280YL%' ORDER BY "createdAt" DESC LIMIT 12`,
  );
  for (const a of audits) {
    const d = new Date(a.createdAt);
    console.log(
      `${d.toISOString()} | ${a.action || a.type || ''} | ${String(a.details).slice(0, 300)}`,
    );
  }

  // 4. Gate entries for this truck (the real gate ledger)
  const gateEntryCols = await p.$queryRawUnsafe(
    `SELECT column_name FROM information_schema.columns WHERE table_name='GateEntry' ORDER BY ordinal_position`,
  );
  console.log('\nGateEntry columns:', gateEntryCols.map((r) => r.column_name).join(','));
  const gateRows = await p.$queryRawUnsafe(
    `SELECT * FROM "GateEntry" WHERE ("truck_reg" ILIKE '%280YL%' OR "truckReg" ILIKE '%280YL%') ORDER BY 1 DESC LIMIT 10`,
  ).catch((e) => e.message);
  console.log('GateEntry rows:', JSON.stringify(gateRows, null, 1));

  await p.$disconnect();
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
