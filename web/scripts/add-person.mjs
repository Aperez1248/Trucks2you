// Adds one person to Trucks2U, already approved, with their company (and truck), then prints a
// sign-in link to text them. Runs on this computer only, with the secret key from .env.local.
//
// Usage (npm run add-person -- …):
//   Foreman or office at a contractor:
//     --name "Jose Lopez" --email jose@example.com --phone 5105550111 --role contractor --company "Lucas Paving"
//   Trucker with their own truck:
//     --name "Marco Ruiz" --email marco@example.com --phone 5105550122 --role driver --company "Ruiz Trucking" --truck T-22:sd --plate 7HTR904
//   Fleet owner (more than one truck):
//     --name "Ray Delgado" --email ray@example.com --role owner --company "Delgado Hauling"
//   Driver hired by a fleet, on one of its trucks:
//     --name "Sam Diaz" --email sam@example.com --role driver --company "Delgado Hauling" --truck T-14:w10
//
// Add --link no to skip the sign-in link (someone who already has a password).
// Truck types: w10 = dump truck, sd = super dump. Running it again for the same email updates that person.
import { createClient } from '@supabase/supabase-js';
import { envLine } from './lib/db.mjs';

const SITE = 'https://aperez1248.github.io/Trucks2you/app/';
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const stop = (m) => { console.error(m); process.exit(1); };

const { name, email, phone = null, role, company, truck, plate = null } = args;
if (!name || !email || !role || !company) stop('Needs --name, --email, --role and --company. See the top of scripts/add-person.mjs for examples.');
if (!['contractor', 'driver', 'owner'].includes(role)) stop('--role is contractor, driver or owner.');
let unit = null, type = null;
if (truck) { [unit, type] = truck.split(':'); if (!['w10', 'sd'].includes(type)) stop('--truck is UNIT:TYPE, e.g. T-22:sd (w10 = dump truck, sd = super dump).'); }

const url = envLine('NEXT_PUBLIC_SUPABASE_URL'), key = envLine('SUPABASE_SECRET_KEY');
if (!url || !key?.startsWith('sb_secret_')) stop('SUPABASE_SECRET_KEY in .env.local is missing or not on one line.');
const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
const must = ({ data, error }, what) => { if (error) stop(`${what}: ${error.message}`); return data; };

// 1. The login (no password: they sign in with the link, then set one in the app)
const list = must(await sb.auth.admin.listUsers({ perPage: 1000 }), 'Looking up logins');
let user = list.users.find((x) => x.email?.toLowerCase() === email.toLowerCase());
if (!user) user = must(await sb.auth.admin.createUser({ email, email_confirm: true, user_metadata: { full_name: name } }), 'Making the login').user;

// 2. The company: found by name, or made (approved, since you're adding it yourself)
const kind = role === 'contractor' ? 'contractor' : 'owner';
let co = must(await sb.from('companies').select('id, kind').ilike('name', company).maybeSingle(), 'Looking up the company');
// a driver can work for a contractor that runs its own trucks (e.g. a Lucas Paving driver)
if (co && co.kind !== kind && !(role === 'driver' && co.kind === 'contractor')) stop(`${company} is already a ${co.kind} company, not ${kind}.`);
if (!co) co = must(await sb.from('companies').insert({ name: company, kind, status: 'approved', created_by: user.id }).select('id').single(), 'Making the company');

// 3. The profile, approved
must(await sb.from('profiles').upsert({ user_id: user.id, full_name: name, phone, email, role, company_id: co.id, status: 'approved' }), 'Saving the profile');

// 4. The truck, with this person driving it
if (unit) {
  const t = must(await sb.from('trucks').select('id').eq('company_id', co.id).eq('unit', unit).maybeSingle(), 'Looking up the truck');
  if (t) must(await sb.from('trucks').update({ type, driver_id: user.id, ...(plate ? { plate } : {}) }).eq('id', t.id), 'Updating the truck');
  else must(await sb.from('trucks').insert({ company_id: co.id, unit, type, plate, driver_id: user.id }), 'Adding the truck');
}

if (args.link === 'no') { console.log(`\n${name} is in: ${role} at ${company}${unit ? `, driving ${unit}` : ''}. No sign-in link made (--link no).`); process.exit(0); }

// 5. A one-time sign-in link to text them
const link = must(await sb.auth.admin.generateLink({ type: 'magiclink', email, options: { redirectTo: SITE } }), 'Making the sign-in link');
console.log(`\n${name} is in: ${role} at ${company}${unit ? `, driving ${unit}` : ''}.`);
console.log(`Text them this link to sign in (it works once, within 24 hours):\n\n${SITE}#login=${link.properties.hashed_token}\n`);
