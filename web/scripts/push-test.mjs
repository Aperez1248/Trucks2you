// Sends a test phone alert from this computer to everyone signed up under an email (or everyone, with --all).
// Uses the alert keys in "Trucks2U private keys/push-keys.txt" on the Desktop; nothing is printed or saved.
// Usage: npm run push-test -- al@lucaspaving.com
import webpush from 'web-push';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect } from './lib/db.mjs';

const who = process.argv[2];
if (!who) { console.error('Usage: npm run push-test -- someone@example.com   (or --all)'); process.exit(1); }
const keys = Object.fromEntries(readFileSync(join(homedir(), 'Desktop', 'Trucks2U private keys', 'push-keys.txt'), 'utf8')
  .split(/\r?\n/).filter((l) => /^VAPID_\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
if (!keys.VAPID_PUBLIC_KEY || !keys.VAPID_PRIVATE_KEY || !keys.VAPID_SUBJECT) { console.error('push-keys.txt is missing a VAPID line.'); process.exit(1); }
webpush.setVapidDetails(keys.VAPID_SUBJECT, keys.VAPID_PUBLIC_KEY, keys.VAPID_PRIVATE_KEY);

const db = await connect();
const { rows } = await db.query(
  `select s.endpoint, s.keys, p.full_name from public.push_subscriptions s join public.profiles p on p.user_id = s.user_id
   ${who === '--all' ? '' : 'where lower(p.email) = lower($1)'}`, who === '--all' ? [] : [who]);
if (!rows.length) { console.log('No phones signed up for alerts' + (who === '--all' ? '.' : ` for ${who}.`)); await db.end(); process.exit(0); }
for (const r of rows) {
  try {
    await webpush.sendNotification({ endpoint: r.endpoint, keys: r.keys }, JSON.stringify({ title: 'Trucks2U test', body: `Alerts work on this phone, ${r.full_name.split(' ')[0]}.`, url: './', tag: 'test' }), { TTL: 600 });
    console.log(`Sent to ${r.full_name}'s phone (${new URL(r.endpoint).host}).`);
  } catch (e) {
    console.log(`Couldn't reach ${r.full_name}'s phone: ${e.statusCode || ''} ${e.body || e.message}`);
    if (e.statusCode === 404 || e.statusCode === 410) { await db.query('delete from public.push_subscriptions where endpoint = $1', [r.endpoint]); console.log('That sign-up had expired and was removed.'); }
  }
}
await db.end();
