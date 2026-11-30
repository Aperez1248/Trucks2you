// Applies new files in supabase/migrations to the database in DATABASE_URL (.env.local).
// Each file runs in its own transaction and is recorded, so running this again is safe.
// Usage: npm run db:migrate
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from './lib/db.mjs';

const client = await connect();
await client.query(`
  create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now());
  alter table public.schema_migrations enable row level security;
  revoke all on public.schema_migrations from anon, authenticated;
`);
const done = new Set((await client.query('select name from public.schema_migrations')).rows.map((r) => r.name));

const dir = join(new URL('..', import.meta.url).pathname, 'supabase/migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
let applied = 0;
for (const f of files) {
  if (done.has(f)) continue;
  process.stdout.write(`applying ${f} … `);
  try {
    await client.query('begin');
    await client.query(readFileSync(join(dir, f), 'utf8'));
    await client.query('insert into public.schema_migrations (name) values ($1)', [f]);
    await client.query('commit');
    console.log('done');
    applied++;
  } catch (e) {
    await client.query('rollback');
    console.log('FAILED');
    console.error(e.message);
    await client.end();
    process.exit(1);
  }
}
console.log(applied ? `${applied} migration(s) applied.` : 'Database is up to date.');
await client.end();
