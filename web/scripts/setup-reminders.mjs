// Night-before reminders: makes the shared secret for the hourly Supabase Cron call, saves it in Supabase Vault
// (t2u_cron_secret), and copies it to your clipboard to paste as the notify function's CRON_SECRET. Never printed.
//   npm run setup-reminders            make (or replace) the secret, copy it, show the schedule
//   npm run setup-reminders -- --test  send tomorrow's reminders right now (ignores the 6 PM rule)
import { randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';
import { connect } from './lib/db.mjs';

const URL = 'https://dtjwyycplzlbhxqrefru.supabase.co/functions/v1/notify';
const db = await connect();

if (process.argv.includes('--test')) {
  const s = (await db.query(`select decrypted_secret from vault.decrypted_secrets where name = 't2u_cron_secret'`)).rows[0];
  await db.end();
  if (!s) { console.log('No secret yet. Run npm run setup-reminders first.'); process.exit(1); }
  const r = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cron-secret': s.decrypted_secret }, body: JSON.stringify({ event: 'remind', force: true }) });
  const t = await r.text();
  console.log(r.status === 200 ? `Reminders sent: ${t}` : `The function said ${r.status}: ${t}`);
  if (r.status === 403) console.log('CRON_SECRET in the notify function does not match. Run npm run setup-reminders again and paste the new one.');
  process.exit(0);
}

const secret = randomBytes(24).toString('hex');
const old = (await db.query(`select id from vault.secrets where name = 't2u_cron_secret'`)).rows[0];
if (old) await db.query(`select vault.update_secret($1, $2)`, [old.id, secret]);
else await db.query(`select vault.create_secret($1, 't2u_cron_secret', 'Trucks2U: shared secret for the hourly reminder call')`, [secret]);
execSync('pbcopy', { input: secret });
const job = (await db.query(`select schedule, active from cron.job where jobname = 't2u-reminders'`).catch(() => ({ rows: [] }))).rows[0];
await db.end();
console.log('Secret saved in Supabase Vault and copied to your clipboard.');
console.log(job ? `Schedule: every hour (${job.schedule}), ${job.active ? 'on' : 'OFF'}; it sends at 6 PM California time.` : 'The hourly schedule is not set up yet: run npm run db:migrate.');
console.log('Now in Supabase: Edge Functions → Secrets → add CRON_SECRET and paste (⌘V).');
