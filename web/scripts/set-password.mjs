// Gives someone a temporary password, typed by you (hidden, never printed or saved).
// They sign in with their email and it, then change it in the app: Your account → Change password.
//   npm run set-password -- anthony@lucaspaving.com
import { createClient } from '@supabase/supabase-js';
import { envLine } from './lib/db.mjs';

const email = (process.argv[2] || '').trim().toLowerCase();
if (!email.includes('@')) { console.error('Usage: npm run set-password -- their@email.com'); process.exit(1); }

const ask = (q) => new Promise((done) => {
  process.stdout.write(q);
  const inp = process.stdin; let s = '';
  inp.setRawMode(true); inp.resume(); inp.setEncoding('utf8');
  const on = (ch) => {
    if (ch === '\r' || ch === '\n') { inp.setRawMode(false); inp.pause(); inp.off('data', on); process.stdout.write('\n'); done(s); }
    else if (ch === '\u0003') process.exit(1);
    else if (ch === '\u007f') s = s.slice(0, -1);
    else s += ch;
  };
  inp.on('data', on);
});

const sb = createClient(envLine('NEXT_PUBLIC_SUPABASE_URL'), envLine('SUPABASE_SECRET_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
const { data: list, error: e1 } = await sb.auth.admin.listUsers({ perPage: 1000 });
if (e1) { console.error(e1.message); process.exit(1); }
const user = list.users.find((u) => u.email?.toLowerCase() === email);
if (!user) { console.error(`No login for ${email}.`); process.exit(1); }

const a = await ask(`Temporary password for ${email} (hidden, 8+ characters): `);
const b = await ask('Type it again: ');
if (a.length < 8) { console.error('Use at least 8 characters.'); process.exit(1); }
if (a !== b) { console.error("The two don't match. Nothing changed."); process.exit(1); }
const { error } = await sb.auth.admin.updateUserById(user.id, { password: a, user_metadata: { ...user.user_metadata, pw_set: false } });
if (error) { console.error(error.message); process.exit(1); }
console.log(`Done. ${email} can sign in with that password now. To pick their own: tap their initials (top right) → Change password.`);
