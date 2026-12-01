// Full-table audit: count every Prisma model so we can see where data lives.
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const models = Object.keys(p).filter(
    (k) =>
      !k.startsWith('_') &&
      k !== '$extends' &&
      typeof p[k] === 'object' &&
      p[k] !== null &&
      typeof p[k].count === 'function',
  );
  const out = {};
  for (const m of models) {
    try {
      out[m] = await p[m].count();
    } catch (e) {
      out[m] = 'ERR:' + e.message.slice(0, 40);
    }
  }
  const entries = Object.entries(out);
  entries.sort((a, b) => (typeof a[1] === 'number' ? b[1] - a[1] : -1));
  for (const [m, c] of entries) console.log(String(c).padStart(9), m);
  await p.$disconnect();
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
