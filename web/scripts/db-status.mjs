// Shows which migrations the real database has and how many rows each main table holds. Reads only.
// Usage: npm run db:status
import { connect } from './lib/db.mjs';

const client = await connect();
const has = (await client.query(`select to_regclass('public.schema_migrations') is not null as ok`)).rows[0].ok;
const done = has ? (await client.query('select name, applied_at from public.schema_migrations order by name')).rows : [];
console.log(done.length ? 'Migrations applied:\n' + done.map((r) => `  ${r.name}  (${r.applied_at.toISOString().slice(0, 10)})`).join('\n') : 'No migrations applied yet.');
for (const t of ['companies', 'profiles', 'trucks', 'plants', 'sites', 'jobs', 'assignments', 'tickets']) {
  const ok = (await client.query(`select to_regclass('public.${t}') is not null as ok`)).rows[0].ok;
  if (ok) console.log(`  ${t}: ${(await client.query(`select count(*)::int c from public.${t}`)).rows[0].c} rows`);
}
await client.end();
