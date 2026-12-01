// DB-architecture audit: list every database the postgres instance knows,
// and (in our own DB) the real row estimates for the store/inventory tables.
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const dbs = await p.$queryRawUnsafe(
    `SELECT datname FROM pg_database WHERE NOT datistemplate AND datname != 'postgres' ORDER BY datname`,
  );
  console.log('databases on this postgres instance:');
  for (const d of dbs) console.log(' -', d.datname);

  const tables = await p.$queryRawUnsafe(
    `SELECT relname, n_live_tup FROM pg_stat_user_tables ORDER BY n_live_tup DESC LIMIT 60`,
  );
  console.log('\ntables in DB fleetopsx (live row estimates):');
  const interesting = new Set([
    'InventoryItem',
    'InventoryRequisition',
    'ProcurementRequest',
    'FuelRequisition',
    'InventoryMovement',
    'GateEntry',
    'WorkOrder',
    'Expense',
    'FuelPrice',
  ]);
  for (const t of tables) {
    const mark = interesting.has(t.relname) ? '  <-- STORE/SECURITY' : '';
    console.log(String(t.n_live_tup).padStart(9), t.relname + mark);
  }
  await p.$disconnect();
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
