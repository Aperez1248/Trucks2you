// Runs the migrations against an in-memory Postgres (PGlite) with small stand-ins for
// Supabase's auth schema, then checks the access rules for each kind of person.
// Usage: npm run test:db
import { freshDb } from './lib/pglite.mjs';

const db = await freshDb();
let failed = 0;
const check = (ok, msg) => { console.log(ok ? '  ok  ' : '  FAIL', msg); if (!ok) failed++; };

// ── People ─────────────────────────────────────────────────────────
const u = {
  contractor: '10000000-0000-0000-0000-000000000001',
  contractor2: '10000000-0000-0000-0000-000000000002',
  owner: '10000000-0000-0000-0000-000000000003',
  driver: '10000000-0000-0000-0000-000000000004',
  driver2: '10000000-0000-0000-0000-000000000005',
  newbie: '10000000-0000-0000-0000-000000000006',
  admin: '10000000-0000-0000-0000-000000000007',
};
const C1 = '00000000-0000-0000-0000-0000000000c1', C2 = '00000000-0000-0000-0000-0000000000c2', OW = '00000000-0000-0000-0000-0000000000f1';
const T1 = '00000000-0000-0000-0000-0000000000a1', T2 = '00000000-0000-0000-0000-0000000000a2', T3 = '00000000-0000-0000-0000-0000000000a3';
await db.exec(`
  insert into auth.users (id) values ${Object.values(u).map((x) => `('${x}')`).join(',')};
  insert into public.companies (id, kind, name, status) values
    ('${C1}', 'contractor', 'Lucas Paving', 'approved'), ('${C2}', 'contractor', 'Other Paving', 'approved'), ('${OW}', 'owner', 'Delgado Hauling', 'approved');
  insert into public.profiles (user_id, full_name, role, company_id, status) values
    ('${u.contractor}', 'Al', 'contractor', '${C1}', 'approved'),
    ('${u.contractor2}', 'Other', 'contractor', '${C2}', 'approved'),
    ('${u.owner}', 'Ray', 'owner', '${OW}', 'approved'),
    ('${u.driver}', 'Marco', 'driver', '${OW}', 'approved'),
    ('${u.driver2}', 'Sam', 'driver', null, 'approved'),
    ('${u.admin}', 'Admin', 'admin', null, 'approved');
  insert into public.trucks (id, company_id, unit, type, driver_id) values
    ('${T1}', '${OW}', 'T-14', 'w10', '${u.owner}'), ('${T2}', '${OW}', 'T-22', 'sd', '${u.driver}'), ('${T3}', '${OW}', 'T-30', 'sd', null);
  insert into public.haulers (contractor_id, company_id, kind, status) values ('${C1}', '${OW}', 'truck', 'approved'), ('${C2}', '${OW}', 'truck', 'approved');
`);

async function as(who, sql, params) {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${u[who]}';`);
  try { return await db.query(sql, params); }
  finally { await db.exec(`reset role; reset request.jwt.claim.sub;`); }
}
const fails = async (fn) => { try { await fn(); return false; } catch { return true; } };
const count = async (who, table, where = 'true') => (await as(who, `select count(*)::int c from public.${table} where ${where}`)).rows[0].c;

// ── Signing up ─────────────────────────────────────────────────────
await as('newbie', `insert into public.profiles (user_id, full_name, role, status) values ('${u.newbie}', 'New', 'driver', 'approved')`);
check((await db.query(`select status from public.profiles where user_id = $1`, [u.newbie])).rows[0].status === 'review', 'a new sign-up goes to review and cannot approve themselves');
check(await fails(() => as('newbie', `insert into public.profiles (user_id, role) values ('${u.driver2}', 'driver')`)), 'cannot create a profile for someone else');
await db.exec(`insert into auth.users (id) values ('10000000-0000-0000-0000-000000000099')`);
u.sneaky = '10000000-0000-0000-0000-000000000099';
check(await fails(() => as('sneaky', `insert into public.profiles (user_id, role, company_id) values ('${u.sneaky}', 'contractor', '${C1}')`)), "cannot sign up into someone else's company");
check(await fails(() => as('newbie', `update public.profiles set role = 'admin' where user_id = '${u.newbie}'`)), 'cannot make yourself an admin');
check(await fails(() => as('newbie', `update public.profiles set status = 'approved' where user_id = '${u.newbie}'`)), 'cannot approve yourself later either');
await as('newbie', `update public.profiles set full_name = 'Newbie Two', phone = '5105550100' where user_id = '${u.newbie}'`);
check((await db.query(`select full_name from public.profiles where user_id = $1`, [u.newbie])).rows[0].full_name === 'Newbie Two', 'you can edit your own name and phone');
check(await fails(() => as('newbie', `update public.profiles set company_id = '${C1}' where user_id = '${u.newbie}'`)), 'cannot join a company you did not create');
await as('newbie', `insert into public.companies (kind, name, status) values ('owner', 'Newbie Trucking', 'approved')`);
const nc = (await db.query(`select id, status, created_by from public.companies where name = 'Newbie Trucking'`)).rows[0];
check(nc.status === 'review' && nc.created_by === u.newbie, 'a new company starts in review, owned by its creator');
await as('newbie', `update public.profiles set company_id = '${nc.id}' where user_id = '${u.newbie}'`);
check(await count('newbie', 'companies', `id = '${nc.id}'`) === 1, 'you can join and see the company you created');
check(await fails(() => as('newbie', `update public.companies set status = 'approved' where id = '${nc.id}'`)), 'cannot approve your own company');

// ── Jobs ───────────────────────────────────────────────────────────
const job = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, plant_id, day)
  values ('${C1}', 'Main St', 'Main St & Oak', 37.79, -122.25, 'P03', current_date + 1) returning id, ref`)).rows[0];
check(/^J-\d+$/.test(job.ref), 'a new job gets a J- number: ' + job.ref);
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${job.id}', 'w10', 1), ('${job.id}', 'sd', 1)`);
check(await fails(() => as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day) values ('${C2}', 'x', 'x', 0, 0, current_date)`)), 'contractors cannot post jobs for another company');
check(await fails(() => as('driver', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day) values ('${OW}', 'x', 'x', 0, 0, current_date)`)), 'drivers cannot post jobs');
check(await count('contractor2', 'jobs') === 0, 'another contractor does not see our jobs');
check(await count('driver', 'jobs') === 1, 'an approved driver sees open jobs');
check(await count('driver', 'job_needs') === 2, 'and what trucks they need');
check(await count('newbie', 'jobs') === 0, 'someone still being checked does not see jobs');
const up = await as('driver', `update public.jobs set name = 'Hacked' where id = '${job.id}' returning id`);
check(up.rows.length === 0, 'drivers cannot change jobs');

// ── Taking spots ───────────────────────────────────────────────────
check(await fails(() => as('driver', `insert into public.assignments (job_id, truck_id, company_id, truck_type) values ('${job.id}', '${T2}', '${OW}', 'sd')`)), 'nobody adds themselves to a job directly');
check(await fails(() => as('driver', `select public.accept_job('${job.id}', '${T1}')`)), "a driver cannot send someone else's truck");
check(await fails(() => as('newbie', `select public.accept_job('${job.id}', '${T2}')`)), 'someone still being checked cannot take a job');
const a1 = (await as('driver', `select public.accept_job('${job.id}', '${T2}') as id`)).rows[0].id;
check(!!a1, 'a driver takes a spot with their own truck');
check(await fails(() => as('owner', `select public.accept_job('${job.id}', '${T3}')`)), 'no spots left for super dumpers: the next one is turned away');
check(await fails(() => as('driver', `select public.accept_job('${job.id}', '${T2}')`)), 'the same truck cannot take two spots');
await as('owner', `select public.accept_job('${job.id}', '${T1}')`);
check((await db.query(`select status from public.jobs where id = $1`, [job.id])).rows[0].status === 'booked', 'when every spot is filled the job is booked');
check(await count('driver2', 'jobs') === 0, 'a booked job leaves the open list for other drivers');
check(await count('driver', 'jobs') === 1, 'but the drivers on it still see it');

// a second job the same day for the same truck
const job2 = (await as('contractor2', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day) values ('${C2}', 'Other', 'x', 0, 0, current_date + 1) returning id`)).rows[0];
await as('contractor2', `insert into public.job_needs (job_id, truck_type, count) values ('${job2.id}', 'sd', 2)`);
check(await fails(() => as('driver', `select public.accept_job('${job2.id}', '${T2}')`)), 'a truck cannot take two jobs on the same day');

// ── Seeing each other ──────────────────────────────────────────────
check(await count('contractor', 'profiles', `user_id = '${u.driver}'`) === 1, "the contractor sees the drivers on their job");
check(await count('contractor', 'profiles', `user_id = '${u.driver2}'`) === 0, 'but not drivers who are not on their jobs');
check(await count('contractor', 'trucks', `id in ('${T1}', '${T2}')`) === 2, 'the contractor sees the trucks on their job');
check(await count('contractor2', 'assignments') === 0, "another contractor doesn't see who is on our job");
check(await count('owner', 'assignments') === 2, "the truck owner sees their trucks' spots");

// ── The day: tickets, events, dispatch notes ───────────────────────
await as('driver', `insert into public.tickets (assignment_id, no, tons) values ('${a1}', '448712', 18.6)`);
await as('driver', `insert into public.events (assignment_id, kind, source) values ('${a1}', 'clock_in', 'gps')`);
check(await count('contractor', 'tickets') === 1 && await count('contractor', 'events') === 1, 'the contractor sees load tickets and the day\'s events');
check(await fails(() => as('driver2', `insert into public.tickets (assignment_id, no) values ('${a1}', 'x')`)), 'nobody else can add tickets to that spot');
await as('contractor', `insert into public.job_updates (job_id, text) values ('${job.id}', 'Staging moved to Oak Ave')`);
check(await count('driver', 'job_updates') === 1, 'drivers on the job see dispatch notes');
check(await count('driver2', 'job_updates') === 0, 'drivers not on the job do not');
check(await fails(() => as('driver', `insert into public.job_updates (job_id, text) values ('${job.id}', 'x')`)), 'drivers cannot post dispatch notes');

// ── Phone notifications ────────────────────────────────────────────
await as('driver', `insert into public.push_subscriptions (endpoint, user_id, keys) values ('https://push.example/1', '${u.driver}', '{}')`);
check(await count('driver', 'push_subscriptions') === 1, 'you save your own phone for notifications');
check(await count('contractor', 'push_subscriptions') === 0, "nobody sees anyone else's phones");
check(await fails(() => as('driver2', `insert into public.push_subscriptions (endpoint, user_id, keys) values ('https://push.example/2', '${u.driver}', '{}')`)), "cannot add a phone to someone else's account");

// ── Pilot: places, job details, tickets, trip changes ──────────────
check(await count('driver', 'plants') === 28, 'everyone sees the shared list of plants and dump sites');
check(await fails(() => as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${job.id}', 'transfer', 1)`)), 'only dump trucks and super dumps for now');
const mine = (await as('contractor', `insert into public.plants (name, addr, lat, lng, site, use_for, company_id) values ('Our yard', '1 Yard Rd, Hayward', 37.6, -122.1, 'custom', 'dump', '${C1}') returning id`)).rows[0].id;
check(/^X/.test(mine), 'a contractor saves their own dump site');
check(await count('contractor2', 'plants', `id = '${mine}'`) === 0, "other contractors don't see it");
check(await fails(() => as('contractor', `insert into public.plants (name, addr, lat, lng, site, company_id) values ('x', 'x', 0, 0, 'custom', '${C2}')`)), "nobody saves a site for another company");
check(await fails(() => as('driver', `insert into public.plants (name, addr, lat, lng) values ('x', 'x', 0, 0)`)), 'nobody adds to the shared list');
const off = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, plant_id, day, kind, material, site_note, steps, boost)
  values ('${C1}', 'Off haul', 'Main St', 37.79, -122.25, '${mine}', current_date + 2, 0, 'Dirt', 'Dump ticket required', array['Load dirt at the job site', 'Weigh in first', 'Dump at Our yard'], 10) returning id`)).rows[0];
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${off.id}', 'sd', 1)`);
check(await count('driver', 'plants', `id = '${mine}'`) === 0, "drivers don't see a company's saved site before they're on the job");
check(await fails(() => as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day, kind) values ('${C1}', 'x', 'x', 0, 0, current_date, 7)`)), 'job type must be one of the four');
await as('driver', `insert into public.tickets (assignment_id, no, tons, site) values ('${a1}', '448713', 18.1, 'Gallagher & Burk')`);
check((await db.query(`select site from public.tickets where no = '448713'`)).rows[0].site === 'Gallagher & Burk', 'a load ticket keeps its dump site');
const upd = (await as('contractor', `insert into public.job_updates (job_id, text, kind) values ('${job.id}', 'Trip changed: dump at Davis Street', 'trip') returning id`)).rows[0].id;
await as('driver', `select public.mark_update_read(${upd})`);
check((await db.query(`select read_by from public.job_updates where id = $1`, [upd])).rows[0].read_by.includes(u.driver), 'a driver taps Got it on a trip change');
check(await fails(() => as('driver2', `select public.mark_update_read(${upd})`)), "a driver who isn't on the job can't");
check(await fails(() => as('driver', `update public.job_updates set text = 'x' where id = ${upd}`)) || (await db.query(`select text from public.job_updates where id = $1`, [upd])).rows[0].text !== 'x', "drivers can't change what dispatch wrote");

// ── Drivers accept, leave, plant starts ────────────────────────────
const C1T = '00000000-0000-0000-0000-0000000000a4';
await db.exec(`insert into public.trucks (id, company_id, unit, type, driver_id) values ('${C1T}', '${C1}', 'DT01', 'w10', '${u.contractor}')`);
const pj = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day, kind, plant_start) values ('${C1}', 'Paving', 'x', 0, 0, public.t2u_today() + 3, 2, 1) returning id`)).rows[0];
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${pj.id}', 'w10', 1), ('${pj.id}', 'sd', 1)`);
const pa = (await as('contractor', `select public.accept_job('${pj.id}', '${C1T}') as id`)).rows[0].id;
check(!!pa, "a foreman who also drives accepts with their company's truck");
check((await db.query(`select start_at from public.assignments where id = $1`, [pa])).rows[0].start_at === 'plant', 'the first truck in fills the plant start');
const pb = (await as('driver', `select public.accept_job('${pj.id}', '${T2}') as id`)).rows[0].id;
check((await db.query(`select start_at from public.assignments where id = $1`, [pb])).rows[0].start_at === 'site', 'the next one starts at the job site');
check((await db.query(`select status from public.jobs where id = $1`, [pj.id])).rows[0].status === 'booked', 'both spots filled: booked');
check(await fails(() => as('driver2', `select public.leave_job('${pb}')`)), "nobody else can give your spot away");
await as('driver', `update public.assignments set confirmed = true where id = '${pb}'`);
check((await db.query(`select confirmed from public.assignments where id = $1`, [pb])).rows[0].confirmed === true, 'a driver confirms the night before');
await as('driver', `select public.leave_job('${pb}')`);
check((await db.query(`select status from public.jobs where id = $1`, [pj.id])).rows[0].status === 'searching', "a driver who can't make it gives the spot back and the job opens again");
check(await count('driver', 'jobs', `id = '${pj.id}'`) === 1, 'the open job shows for drivers again');

// ── The work day: clock in, tickets with photos, clock out ─────────
const tj = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day, kind) values ('${C1}', 'Today', 'x', 0, 0, public.t2u_today(), 0) returning id`)).rows[0];
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${tj.id}', 'sd', 1)`);
const ta = (await as('driver', `select public.accept_job('${tj.id}', '${T2}') as id`)).rows[0].id;
check(await fails(() => as('driver2', `select public.clock_in('${ta}')`)), "nobody clocks in someone else's truck");
check(await fails(() => as('driver', `select public.clock_in('${pb}')`)), 'no clocking in on a spot you gave back');
await as('driver', `select public.clock_in('${ta}', 37.8, -122.2)`);
const ci = (await db.query(`select status, check_in from public.assignments where id = $1`, [ta])).rows[0];
check(ci.status === 'onsite' && !!ci.check_in, 'a driver clocks in on the day of the job');
check((await db.query(`select source from public.events where assignment_id = $1 and kind = 'clock_in'`, [ta])).rows[0].source === 'gps', 'clocking in with the phone location is marked GPS');
check(await fails(() => as('driver', `select public.clock_in('${ta}')`)), "can't clock in twice");
await as('driver', `insert into storage.objects (bucket_id, name) values ('tickets', '${ta}/t1.jpg')`);
check((await as('contractor', `select count(*)::int c from storage.objects where bucket_id = 'tickets'`)).rows[0].c === 1, 'the foreman sees the ticket photo');
check((await as('contractor2', `select count(*)::int c from storage.objects where bucket_id = 'tickets'`)).rows[0].c === 0, "another contractor doesn't");
check(await fails(() => as('driver2', `insert into storage.objects (bucket_id, name) values ('tickets', '${ta}/x.jpg')`)), "nobody adds photos to someone else's truck");
check(await fails(() => as('driver', `insert into storage.objects (bucket_id, name) values ('tickets', 'not-a-job/x.jpg')`)), 'photos only go in a real job folder');
await db.exec(`update public.assignments set check_in = now() - interval '8 hours 10 minutes' where id = '${ta}'`);
await as('driver', `insert into public.events (assignment_id, kind, note) values ('${ta}', 'status:0', 'Loaded')`);
await as('driver', `insert into public.events (assignment_id, kind, lat, lng, source) values ('${ta}', 'gps', 37.8, -122.2, 'gps')`);
check(await count('contractor', 'events', `kind = 'gps'`) === 1, 'the foreman sees where the truck was last seen');
check(await fails(() => as('driver', `insert into public.events (assignment_id, kind) values ('${ta}', 'anything')`)), 'only the event kinds the app uses');
await db.exec(`insert into public.events (assignment_id, kind, at) values ('${ta}', 'break_start', now() - interval '3 hours'), ('${ta}', 'break_end', now() - interval '2 hours 30 minutes'), ('${ta}', 'break_start', now() - interval '15 minutes')`);
const hrs = (await as('driver', `select public.clock_out('${ta}') as h`)).rows[0].h;
check(Number(hrs) === 7.5, 'clocking out takes breaks off (30 min, plus one still open for 15): 8 h 10 m - 45 m = ' + hrs);
check((await db.query(`select count(*)::int c from public.events where assignment_id = $1 and kind = 'break_end'`, [ta])).rows[0].c === 2, 'an open break ends at clock-out');
check(await fails(() => as('driver', `select public.clock_out('${ta}')`)), "can't clock out twice");
check(await fails(() => as('driver', `select public.clock_in('${pa}')`)), "can't clock in before the job's day");

check(await fails(() => as('driver2', `insert into public.events (assignment_id, kind, lat, lng, source) values ('${ta}', 'gps', 37.8, -122.2, 'gps')`)), "nobody sends locations for someone else's truck");

// ── Undo a status tap ──────────────────────────────────────────────
const tapId = (await db.query(`select id from public.events where assignment_id = $1 and kind = 'status:0' limit 1`, [ta])).rows[0].id;
await as('driver2', `delete from public.events where id = ${tapId}`);
check(await count('contractor', 'events', `id = ${tapId}`) === 1, "nobody else can undo a driver's tap");
await as('driver', `delete from public.events where kind = 'clock_in' and assignment_id = '${ta}'`);
check(await count('contractor', 'events', `kind = 'clock_in' and assignment_id = '${ta}'`) === 1, "undo is only for status taps, not clock-in");
await as('driver', `delete from public.events where id = ${tapId}`);
check(await count('contractor', 'events', `id = ${tapId}`) === 0, 'a driver undoes their own recent tap');

// ── No signal: times sent later ────────────────────────────────────
const oj = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day, kind) values ('${C1}', 'Offline', 'x', 0, 0, public.t2u_today(), 0) returning id`)).rows[0];
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${oj.id}', 'w10', 1)`);
await db.exec(`update public.trucks set driver_id = '${u.driver2}' where id = '${C1T}'`);
await db.exec(`update public.profiles set company_id = '${C1}' where user_id = '${u.driver2}'`);
const oa = (await as('driver2', `select public.accept_job('${oj.id}', '${C1T}') as id`)).rows[0].id;
check(await fails(() => as('driver2', `select public.clock_in('${oa}', null, null, now() - interval '13 hours')`)), "a time sent later can't be more than 12 hours old");
check(await fails(() => as('driver2', `select public.clock_in('${oa}', null, null, now() + interval '1 hour')`)), "or in the future");
await as('driver2', `select public.clock_in('${oa}', null, null, now() - interval '3 hours')`);
const oci = (await db.query(`select check_in < now() - interval '2 hours 59 minutes' as ok from public.assignments where id = $1`, [oa])).rows[0].ok;
check(oci, 'clocking in with no signal keeps the real time');
check(/no signal/.test((await db.query(`select note from public.events where assignment_id = $1 and kind = 'clock_in'`, [oa])).rows[0].note), 'and notes it was sent later');
check(await fails(() => as('driver2', `select public.clock_out('${oa}', null, null, now() - interval '4 hours')`)), "clock-out can't be before clock-in");
const oh = (await as('driver2', `select public.clock_out('${oa}', null, null, now() - interval '30 minutes') as h`)).rows[0].h;
check(Number(oh) === 2.5, 'clocking out later with the real time: 2.5 hours = ' + oh);
await db.exec(`update public.trucks set driver_id = '${u.contractor}' where id = '${C1T}'; update public.profiles set company_id = null where user_id = '${u.driver2}'`);

// ── Approve the day ────────────────────────────────────────────────
check((await db.query(`select break_min from public.assignments where id = $1`, [ta])).rows[0].break_min === 45, 'clock-out keeps the break minutes');
check(await fails(() => as('driver', `select public.fix_hours('${ta}', now() - interval '9 hours', now(), 30, 'x')`)), "drivers can't fix their own hours");
check(await fails(() => as('contractor', `select public.fix_hours('${ta}', now() - interval '9 hours', now(), 30, '')`)), 'fixing hours needs a reason');
const fx = (await as('contractor', `select public.fix_hours('${ta}', now() - interval '9 hours', now(), 30, 'Forgot to clock out at the plant') as h`)).rows[0].h;
check(Number(fx) === 8.5, 'the foreman fixes the times: 9 h minus a 30 min break = ' + fx);
check(/Forgot to clock out/.test((await db.query(`select note from public.events where assignment_id = $1 and kind = 'adjust'`, [ta])).rows[0].note), 'the change and the reason are kept');
// ── Fixing tickets later: after clock-out, until the day is approved ──
await as('driver', `insert into public.tickets (assignment_id, no, tons) values ('${ta}', '55001', 18.2)`);
check((await db.query(`select count(*)::int c from public.tickets where assignment_id = $1 and no = '55001'`, [ta])).rows[0].c === 1, 'after clocking out, the driver adds a missed ticket');
await as('driver', `update public.tickets set no = '55002', tons = 19.4 where assignment_id = '${ta}' and no = '55001'`);
const fxt = (await db.query(`select no, tons from public.tickets where assignment_id = $1 and no = '55002'`, [ta])).rows[0];
check(fxt && Number(fxt.tons) === 19.4, 'and fixes its number and tons');
await as('driver2', `update public.tickets set tons = 1 where assignment_id = '${ta}'`).catch(() => {});
check(Number((await db.query(`select tons from public.tickets where assignment_id = $1 and no = '55002'`, [ta])).rows[0].tons) === 19.4, "nobody else can change that driver's tickets");
check(await fails(() => as('driver', `update public.tickets set assignment_id = '${a1}' where assignment_id = '${ta}' and no = '55002'`)), "a ticket can't be moved to another truck");
await as('contractor', `select public.approve_job('${tj.id}')`);
check((await db.query(`select status, approved_by from public.jobs where id = $1`, [tj.id])).rows[0].status === 'approved', 'the foreman approves the day');
check(await fails(() => as('driver', `insert into public.tickets (assignment_id, no) values ('${ta}', 'late')`)), 'an approved day is locked: no new tickets');
check(await fails(() => as('driver', `update public.tickets set tons = 1 where assignment_id = '${ta}'`)), 'and no fixing tickets');
check(await fails(() => as('contractor', `select public.fix_hours('${ta}', now() - interval '8 hours', now(), 0, 'x')`)), 'and no time changes');
await as('contractor', `select public.reopen_job('${tj.id}')`);
check((await db.query(`select status from public.jobs where id = $1`, [tj.id])).rows[0].status === 'done', 'the foreman can reopen it');
check(await fails(() => as('contractor', `select public.approve_job('${pj.id}')`)), "can't approve while a truck hasn't clocked out");
check(await fails(() => as('contractor2', `select public.approve_job('${tj.id}')`)), "another contractor can't approve our job");
check(await fails(() => as('driver', `update public.assignments set hours = 12 where id = '${ta}'`)), "a driver can't change their own hours directly");
check(await fails(() => as('contractor', `update public.assignments set hours = 12 where id = '${ta}'`)), 'the foreman changes hours only through Fix times');
check(await fails(() => as('driver', `update public.assignments set start_at = 'plant' where id = '${ta}'`)), "drivers don't pick where they start");
check(await fails(() => as('contractor', `update public.jobs set status = 'approved' where id = '${pj.id}'`)), 'approving only through Approve (it checks every truck)');
await as('contractor', `update public.jobs set status = 'cancelled' where id = '${pj.id}'`);
check((await db.query(`select status from public.jobs where id = $1`, [pj.id])).rows[0].status === 'cancelled', 'the foreman can still cancel a job');

// ── Projects ───────────────────────────────────────────────────────
const prj = (await as('contractor', `insert into public.projects (company_id, name, customer, plan) values ('${C1}', 'Main St overlay', 'City of Oakland', array[public.t2u_today() + 5]) returning id`)).rows[0].id;
check(!!prj, 'a foreman starts a project with a planned day');
await as('contractor', `update public.jobs set project_id = '${prj}' where id = '${job.id}'`);
check((await db.query(`select project_id from public.jobs where id = $1`, [job.id])).rows[0].project_id === prj, 'and puts a job in it');
check(await count('contractor2', 'projects') === 0, "another contractor doesn't see our projects");
check(await count('driver', 'projects') === 0, "drivers don't see them either");
check(await fails(() => as('driver', `insert into public.projects (company_id, name) values ('${OW}', 'x')`)), "drivers can't make projects");
const p2 = (await as('contractor2', `insert into public.projects (company_id, name) values ('${C2}', 'Theirs') returning id`)).rows[0].id;
check(await fails(() => as('contractor', `update public.jobs set project_id = '${p2}' where id = '${job.id}'`)), "a job can't go in another company's project");
check(await fails(() => as('contractor', `insert into public.projects (company_id, name) values ('${C2}', 'Sneaky')`)), "nobody makes projects for another company");

// ── Team: invites, trucks, people ──────────────────────────────────
const inv = (await as('contractor', `insert into public.invites (company_id, full_name, phone, role, truck_id) values ('${C1}', 'Joe Rivera', '9255550101', 'driver', '${C1T}') returning code`)).rows[0].code;
check(/^[0-9A-F]{8}$/.test(inv), 'a foreman makes an invite link: ' + inv);
check(await fails(() => as('driver', `insert into public.invites (company_id, full_name) values ('${C1}', 'x')`)), "drivers can't make invites");
check(await count('contractor2', 'invites') === 0, "another contractor doesn't see our invites");
await db.exec(`insert into auth.users (id, email) values ('10000000-0000-0000-0000-000000000077', 'joe@example.com')`); u.joe = '10000000-0000-0000-0000-000000000077';
check(JSON.parse(JSON.stringify((await as('joe', `select public.invite_info('${inv.toLowerCase()}') as i`)).rows[0].i)).company === 'Lucas Paving', 'the invite shows who it is from, before joining');
await as('joe', `select public.join_company('${inv}')`);
const joe = (await db.query(`select role, status, company_id from public.profiles where user_id = $1`, [u.joe])).rows[0];
check(joe.status === 'approved' && joe.company_id === C1 && joe.role === 'driver', 'opening the link puts them in the company, approved');
check((await db.query(`select driver_id from public.trucks where id = $1`, [C1T])).rows[0].driver_id === u.joe, 'and on their truck');
check(await fails(() => as('sneaky', `select public.join_company('${inv}')`)), 'an invite works once');
check(await fails(() => as('joe', `update public.profiles set role = 'contractor' where user_id = '${u.joe}'`)), "they still can't change their own role");
await as('contractor', `insert into public.trucks (company_id, unit, type, plate) values ('${C1}', 'DT05', 'sd', '8ABC123')`);
check(await count('contractor', 'trucks', `unit = 'DT05'`) === 1, 'a foreman adds a truck');
check(await fails(() => as('contractor', `update public.trucks set driver_id = '${u.driver2}' where unit = 'DT05'`)), "a truck only goes to someone in the company");
await as('contractor', `update public.profiles set phone = '9255550199' where user_id = '${u.joe}'`);
check((await db.query(`select phone from public.profiles where user_id = $1`, [u.joe])).rows[0].phone === '9255550199', "a foreman fixes a driver's phone");
check(await fails(() => as('contractor', `update public.profiles set status = 'suspended' where user_id = '${u.joe}'`)), 'removing goes through Remove');
await as('contractor', `select public.team_remove('${u.joe}')`);
check((await db.query(`select status from public.profiles where user_id = $1`, [u.joe])).rows[0].status === 'suspended', 'a foreman removes someone');
check(await fails(() => as('contractor2', `select public.team_remove('${u.contractor}')`)), "nobody removes people from another company");

// ── Admins ─────────────────────────────────────────────────────────
check(await count('admin', 'jobs') === 6 && await count('admin', 'profiles') === 8, 'admins see everyone and every job');
await as('admin', `update public.profiles set status = 'approved' where user_id = '${u.newbie}'`);
check((await db.query(`select status from public.profiles where user_id = $1`, [u.newbie])).rows[0].status === 'approved', 'admins approve people');

// ── Who starts where ───────────────────────────────────────────────
const LX1 = '00000000-0000-0000-0000-0000000000b1', LX2 = '00000000-0000-0000-0000-0000000000b2';
await db.exec(`insert into public.trucks (id, company_id, unit, type) values ('${LX1}', '${C1}', 'LX1', 'w10'), ('${LX2}', '${C1}', 'LX2', 'w10')`);
const sj = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, plant_id, day)
  values ('${C1}', 'Lafayette', 'Mt Diablo Blvd', 37.89, -122.12, 'P03', current_date + 5) returning id`)).rows[0].id;
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${sj}', 'w10', 3)`);
const ln = (await as('contractor', `insert into public.job_starts (job_id, seq, truck_type, truck_id, start_at, start_time, start_name) values
  ('${sj}', 0, 'w10', '${LX1}', 'plant', '06:00', 'County Asphalt'), ('${sj}', 1, 'w10', '${LX2}', 'place', '06:15', 'Lucas yard'), ('${sj}', 2, 'w10', null, 'site', '07:00', null) returning id`)).rows.map(r => r.id);
check(ln.length === 3, 'a foreman lists who starts where, line by line');
check(await fails(() => as('contractor2', `insert into public.job_starts (job_id, truck_type) values ('${sj}', 'w10')`)), "nobody adds lines to another company's job");
check(await fails(() => as('owner', `select public.book_line('${ln[0]}', '${LX1}')`)), "only the job's foreman books a named truck");
check(await fails(() => as('contractor', `select public.book_line('${ln[0]}', '${T1}')`)), "a foreman can only name the company's own trucks");
const b1 = (await as('contractor', `select public.book_line('${ln[0]}', '${LX1}') as id`)).rows[0].id;
await as('contractor', `select public.book_line('${ln[1]}', '${LX2}')`);
const ab1 = (await db.query(`select start_at, start_time::text t, start_name, confirmed from public.assignments where id = $1`, [b1])).rows[0];
check(ab1.start_at === 'plant' && ab1.t === '06:00:00' && ab1.start_name === 'County Asphalt' && !ab1.confirmed, 'a named truck is booked with its own place and time, waiting to confirm');
check(await fails(() => as('contractor', `select public.book_line('${ln[0]}', '${LX1}')`)), 'a line holds one truck');
const soa = (await as('owner', `select public.accept_job('${sj}', '${T1}') as id`)).rows[0].id;
const sao = (await db.query(`select start_at, start_time::text t from public.assignments where id = $1`, [soa])).rows[0];
check(sao.start_at === 'site' && sao.t === '07:00:00', 'a driver accepting gets the open line: job site at 7:00');
check((await db.query(`select status from public.jobs where id = $1`, [sj])).rows[0].status === 'booked', 'every line filled: the job is booked');
const sj2 = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day) values ('${C1}', 'Other', 'Other', 0, 0, current_date + 5) returning id`)).rows[0].id;
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${sj2}', 'w10', 1)`);
const l2 = (await as('contractor', `insert into public.job_starts (job_id, truck_type, truck_id) values ('${sj2}', 'w10', '${LX1}') returning id`)).rows[0].id;
check(await fails(() => as('contractor', `select public.book_line('${l2}', '${LX1}')`)), 'a truck already booked that day cannot be named on another job');
await as('contractor', `select public.set_line('${ln[0]}', 'plant', '05:45', 'County Asphalt', null, null, null)`);
check((await db.query(`select start_time::text t from public.assignments where id = $1`, [b1])).rows[0].t === '05:45:00', "changing a line's time changes the booked truck's time");
check(await fails(() => as('owner', `select public.set_line('${ln[2]}', 'site', '05:00', null, null, null, null)`)), 'only the foreman changes a line');
check(await fails(() => as('owner', `update public.assignments set start_time = '05:00' where id = '${soa}'`)), "a driver cannot change their own start time");
const b2 = (await db.query(`select assignment_id from public.job_starts where id = $1`, [ln[1]])).rows[0].assignment_id;
await as('contractor', `select public.leave_job('${b2}')`);
const lf = (await db.query(`select truck_id, assignment_id, start_name from public.job_starts where id = $1`, [ln[1]])).rows[0];
check(lf.truck_id === null && lf.assignment_id === null && lf.start_name === 'Lucas yard', "can't make it: the named line opens up with the same place and time");
check((await db.query(`select status from public.jobs where id = $1`, [sj])).rows[0].status === 'searching', 'and the job takes trucks again');
const lj = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day) values ('${C1}', 'Held', 'Held', 0, 0, current_date + 6) returning id`)).rows[0].id;
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${lj}', 'w10', 1)`);
await as('contractor', `insert into public.job_starts (job_id, truck_type, truck_id) values ('${lj}', 'w10', '${LX2}')`);
check(await fails(() => as('owner', `select public.accept_job('${lj}', '${T1}')`)), 'a spot named for one truck is not open to others');

// ── Outside trucks: a group, its owner-operators, paperwork and approval ──
{
const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
Object.assign(u, { ray: '20000000-0000-0000-0000-000000000001', sam: '20000000-0000-0000-0000-000000000002', eve: '20000000-0000-0000-0000-000000000003' });
await db.exec(`insert into auth.users (id) values ('${u.ray}'), ('${u.sam}'), ('${u.eve}')`);
const inv = async (who, co, kind, role, name, cn = null) => (await as(who, `insert into public.invites (company_id, kind, role, full_name, company_name) values ('${co}', '${kind}', '${role}', '${name}', ${cn ? `'${cn}'` : 'null'}) returning code`)).rows[0].code;
const gi = await inv('contractor', C1, 'group', 'broker', 'Ray D', 'Ray Group');
await as('ray', `select public.join_company('${gi}')`);
const G = (await q1(`select company_id from public.profiles where user_id = $1`, [u.ray])).company_id;
check((await q1(`select kind, status from public.haulers where company_id = $1`, [G])).status === 'approved', 'a group joins from the invite with its own company');
check(G !== C1 && await count('ray', 'projects') === 0, 'and sees none of our projects');
check(await fails(() => inv('ray', G, 'group', 'broker', 'x', 'y')) && await fails(() => inv('ray', G, 'team', 'contractor', 'x')) && await fails(() => inv('ray', C1, 'truck', 'driver', 'x')), 'a group can only invite drivers, into its own group');
const si = await inv('ray', G, 'truck', 'driver', 'Sam O');
await as('sam', `select public.join_company('${si}')`);
await as('sam', `select public.join_company('${si}')`);
const SC = (await q1(`select company_id from public.profiles where user_id = $1`, [u.sam])).company_id;
const link = () => q1(`select * from public.haulers where company_id = $1 and contractor_id = $2`, [SC, C1]);
check((await link()).status === 'setup' && (await link()).group_id === G && SC !== G, 'an owner-operator is their own company, linked through the group, not approved');
check((await q1(`select count(*)::int c from public.companies where created_by = $1`, [u.sam])).c === 1, 'opening the invite twice makes one company');
const oj = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day) values ('${C1}', 'Out', 'Out', 0, 0, current_date + 9) returning id`)).rows[0].id;
await as('contractor', `insert into public.job_needs (job_id, truck_type, count) values ('${oj}', 'w10', 2)`);
const sees = (who) => count(who, 'jobs', `id = '${oj}'`);
check(await sees('sam') === 0 && (await as('sam', `select * from public.open_spots()`)).rows.length === 0, 'before approval they see no open jobs');
await as('sam', `select public.save_my_truck('Sam Trucking', 't-9', 'w10', '8abc123')`);
const ST = (await q1(`select id from public.trucks where company_id = $1`, [SC])).id;
check(await fails(() => as('sam', `select public.accept_job('${oj}', '${ST}')`)), 'and cannot take one by its id either');
check(await fails(() => as('sam', `update public.haulers set status = 'approved' where company_id = '${SC}'`)) && await fails(() => as('sam', `insert into public.hauler_docs (company_id, kind) values ('${SC}', 'w9')`)), 'nobody approves themselves or edits paperwork around the steps');
check(await fails(() => as('sam', `select public.send_setup(true)`)), "paperwork can't be sent while something is missing");
const save = (k, v, amt, exp, file) => as('sam', `select public.save_vet($1, $2, $3, $4, $5)`, [k, v, amt, exp, file]);
const day = async (n) => (await q1(`select (current_date + $1::int)::text d`, [n])).d, far = await day(200);
check(await fails(() => save('insurance', null, 1000000, far, `${C1}/x.jpg`)), "a file in someone else's folder is refused");
await save('insurance', null, 500000, far, `${SC}/ins.jpg`); await save('permit', 'CA123', null, far, null); await save('usdot', '123', null, null, null);
await save('wcomp', 'none', null, null, null); await save('license', null, null, far, null); await save('medical', null, null, far, null);
await save('registration', null, null, far, null); await save('w9', 'yes', null, null, null); await save('drug', 'Consortium', null, null, null);
check(await fails(() => as('contractor', `select public.approve_hauler('${SC}')`)), "a driver who hasn't sent their paperwork can't be approved");
check(await fails(() => as('sam', `select public.send_setup(false)`)), 'location sharing has to be agreed to');
await as('sam', `select public.send_setup(true)`);
check((await link()).status === 'review' && await sees('sam') === 0, 'sent for review, still no jobs');
check(await count('contractor', 'hauler_docs', `company_id = '${SC}'`) === 9 && await count('ray', 'hauler_docs') === 0 && await count('contractor2', 'hauler_docs') === 0, 'the foreman sees the paperwork; the group and other contractors do not');
await as('sam', `insert into storage.objects (bucket_id, name) values ('vetting', '${SC}/ins.jpg')`);
const files = async (who) => (await as(who, `select count(*)::int c from storage.objects where bucket_id = 'vetting'`)).rows[0].c;
check(await files('contractor') === 1 && await files('ray') === 0 && await files('contractor2') === 0 && await files('sam') === 1, 'same for the files');
check(await fails(() => as('sam', `insert into storage.objects (bucket_id, name) values ('vetting', '${C1}/x.jpg')`)), "no files in someone else's folder");
const hl = (await as('ray', `select * from public.hauler_list() where kind = 'truck'`)).rows;
check(hl.length === 1 && hl[0].status === 'review' && hl[0].missing.length === 0, 'the group sees where its driver stands');
check((await as('contractor2', `select * from public.hauler_list() where company_id = '${SC}'`)).rows.length === 0, 'another contractor does not');
check(await fails(() => as('ray', `select public.approve_hauler('${SC}')`)) && await fails(() => as('sam', `select public.approve_hauler('${SC}')`)) && await fails(() => as('contractor2', `select public.approve_hauler('${SC}')`)), 'only our foreman approves');
check(await fails(() => as('contractor', `select public.approve_hauler('${SC}')`)), 'not before the insurance minimum is set');
await as('contractor', `select public.set_min_insurance(1000000)`);
check(await fails(() => as('contractor', `select public.approve_hauler('${SC}')`)), 'and not with insurance below it');
await save('insurance', null, 1000000, far, null);
check((await q1(`select file_path from public.hauler_docs where company_id = $1 and kind = 'insurance'`, [SC])).file_path === `${SC}/ins.jpg`, 'fixing the amount keeps the certificate');
await as('contractor', `select public.approve_hauler('${SC}')`);
check(await sees('sam') === 1, 'approved: open jobs show up');
check((await as('sam', `select spots from public.open_spots() where job_id = '${oj}'`)).rows[0].spots === 2, 'with the number of spots left');
check(await count('sam', 'jobs', `company_id = '${C2}'`) === 0, "but not another contractor's jobs");
check(await count('sam', 'profiles') === 1 && await count('sam', 'trucks') === 1, "and never our drivers or trucks");
// a date runs out
await db.query(`update public.hauler_docs set expires_on = current_date - 3 where company_id = $1 and kind = 'medical'`, [SC]);
check(await sees('sam') === 0 && await fails(() => as('sam', `select public.accept_job('${oj}', '${ST}')`)), 'an expired medical card: no open jobs until it is fixed');
check((await as('ray', `select expired from public.hauler_list() where kind = 'truck'`)).rows[0].expired[0] === 'medical', 'the group sees what ran out');
await save('medical', null, null, far, null);
check((await link()).status === 'review' && await sees('sam') === 0, 'a new date goes back to the foreman first');
await as('contractor', `select public.approve_hauler('${SC}')`);
await db.query(`update public.hauler_docs set expires_on = current_date - 3 where company_id = $1 and kind in ('license', 'medical')`, [SC]);
await save('license', null, null, far, null); check((await link()).status === 'setup', 'two dates ran out, one fixed: not ready yet');
await save('medical', null, null, far, null); check((await link()).status === 'review', 'both fixed: back with the foreman without sending again');
await as('contractor', `select public.approve_hauler('${SC}')`);
// asking
check(await sees('ray') === 1, 'the group sees the open jobs');
check(await fails(() => as('ray', `select public.accept_job('${oj}', '${ST}')`)), "a group can't put a driver on a job itself");
check(await fails(() => as('ray', `select public.ask_driver('${oj}', '${OW}')`)), "or ask someone who isn't in it");
const ask = (await as('ray', `select public.ask_driver('${oj}', '${SC}') id`)).rows[0].id;
check(await fails(() => as('ray', `select public.ask_driver('${oj}', '${SC}')`)), 'one ask at a time');
check(await fails(() => as('driver', `select public.answer_ask('${ask}', true)`)) && await fails(() => as('ray', `select public.answer_ask('${ask}', true)`)), 'only that driver answers');
await as('sam', `select public.answer_ask('${ask}', false)`);
check((await q1(`select status from public.job_asks where id = $1`, [ask])).status === 'declined', 'no is no');
const ask2 = (await as('ray', `select public.ask_driver('${oj}', '${SC}') id`)).rows[0].id;
const sa = (await as('sam', `select public.answer_ask('${ask2}', true) id`)).rows[0].id;
check(!!sa && (await q1(`select status from public.job_asks where id = $1`, [ask2])).status === 'accepted', 'yes books the truck');
check(await count('ray', 'assignments', `id = '${sa}'`) === 1 && await count('ray', 'assignments') === 1, "the group follows its driver's job, and nobody else's");
check(await count('contractor', 'profiles', `user_id = '${u.sam}'`) === 1, 'the foreman sees the driver');
await db.query(`update public.hauler_docs set expires_on = current_date - 3 where company_id = $1 and kind = 'medical'`, [SC]);
check(await sees('sam') === 1 && await count('sam', 'assignments') === 1, 'a job already booked stays theirs when a date runs out');
await db.query(`update public.hauler_docs set expires_on = current_date + 100 where company_id = $1 and kind = 'medical'`, [SC]);
// stopping, and direct invites
const oj2 = (await as('contractor', `insert into public.jobs (company_id, name, site_name, site_lat, site_lng, day) values ('${C1}', 'Out2', 'Out2', 0, 0, current_date + 10) returning id`)).rows[0].id;
check(await count('sam', 'jobs', `id = '${oj2}'`) === 1, 'still approved for new jobs');
await as('contractor', `select public.stop_hauler('${SC}', true)`);
check(await count('sam', 'jobs', `id = '${oj2}'`) === 0, 'stopped: no new jobs');
await as('contractor', `select public.stop_hauler('${SC}', false)`);
check((await link()).status === 'review', 'let back in: reviewed again');
await as('contractor', `select public.stop_hauler('${G}', true)`);
check(await count('ray', 'jobs', `id = '${oj2}'`) === 0, 'a stopped group sees no new jobs');
const ei = await inv('contractor', C1, 'truck', 'driver', 'Eve O');
await as('eve', `select public.join_company('${ei}')`);
check((await q1(`select h.group_id from public.haulers h join public.profiles p on p.company_id = h.company_id where p.user_id = $1`, [u.eve])).group_id === null, 'a driver can also be invited without a group');

}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll access rules hold.');
process.exit(failed ? 1 : 0);
