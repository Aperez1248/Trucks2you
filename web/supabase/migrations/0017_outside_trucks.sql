-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Outside trucks: owner-operators and the groups they work through
--    · A contractor invites a group (a friend's trucking company) or an owner-operator directly.
--      The group invites its own drivers. Each driver is a one-truck company of their own.
--    · A driver fills in seven items (truck, insurance, permits, workers' comp, license and medical
--      dates, W-9, drug testing) and sends them in. The contractor's foreman approves.
--    · Until then, or once a date runs out, outside drivers can't see or take that contractor's open jobs.
--      Jobs they're already on stay theirs.
--    · Changing an item after approval sends the driver back for review.
--    · Groups see what's missing, never the paperwork. They ask a driver to take a job; the driver decides.
-- ════════════════════════════════════════════════════════════════════

create table public.haulers (
  contractor_id uuid not null references public.companies (id) on delete cascade,
  company_id    uuid not null references public.companies (id) on delete cascade,
  kind          text not null check (kind in ('group', 'truck')),
  group_id      uuid references public.companies (id) on delete set null,
  status        text not null default 'setup' check (status in ('setup', 'review', 'approved', 'stopped')),
  consent_at    timestamptz,
  submitted_at  timestamptz,
  approved_by   uuid references auth.users (id) on delete set null,
  approved_at   timestamptz,
  created_at    timestamptz not null default now(),
  primary key (contractor_id, company_id)
);
create index on public.haulers (company_id);
create index on public.haulers (group_id);

create table public.hauler_docs (
  company_id  uuid not null references public.companies (id) on delete cascade,
  kind        text not null check (kind in ('registration', 'insurance', 'permit', 'usdot', 'wcomp', 'license', 'medical', 'w9', 'drug')),
  value       text check (length(value) <= 120),
  amount      int check (amount between 1 and 100000000),
  expires_on  date,
  file_path   text,
  updated_at  timestamptz not null default now(),
  primary key (company_id, kind)
);
-- What a contractor asks for (the insurance minimum)
create table public.vet_rules (
  contractor_id uuid primary key references public.companies (id) on delete cascade,
  min_insurance int check (min_insurance between 1 and 100000000)
);
-- A group asks one of its drivers to take a job
create table public.job_asks (
  id          uuid primary key default gen_random_uuid(),
  job_id      uuid not null references public.jobs (id) on delete cascade,
  truck_id    uuid not null references public.trucks (id) on delete cascade,
  company_id  uuid not null references public.companies (id) on delete cascade,
  group_id    uuid not null references public.companies (id) on delete cascade,
  asked_by    text not null default '',
  status      text not null default 'asked' check (status in ('asked', 'accepted', 'declined')),
  created_at  timestamptz not null default now()
);
create unique index job_asks_once on public.job_asks (job_id, truck_id) where status = 'asked';

alter table public.haulers enable row level security;
alter table public.hauler_docs enable row level security;
alter table public.vet_rules enable row level security;
alter table public.job_asks enable row level security;
-- Read only: every change goes through the steps below
revoke all on public.haulers, public.hauler_docs, public.vet_rules, public.job_asks from anon, authenticated;
grant select on public.haulers, public.hauler_docs, public.vet_rules, public.job_asks to authenticated;
grant select on public.haulers, public.hauler_docs, public.job_asks to service_role;   -- the notify function

-- ── Who is who ────────────────────────────────────────────────────
-- I'm a foreman, and this outside company is linked to mine
create function public.t2u_my_hauler(c uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.t2u_role() = 'contractor' and public.t2u_approved()
     and exists (select 1 from public.haulers where contractor_id = public.t2u_company() and company_id = c)
$$;
-- I run a group, and this company is one of its drivers
create function public.t2u_in_my_group(c uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.t2u_role() = 'broker' and public.t2u_approved()
     and exists (select 1 from public.haulers where group_id = public.t2u_company() and company_id = c)
$$;
-- The items still missing or out of date
create function public.t2u_vet_missing(c uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  with d as (select * from public.hauler_docs where company_id = c), t as (select public.t2u_today() as today)
  select coalesce(array_agg(x.k order by x.n), '{}') from (
    select 1 n, 'truck' k where not (exists (select 1 from public.trucks where company_id = c and active and driver_id is not null and coalesce(plate, '') <> '')
                                     and exists (select 1 from d, t where kind = 'registration' and expires_on >= today))
    union all select 2, 'insurance' where not exists (select 1 from d, t where kind = 'insurance' and file_path is not null and amount is not null and expires_on >= today)
    union all select 3, 'permit' where not (exists (select 1 from d, t where kind = 'permit' and coalesce(value, '') <> '' and expires_on >= today)
                                            and exists (select 1 from d where kind = 'usdot' and coalesce(value, '') <> ''))
    union all select 4, 'wcomp' where not exists (select 1 from d, t where kind = 'wcomp' and (value = 'none' or (file_path is not null and expires_on >= today)))
    union all select 5, 'license' where (select count(*) from d, t where kind in ('license', 'medical') and expires_on >= today) < 2
    union all select 6, 'w9' where not exists (select 1 from d where kind = 'w9' and value = 'yes')
    union all select 7, 'drug' where not exists (select 1 from d where kind = 'drug' and coalesce(value, '') <> '')
  ) x
$$;
create function public.t2u_vet_expired(c uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(kind order by kind), '{}') from public.hauler_docs where company_id = c and expires_on < public.t2u_today()
$$;
-- May this outside company work for this contractor right now?
create function public.t2u_hauler_ok(p_contractor uuid, p_company uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.haulers h where h.contractor_id = p_contractor and h.company_id = p_company and h.status = 'approved'
    and (h.kind = 'group' or cardinality(public.t2u_vet_expired(p_company)) = 0))
$$;
create function public.t2u_can_haul(p_contractor uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(public.t2u_company() = p_contractor or public.t2u_hauler_ok(p_contractor, public.t2u_company()), false)
$$;
revoke all on function public.t2u_vet_missing(uuid), public.t2u_vet_expired(uuid), public.t2u_hauler_ok(uuid, uuid) from public, anon, authenticated;
grant execute on function public.t2u_hauler_ok(uuid, uuid) to service_role;

-- ── Who can read what ─────────────────────────────────────────────
create policy hl_read on public.haulers for select to authenticated
  using (company_id = public.t2u_company() or public.t2u_my_hauler(company_id) and contractor_id = public.t2u_company()
         or public.t2u_in_my_group(company_id) and group_id = public.t2u_company());
create policy hd_read on public.hauler_docs for select to authenticated            -- not the group
  using (company_id = public.t2u_company() or public.t2u_my_hauler(company_id));
create policy vr_read on public.vet_rules for select to authenticated
  using (contractor_id = public.t2u_company() or exists (select 1 from public.haulers h where h.contractor_id = vet_rules.contractor_id and h.company_id = public.t2u_company()));
create policy ja_read on public.job_asks for select to authenticated
  using (company_id = public.t2u_company() or (group_id = public.t2u_company() and public.t2u_role() = 'broker'));
create policy co_hauler on public.companies for select to authenticated using (public.t2u_my_hauler(id) or public.t2u_in_my_group(id));
create policy pr_hauler on public.profiles for select to authenticated using (company_id is not null and (public.t2u_my_hauler(company_id) or public.t2u_in_my_group(company_id)));
create policy tr_hauler on public.trucks for select to authenticated using (public.t2u_my_hauler(company_id) or public.t2u_in_my_group(company_id));

-- A group follows its drivers' jobs, hours and tickets
create or replace function public.t2u_on_job(j uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.assignments a
    where a.job_id = j and a.status <> 'cancelled'
      and (a.driver_id = auth.uid() or a.company_id = public.t2u_company() or public.t2u_in_my_group(a.company_id)))
$$;
create or replace function public.t2u_can_see_assignment(aid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.assignments a
    where a.id = aid and (a.driver_id = auth.uid() or a.company_id = public.t2u_company() or public.t2u_runs_job(a.job_id) or public.t2u_in_my_group(a.company_id)))
$$;
create policy as_group on public.assignments for select to authenticated using (public.t2u_in_my_group(company_id));

-- Open jobs: the contractor's own drivers, and outside trucks it approved
drop policy jb_read on public.jobs;
create policy jb_read on public.jobs for select to authenticated
  using (company_id = public.t2u_company() or public.t2u_admin() or public.t2u_on_job(id)
         or (status = 'searching' and day >= public.t2u_today() and public.t2u_approved()
             and public.t2u_role() in ('driver', 'owner', 'broker') and public.t2u_can_haul(company_id)));

-- Spots left on open jobs (an outside driver can't see the other trucks on a job, only how many spots are left)
create function public.open_spots() returns table (job_id uuid, truck_type public.truck_type, spots int)
language sql stable security definer set search_path = '' as $$
  select n.job_id, n.truck_type, greatest(0, n.count
      - (select count(*) from public.assignments a where a.job_id = n.job_id and a.truck_type = n.truck_type and a.status <> 'cancelled')
      - (select count(*) from public.job_starts s where s.job_id = n.job_id and s.truck_type = n.truck_type and s.truck_id is not null
           and (s.assignment_id is null or not exists (select 1 from public.assignments a where a.id = s.assignment_id and a.status <> 'cancelled'))))::int
  from public.job_needs n join public.jobs j on j.id = n.job_id
  where public.t2u_approved() and j.status = 'searching' and j.day >= public.t2u_today() and public.t2u_can_haul(j.company_id)
$$;

-- Accepting: as in 0015, plus the contractor's OK for outside trucks
create or replace function public.accept_job(p_job uuid, p_truck uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs; t public.trucks; open int; aid uuid; at_plant int; l public.job_starts; has_lines boolean;
begin
  if not public.t2u_approved() then raise exception 'Your account is still being checked'; end if;
  select * into j from public.jobs where id = p_job for update;          -- one at a time per job
  if j.id is null or j.status <> 'searching' or j.day < public.t2u_today() then raise exception 'This job is no longer taking trucks'; end if;
  select * into t from public.trucks where id = p_truck and active;
  if t.id is null then raise exception 'Truck not found'; end if;
  if not (t.driver_id = auth.uid() or (t.company_id = public.t2u_company() and public.t2u_role() in ('owner', 'broker'))) then
    raise exception 'You can only send your own trucks';
  end if;
  if not public.t2u_can_haul(j.company_id) then raise exception 'You are not approved for this company''s jobs right now. Check your paperwork'; end if;
  select coalesce((select count from public.job_needs where job_id = p_job and truck_type = t.type), 0)
       - (select count(*) from public.assignments where job_id = p_job and truck_type = t.type and status <> 'cancelled')
       - (select count(*) from public.job_starts where job_id = p_job and truck_type = t.type and truck_id is not null and truck_id <> p_truck
            and (assignment_id is null or not exists (select 1 from public.assignments a where a.id = assignment_id and a.status <> 'cancelled')))
    into open;
  if open <= 0 then raise exception 'No spots left for this truck type'; end if;
  if exists (select 1 from public.assignments a join public.jobs x on x.id = a.job_id
             where a.truck_id = p_truck and a.status <> 'cancelled' and x.status <> 'cancelled' and x.day = j.day) then
    raise exception 'This truck already has a job that day';
  end if;
  has_lines := exists (select 1 from public.job_starts where job_id = p_job);
  if has_lines then
    -- its own named line first, then the earliest open line
    select * into l from public.job_starts s where s.job_id = p_job and s.truck_type = t.type
      and (s.assignment_id is null or not exists (select 1 from public.assignments a where a.id = s.assignment_id and a.status <> 'cancelled'))
      and (s.truck_id is null or s.truck_id = p_truck)
      order by (s.truck_id is null), s.start_time nulls last, s.seq limit 1 for update;
    insert into public.assignments (job_id, truck_id, driver_id, company_id, truck_type)
      values (p_job, p_truck, t.driver_id, t.company_id, t.type) returning id into aid;
    if l.id is not null then
      update public.job_starts set assignment_id = aid where id = l.id;
      perform public.t2u_line_to_asg(l, aid);
    end if;
  else
    -- plant starts go to the first trucks in; the foreman can switch them on the job page
    select count(*) into at_plant from public.assignments where job_id = p_job and status <> 'cancelled' and start_at = 'plant';
    insert into public.assignments (job_id, truck_id, driver_id, company_id, truck_type, start_at)
      values (p_job, p_truck, t.driver_id, t.company_id, t.type, case when at_plant < j.plant_start then 'plant' else 'site' end) returning id into aid;
  end if;
  update public.job_asks set status = 'accepted' where job_id = p_job and truck_id = p_truck and status = 'asked';
  -- every spot filled: the job is booked
  if not exists (select 1 from public.job_needs n where n.job_id = p_job
                 and n.count > (select count(*) from public.assignments a where a.job_id = p_job and a.truck_type = n.truck_type and a.status <> 'cancelled')) then
    update public.jobs set status = 'booked', updated_at = now() where id = p_job;
  end if;
  return aid;
end $$;

-- ── Invites: your own team, a group, or an owner-operator ─────────
alter table public.invites
  add column kind text not null default 'team',
  add column company_name text;
alter table public.invites drop constraint invites_role_check;
alter table public.invites add constraint invites_kind_role check (
  (kind = 'team' and role in ('driver', 'contractor'))
  or (kind = 'group' and role = 'broker' and truck_id is null and coalesce(trim(company_name), '') <> '')
  or (kind = 'truck' and role = 'driver' and truck_id is null));
drop policy inv_team on public.invites;
drop policy inv_add on public.invites;
drop policy inv_del on public.invites;
create policy inv_team on public.invites for select to authenticated using (company_id = public.t2u_company() and public.t2u_role() in ('contractor', 'broker'));
create policy inv_add on public.invites for insert to authenticated with check (company_id = public.t2u_company() and public.t2u_approved()
  and (public.t2u_role() = 'contractor' or (public.t2u_role() = 'broker' and kind = 'truck')));
create policy inv_del on public.invites for delete to authenticated using (company_id = public.t2u_company() and public.t2u_role() in ('contractor', 'broker'));

create or replace function public.invite_info(p_code text) returns json
language sql stable security definer set search_path = '' as $$
  select json_build_object('name', i.full_name, 'role', i.role, 'company', c.name, 'truck', t.unit, 'kind', i.kind, 'group', i.company_name,
    'ok', i.used_by is null and i.expires_at > now())
  from public.invites i join public.companies c on c.id = i.company_id left join public.trucks t on t.id = i.truck_id
  where i.code = upper(trim(p_code))
$$;

create or replace function public.join_company(p_code text) returns void
language plpgsql security definer set search_path = '' as $$
declare i public.invites; e text; cid uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into i from public.invites where code = upper(trim(p_code)) for update;
  if i.code is null then raise exception 'That invite link is not right. Ask for a new one'; end if;
  if i.used_by is not null and i.used_by <> auth.uid() then raise exception 'That invite link was already used. Ask for a new one'; end if;
  if i.used_by = auth.uid() and i.kind <> 'team' then return; end if;         -- already in: nothing to do twice
  if i.expires_at < now() and i.used_by is null then raise exception 'That invite link has expired. Ask for a new one'; end if;
  if exists (select 1 from public.profiles where user_id = auth.uid() and company_id is not null and (i.kind <> 'team' or company_id <> i.company_id)) then
    raise exception 'This sign-in already belongs to another company';
  end if;
  if i.kind = 'team' then cid := i.company_id;
  else
    insert into public.companies (kind, name, phone, created_by)
      values (case when i.kind = 'group' then 'broker' else 'owner' end::public.t2u_role, case when i.kind = 'group' then trim(i.company_name) else i.full_name end, i.phone, auth.uid())
      returning id into cid;
  end if;
  select email into e from auth.users where id = auth.uid();
  insert into public.profiles (user_id, full_name, phone, email, role, company_id, status)
    values (auth.uid(), i.full_name, i.phone, e, i.role, cid, 'approved')     -- they can sign in; outside trucks see no jobs until haulers says approved
    on conflict (user_id) do update set full_name = excluded.full_name, phone = coalesce(excluded.phone, public.profiles.phone),
      role = excluded.role, company_id = excluded.company_id, status = 'approved';
  if i.kind = 'group' then
    insert into public.haulers (contractor_id, company_id, kind, status, approved_by, approved_at) values (i.company_id, cid, 'group', 'approved', i.created_by, now());
  elsif i.kind = 'truck' then
    if (select kind from public.companies where id = i.company_id) = 'contractor' then
      insert into public.haulers (contractor_id, company_id, kind) values (i.company_id, cid, 'truck');
    else   -- invited by a group: linked to every contractor the group works with
      insert into public.haulers (contractor_id, company_id, kind, group_id)
        select h.contractor_id, cid, 'truck', i.company_id from public.haulers h where h.company_id = i.company_id and h.kind = 'group' and h.status = 'approved';
      if not found then raise exception 'That group is not working with a contractor right now'; end if;
    end if;
  end if;
  if i.kind = 'team' and i.truck_id is not null then update public.trucks set driver_id = auth.uid() where id = i.truck_id and company_id = i.company_id; end if;
  update public.invites set used_by = auth.uid(), used_at = now() where code = i.code;
end $$;

-- ── The driver's setup ────────────────────────────────────────────
create function public.t2u_setup_company() returns uuid                      -- the caller's own one-truck company
language plpgsql stable security definer set search_path = '' as $$
declare c uuid := public.t2u_company();
begin
  if public.t2u_role() <> 'driver' or not public.t2u_approved() or not exists (select 1 from public.haulers where company_id = c and kind = 'truck') then
    raise exception 'This is only for outside drivers';
  end if;
  return c;
end $$;
-- After a change: drivers who already sent their setup go back to review (or to setup, while something is missing)
create function public.t2u_vet_changed(c uuid) returns void
language sql security definer set search_path = '' as $$
  update public.haulers set status = case when cardinality(public.t2u_vet_missing(c)) = 0 then 'review' else 'setup' end, submitted_at = now()
    where company_id = c and kind = 'truck' and (status in ('approved', 'review') or (status = 'setup' and consent_at is not null))
$$;
revoke all on function public.t2u_vet_changed(uuid), public.t2u_setup_company() from public, anon, authenticated;

create function public.save_vet(p_kind text, p_value text, p_amount int, p_expires date, p_file text) returns void
language plpgsql security definer set search_path = '' as $$
declare c uuid := public.t2u_setup_company(); o public.hauler_docs; v text := nullif(trim(p_value), '');
begin
  if p_file is not null and p_file not like c::text || '/%' then raise exception 'That file is not yours'; end if;
  select * into o from public.hauler_docs where company_id = c and kind = p_kind;
  if o.kind is not null and (o.value, o.amount, o.expires_on, o.file_path) is not distinct from (v, p_amount, p_expires, coalesce(p_file, o.file_path)) then return; end if;
  insert into public.hauler_docs (company_id, kind, value, amount, expires_on, file_path) values (c, p_kind, v, p_amount, p_expires, p_file)
    on conflict (company_id, kind) do update set value = excluded.value, amount = excluded.amount, expires_on = excluded.expires_on,
      file_path = coalesce(excluded.file_path, public.hauler_docs.file_path), updated_at = now();
  perform public.t2u_vet_changed(c);
end $$;

create function public.save_my_truck(p_business text, p_unit text, p_type public.truck_type, p_plate text) returns void
language plpgsql security definer set search_path = '' as $$
declare c uuid := public.t2u_setup_company(); t public.trucks; u text := upper(trim(p_unit)); pl text := upper(trim(p_plate)); b text := trim(p_business);
begin
  if coalesce(u, '') = '' or coalesce(pl, '') = '' or coalesce(b, '') = '' then raise exception 'Fill in the business name, truck number and plate'; end if;
  if p_type not in ('w10', 'sd') then raise exception 'Pick a dump truck or a super dump'; end if;
  select * into t from public.trucks where company_id = c and driver_id = auth.uid() and active limit 1;
  if t.id is not null and t.type <> p_type and exists (select 1 from public.assignments a join public.jobs j on j.id = a.job_id
      where a.truck_id = t.id and a.status in ('assigned', 'onsite') and j.status <> 'cancelled' and j.day >= public.t2u_today()) then
    raise exception 'This truck is on a job. Change the type after it''s done';
  end if;
  if t.id is not null and (t.unit, t.type, t.plate) is not distinct from (u, p_type, pl)
     and (select name from public.companies where id = c) = b then return; end if;
  update public.companies set name = b where id = c;
  if t.id is null then insert into public.trucks (company_id, unit, type, plate, driver_id) values (c, u, p_type, pl, auth.uid());
  else update public.trucks set unit = u, type = p_type, plate = pl where id = t.id; end if;
  perform public.t2u_vet_changed(c);
end $$;

create function public.send_setup(p_consent boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare c uuid := public.t2u_setup_company();
begin
  if not coalesce(p_consent, false) then raise exception 'Check the box about sharing your location first'; end if;
  if cardinality(public.t2u_vet_missing(c)) > 0 then raise exception 'Something is still missing. Finish every item first'; end if;
  update public.haulers set status = 'review', consent_at = now(), submitted_at = now() where company_id = c and kind = 'truck' and status = 'setup';
end $$;

-- ── The foreman's side ────────────────────────────────────────────
create function public.approve_hauler(p_company uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare h public.haulers; m int;
begin
  if not public.t2u_my_hauler(p_company) then raise exception 'Only the foreman approves outside trucks'; end if;
  select * into h from public.haulers where contractor_id = public.t2u_company() and company_id = p_company for update;
  if h.kind <> 'truck' or h.status <> 'review' then raise exception 'This driver isn''t waiting for approval'; end if;
  if cardinality(public.t2u_vet_missing(p_company)) > 0 then raise exception 'Something is missing or out of date, so this can''t be approved yet'; end if;
  select min_insurance into m from public.vet_rules where contractor_id = public.t2u_company();
  if m is null then raise exception 'Set your insurance minimum first, so it can be approved'; end if;
  if (select amount from public.hauler_docs where company_id = p_company and kind = 'insurance') < m then raise exception 'The insurance is below your minimum, so this can''t be approved'; end if;
  update public.haulers set status = 'approved', approved_by = auth.uid(), approved_at = now() where contractor_id = h.contractor_id and company_id = p_company;
end $$;
-- Stop someone (they see no more open jobs), or let them back in (a driver is reviewed again)
create function public.stop_hauler(p_company uuid, p_stop boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.t2u_my_hauler(p_company) then raise exception 'Only the foreman can do that'; end if;
  if p_stop then update public.haulers set status = 'stopped' where contractor_id = public.t2u_company() and company_id = p_company;
  else update public.haulers set status = case when kind = 'group' then 'approved' when cardinality(public.t2u_vet_missing(p_company)) = 0 and consent_at is not null then 'review' else 'setup' end
    where contractor_id = public.t2u_company() and company_id = p_company and status = 'stopped'; end if;
end $$;
create function public.set_min_insurance(p_amount int) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.t2u_role() <> 'contractor' or not public.t2u_approved() then raise exception 'Only the foreman sets this'; end if;
  insert into public.vet_rules (contractor_id, min_insurance) values (public.t2u_company(), p_amount) on conflict (contractor_id) do update set min_insurance = excluded.min_insurance;
end $$;

-- One line per outside company, for the foreman, the group and the driver themselves: where it stands, no paperwork
create function public.hauler_list() returns table (contractor_id uuid, contractor text, company_id uuid, company text, kind text, group_id uuid, group_name text,
  status text, missing text[], expired text[], next_kind text, next_date date, submitted_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select h.contractor_id, ct.name, h.company_id, c.name, h.kind, h.group_id, g.name, h.status,
    case when h.kind = 'truck' then public.t2u_vet_missing(h.company_id) else '{}' end, public.t2u_vet_expired(h.company_id), n.kind, n.expires_on, h.submitted_at
  from public.haulers h join public.companies c on c.id = h.company_id join public.companies ct on ct.id = h.contractor_id left join public.companies g on g.id = h.group_id
    left join lateral (select d.kind, d.expires_on from public.hauler_docs d where d.company_id = h.company_id and d.expires_on is not null order by d.expires_on limit 1) n on true
  where public.t2u_approved() and (h.company_id = public.t2u_company()
    or (h.contractor_id = public.t2u_company() and public.t2u_role() = 'contractor')
    or (h.group_id = public.t2u_company() and public.t2u_role() = 'broker'))
$$;

-- ── A group asks a driver to take a job ───────────────────────────
create function public.ask_driver(p_job uuid, p_company uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare j public.jobs; t public.trucks; aid uuid;
begin
  if not public.t2u_in_my_group(p_company) then raise exception 'That driver is not in your group'; end if;
  select * into j from public.jobs where id = p_job;
  if j.id is null or j.status <> 'searching' or j.day < public.t2u_today() or not public.t2u_can_haul(j.company_id) then raise exception 'This job is no longer taking trucks'; end if;
  if not public.t2u_hauler_ok(j.company_id, p_company) then raise exception 'That driver is not approved for this company right now'; end if;
  select tr.* into t from public.trucks tr where tr.company_id = p_company and tr.active and tr.driver_id is not null
    and exists (select 1 from public.job_needs n where n.job_id = p_job and n.truck_type = tr.type) limit 1;
  if t.id is null then raise exception 'That truck is a different type'; end if;
  if exists (select 1 from public.assignments a join public.jobs x on x.id = a.job_id where a.truck_id = t.id and a.status <> 'cancelled' and x.status <> 'cancelled' and x.day = j.day) then
    raise exception 'That truck already has a job that day'; end if;
  if exists (select 1 from public.job_asks where job_id = p_job and truck_id = t.id and status = 'asked') then raise exception 'You already asked. Waiting for an answer'; end if;
  insert into public.job_asks (job_id, truck_id, company_id, group_id, asked_by)
    values (p_job, t.id, p_company, public.t2u_company(), (select full_name from public.profiles where user_id = auth.uid())) returning id into aid;
  return aid;
end $$;
create function public.answer_ask(p_ask uuid, p_yes boolean) returns uuid
language plpgsql security definer set search_path = '' as $$
declare k public.job_asks; aid uuid;
begin
  select * into k from public.job_asks where id = p_ask for update;
  if k.id is null or not exists (select 1 from public.trucks where id = k.truck_id and driver_id = auth.uid()) then raise exception 'That wasn''t asked of you'; end if;
  if k.status <> 'asked' then raise exception 'You already answered that'; end if;
  if p_yes then aid := public.accept_job(k.job_id, k.truck_id);
  else update public.job_asks set status = 'declined' where id = p_ask; end if;
  return aid;
end $$;

-- Paperwork files: vetting/<company id>/<file>. The driver adds and sees their own; the foreman they work for sees them. Not the group.
insert into storage.buckets (id, name, public) values ('vetting', 'vetting', false) on conflict (id) do nothing;
create policy t2u_vet_add on storage.objects for insert to authenticated
  with check (bucket_id = 'vetting' and public.t2u_asg_folder(name) = public.t2u_company()
              and exists (select 1 from public.haulers h where h.company_id = public.t2u_company() and h.kind = 'truck'));
create policy t2u_vet_see on storage.objects for select to authenticated
  using (bucket_id = 'vetting' and (public.t2u_asg_folder(name) = public.t2u_company() or public.t2u_my_hauler(public.t2u_asg_folder(name))));

do $$ declare f text; begin
  foreach f in array array['open_spots()', 'save_vet(text, text, int, date, text)', 'save_my_truck(text, text, public.truck_type, text)', 'send_setup(boolean)', 'approve_hauler(uuid)',
    'stop_hauler(uuid, boolean)', 'set_min_insurance(int)', 'hauler_list()', 'ask_driver(uuid, uuid)', 'answer_ask(uuid, boolean)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon'; execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;
