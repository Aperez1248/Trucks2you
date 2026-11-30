// Puts the Supabase secret key from your clipboard into .env.local (on one line) and checks that it works.
// The key is never printed. Usage: copy the key in Supabase, then run  npm run set-secret-key
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';

const file = new URL('../.env.local', import.meta.url);
const key = execSync('pbpaste').toString().replace(/\s+/g, '');   // drops any line breaks the copy picked up
if (!/^sb_secret_[A-Za-z0-9_-]{20,}$/.test(key)) {
  console.error('The clipboard does not hold a Supabase secret key (it should start with sb_secret_). Copy it again and rerun.');
  process.exit(1);
}

// Replace the key line, and drop a stray piece of an old key left on the line under it
const lines = readFileSync(file, 'utf8').split('\n');
const i = lines.findIndex((l) => l.startsWith('SUPABASE_SECRET_KEY='));
if (i < 0) { console.error('No SUPABASE_SECRET_KEY= line in .env.local.'); process.exit(1); }
lines[i] = 'SUPABASE_SECRET_KEY=' + key;
if (lines[i + 1] && lines[i + 1].trim() && !lines[i + 1].includes('=') && !lines[i + 1].startsWith('#')) lines.splice(i + 1, 1);
writeFileSync(file, lines.join('\n'));

const url = lines.find((l) => l.startsWith('NEXT_PUBLIC_SUPABASE_URL=')).split('=').slice(1).join('=').trim();
const { error } = await createClient(url, key, { auth: { persistSession: false } }).auth.admin.listUsers({ perPage: 1 });
console.log(error ? `Saved, but Supabase turned it down: ${error.message}` : 'Saved and working. The new key is in .env.local.');
execSync('pbcopy', { input: '' });   // clear the clipboard so the key isn't pasted somewhere by accident
