-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Who starts where
--  A request lists its trucks line by line: which truck (or "any truck"), where it starts and when.
--    · A line with a truck named is booked right away (book_line); the driver only confirms
--    · An "any truck" line is an open spot; the first driver to accept gets the earliest open line
--    · "I can't make it" turns a named line back into an open spot with the same place and time
--  Every booked truck carries its own start place and time on its assignment.
-- ════════════════════════════════════════════════════════════════════
alter table public.assignments
  add column start_time time,
  add column start_name text,
  add column start_addr text,
  add column start_lat double precision,
  add column start_lng double precision;
alter table public.assignments drop constraint if exists assignments_start_at_check;
alter table public.assignments add constraint assignments_start_at_check check (start_at in ('site', 'plant', 'place'));

create table public.job_starts (
  id            uuid primary key default gen_random_uuid(),
  job_id        uuid not null references public.jobs (id) on delete cascade,
  seq           int not null default 0,
  truck_type    public.truck_type not null,
  truck_id      uuid references public.trucks (id) on delete set null,     -- null: any truck
  start_at      text not null default 'site' check (start_at in ('site', 'plant', 'place')),
  start_time    time,
  start_name    text,
  start_addr    text,
  start_lat     double precision,
  start_lng     double precision,
  assignment_id uuid references public.assignments (id) on delete set null,
  created_at    timestamptz not null default now()
);
create index on public.job_starts (job_id);
alter table public.job_starts enable row level security;
-- Anyone who can see the job sees its lines; the job's company writes them
create policy js_read on public.job_starts for select to authenticated
  using (exists (select 1 from public.jobs j where j.id = job_id));
create policy js_write on public.job_starts for all to authenticated
  using (public.t2u_runs_job(job_id) or public.t2u_admin())
  with check (public.t2u_runs_job(job_id) or public.t2u_admin());
grant select, insert, update, delete on public.job_starts to authenticated;

-- Copies a line's place and time onto its truck's assignment
create function public.t2u_line_to_asg(l public.job_starts, aid uuid) returns void
language sql security definer set search_path = '' as $$
  update public.assignments set start_at = l.start_at, start_time = l.start_time, start_name = l.start_name,
    start_addr = l.start_addr, start_lat = l.start_lat, start_lng = l.start_lng where id = aid;
$$;
revoke all on function public.t2u_line_to_asg(public.job_starts, uuid) from public, authenticated;

-- The foreman books a named truck on a line (when sending the request, or later on an open line)
create function public.book_line(p_line uuid, p_truck uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare l public.job_starts; j public.jobs; t public.trucks; aid uuid;
begin
  select * into l from public.job_starts where id = p_line for update;
  if l.id is null or not (public.t2u_runs_job(l.job_id) or public.t2u_admin()) then raise exception 'Not your job'; end if;
  if l.assignment_id is not null and exists (select 1 from public.assignments where id = l.assignment_id and status <> 'cancelled') then
    raise exception 'That line already has a truck';
  end if;
  select * into j from public.jobs where id = l.job_id for update;
  if j.status = 'cancelled' or j.day < public.t2u_today() then raise exception 'This job is closed'; end if;
  select * into t from public.trucks where id = p_truck and active;
  if t.id is null or t.company_id <> j.company_id then raise exception 'Pick one of your own trucks'; end if;
  if t.type <> l.truck_type then raise exception 'That truck is a different type'; end if;
  if exists (select 1 from public.assignments a join public.jobs x on x.id = a.job_id
             where a.truck_id = p_truck and a.status <> 'cancelled' and x.status <> 'cancelled' and x.day = j.day) then
    raise exception '% already has a job that day', t.unit;
  end if;
  insert into public.assignments (job_id, truck_id, driver_id, company_id, truck_type)
    values (j.id, t.id, t.driver_id, t.company_id, t.type) returning id into aid;
  update public.job_starts set truck_id = t.id, assignment_id = aid where id = l.id;
  select * into l from public.job_starts where id = p_line;
  perform public.t2u_line_to_asg(l, aid);
  if not exists (select 1 from public.job_needs n where n.job_id = j.id
                 and n.count > (select count(*) from public.assignments a where a.job_id = j.id and a.truck_type = n.truck_type and a.status <> 'cancelled')) then
    update public.jobs set status = 'booked', updated_at = now() where id = j.id and status = 'searching';
  end if;
  return aid;
end $$;
revoke all on function public.book_line(uuid, uuid) from public;
grant execute on function public.book_line(uuid, uuid) to authenticated;

-- The foreman changes a line's place or time; a booked truck gets it too
create function public.set_line(p_line uuid, p_at text, p_time time, p_name text, p_addr text, p_lat double precision, p_lng double precision) returns void
language plpgsql security definer set search_path = '' as $$
declare l public.job_starts;
begin
  select * into l from public.job_starts where id = p_line for update;
  if l.id is null or not (public.t2u_runs_job(l.job_id) or public.t2u_admin()) then raise exception 'Not your job'; end if;
  if p_at not in ('site', 'plant', 'place') then raise exception 'Pick where the truck starts'; end if;
  update public.job_starts set start_at = p_at, start_time = p_time, start_name = p_name, start_addr = p_addr, start_lat = p_lat, start_lng = p_lng
    where id = p_line returning * into l;
  if l.assignment_id is not null then perform public.t2u_line_to_asg(l, l.assignment_id); end if;
end $$;
revoke all on function public.set_line(uuid, text, time, text, text, double precision, double precision) from public;
grant execute on function public.set_line(uuid, text, time, text, text, double precision, double precision) to authenticated;

-- Accepting: same checks as before; a job with lines gives the earliest open "any truck" line of that type.
-- Lines that name a truck but aren't booked yet are held for that truck.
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
  -- every spot filled: the job is booked
  if not exists (select 1 from public.job_needs n where n.job_id = p_job
                 and n.count > (select count(*) from public.assignments a where a.job_id = p_job and a.truck_type = n.truck_type and a.status <> 'cancelled')) then
    update public.jobs set status = 'booked', updated_at = now() where id = p_job;
  end if;
  return aid;
end $$;

-- "I can't make it": as before, and a named line becomes an open spot with the same place and time
create or replace function public.leave_job(p_asg uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare a public.assignments;
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null then raise exception 'Not found'; end if;
  if not (a.driver_id = auth.uid() or (a.company_id = public.t2u_company() and public.t2u_role() in ('owner', 'broker')) or public.t2u_runs_job(a.job_id)) then
    raise exception 'Not your truck';
  end if;
  if a.status <> 'assigned' then raise exception 'This truck already started the job'; end if;
  update public.assignments set status = 'cancelled' where id = p_asg;
  update public.job_starts set assignment_id = null, truck_id = null where assignment_id = p_asg;
  update public.jobs set status = 'searching', updated_at = now() where id = a.job_id and status = 'booked';
end $$;

-- Start places and times change only through the foreman (set_line, or the plant/job-site switch)
create or replace function public.t2u_guard_asg() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user <> 'authenticated' or public.t2u_admin() then return new; end if;
  if (new.status, new.check_in, new.check_out, new.hours, new.break_min, new.job_id, new.truck_id, new.driver_id, new.company_id, new.truck_type)
     is distinct from (old.status, old.check_in, old.check_out, old.hours, old.break_min, old.job_id, old.truck_id, old.driver_id, old.company_id, old.truck_type) then
    raise exception 'Times and hours change through clock in and out, or the foreman''s Fix times';
  end if;
  if new.confirmed is distinct from old.confirmed and not (old.driver_id = auth.uid() or (old.company_id = public.t2u_company() and public.t2u_role() in ('owner', 'broker'))) then
    raise exception 'Only the driver confirms';
  end if;
  if (new.start_at, new.start_time, new.start_name, new.start_addr, new.start_lat, new.start_lng)
     is distinct from (old.start_at, old.start_time, old.start_name, old.start_addr, old.start_lat, old.start_lng)
     and not public.t2u_runs_job(old.job_id) then
    raise exception 'Only the foreman changes where trucks start';
  end if;
  return new;
end $$;
