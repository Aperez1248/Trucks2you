// A new sign-in link for someone who already has a login (first time, or forgot their password).
// The link opens the app and signs in only when they tap Sign in, so a text-message preview can't use it up.
// It works once, within 24 hours; making a new one cancels the last one.
//   npm run link -- anthony@lucaspaving.com
import { createClient } from '@supabase/supabase-js';
import { envLine } from './lib/db.mjs';

const SITE = 'https://aperez1248.github.io/Trucks2you/app/';
const emails = process.argv.slice(2).map((e) => e.trim().toLowerCase()).filter(Boolean);
if (!emails.length) { console.error('Usage: npm run link -- their@email.com [another@email.com …]'); process.exit(1); }
const sb = createClient(envLine('NEXT_PUBLIC_SUPABASE_URL'), envLine('SUPABASE_SECRET_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
for (const email of emails) {
  const { data, error } = await sb.auth.admin.generateLink({ type: 'magiclink', email, options: { redirectTo: SITE } });
  console.log(error ? `${email}: ${error.message}` : `${email}\n${SITE}#login=${data.properties.hashed_token}\n`);
}
