-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Approve the day
--    · The foreman can fix a truck's times (forgot to clock out, clocked in late…). The change
--      and the reason are kept as an event, so the day report shows what was changed and by whom.
--    · Approving checks every truck is clocked out, then locks the day: no more tickets,
--      taps or time changes unless the foreman reopens it.
--    · Break minutes are kept on the truck's day (worked out at clock-out, or set when fixing).
-- ════════════════════════════════════════════════════════════════════

alter table public.jobs add column approved_by uuid references auth.users (id) on delete set null, add column approved_at timestamptz;
alter table public.assignments add column break_min int;
alter table public.events drop constraint events_kind;
alter table public.events add constraint events_kind check (kind in ('clock_in', 'clock_out', 'break_start', 'break_end', 'adjust') or kind like 'status:%');

-- clock-out also keeps the break minutes
create or replace function public.clock_out(p_asg uuid, p_lat double precision default null, p_lng double precision default null) returns numeric
language plpgsql security definer set search_path = '' as $$
declare a public.assignments; h numeric; br interval;
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null or not public.t2u_drives(a) then raise exception 'Not your truck'; end if;
  if a.status <> 'onsite' then raise exception 'You are not clocked in'; end if;
  if (select kind from public.events where assignment_id = p_asg and kind in ('break_start', 'break_end') order by at desc, id desc limit 1) = 'break_start' then
    insert into public.events (assignment_id, kind, source) values (p_asg, 'break_end', 'tap');
  end if;
  br := public.t2u_break_time(p_asg, now());
  h := round(greatest(0, extract(epoch from (now() - a.check_in - br))) / 3600 * 4) / 4;
  update public.assignments set status = 'done', check_out = now(), hours = h, break_min = round(extract(epoch from br) / 60) where id = p_asg;
  insert into public.events (assignment_id, kind, lat, lng, source)
    values (p_asg, 'clock_out', p_lat, p_lng, case when p_lat is null then 'tap' else 'gps' end);
  return h;
end $$;

-- The foreman fixes a truck's day: clock in, clock out, break minutes, and why
create function public.fix_hours(p_asg uuid, p_in timestamptz, p_out timestamptz, p_break int, p_reason text) returns numeric
language plpgsql security definer set search_path = '' as $$
declare a public.assignments; j public.jobs; h numeric; who text;
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null or not public.t2u_runs_job(a.job_id) then raise exception 'Only the foreman can fix hours'; end if;
  select * into j from public.jobs where id = a.job_id;
  if j.status = 'approved' then raise exception 'This day is already approved. Reopen it first'; end if;
  if a.status = 'cancelled' then raise exception 'This truck is not on the job'; end if;
  if p_out <= p_in then raise exception 'Clock out has to be after clock in'; end if;
  if coalesce(p_break, 0) < 0 or coalesce(p_break, 0) * 60 >= extract(epoch from (p_out - p_in)) then raise exception 'The break is longer than the day'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Say why the times changed'; end if;
  h := round(greatest(0, extract(epoch from (p_out - p_in)) / 60 - coalesce(p_break, 0)) / 60 * 4) / 4;
  select coalesce(nullif(full_name, ''), 'Foreman') into who from public.profiles where user_id = auth.uid();
  insert into public.events (assignment_id, kind, note, source) values (p_asg, 'adjust',
    format('%s changed the day to %s–%s, %s min break: %s hrs (was %s). %s', who,
      to_char(p_in at time zone 'America/Los_Angeles', 'FMHH12:MI AM'), to_char(p_out at time zone 'America/Los_Angeles', 'FMHH12:MI AM'),
      coalesce(p_break, 0), h, coalesce(a.hours::text, 'not clocked out'), trim(p_reason)), 'tap');
  update public.assignments set check_in = p_in, check_out = p_out, hours = h, break_min = coalesce(p_break, 0), status = 'done' where id = p_asg;
  return h;
end $$;

create function public.approve_job(p_job uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare j public.jobs; n int;
begin
  select * into j from public.jobs where id = p_job for update;
  if j.id is null or not public.t2u_runs_job(p_job) then raise exception 'Only the foreman can approve'; end if;
  if j.status in ('approved', 'cancelled') then raise exception 'This job is already %', j.status; end if;
  select count(*) into n from public.assignments where job_id = p_job and status in ('assigned', 'onsite');
  if n > 0 then raise exception '% truck(s) still need their times: clocked out, or fixed by the foreman', n; end if;
  if not exists (select 1 from public.assignments where job_id = p_job and status = 'done') then raise exception 'No trucks worked this job'; end if;
  update public.jobs set status = 'approved', approved_by = auth.uid(), approved_at = now(), updated_at = now() where id = p_job;
end $$;

create function public.reopen_job(p_job uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.t2u_runs_job(p_job) then raise exception 'Only the foreman can reopen'; end if;
  update public.jobs set status = 'done', approved_by = null, approved_at = null, updated_at = now() where id = p_job and status = 'approved';
end $$;
revoke all on function public.fix_hours(uuid, timestamptz, timestamptz, int, text), public.approve_job(uuid), public.reopen_job(uuid) from public;
grant execute on function public.fix_hours(uuid, timestamptz, timestamptz, int, text), public.approve_job(uuid), public.reopen_job(uuid) to authenticated;

-- An approved day is locked: no new tickets or taps, no deleting tickets
create function public.t2u_locked_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare aid uuid := coalesce(new.assignment_id, old.assignment_id);
begin
  if exists (select 1 from public.assignments a join public.jobs j on j.id = a.job_id where a.id = aid and j.status = 'approved') then
    raise exception 'This day is approved and locked';
  end if;
  return coalesce(new, old);
end $$;
create trigger t2u_tickets_locked before insert or update or delete on public.tickets for each row execute function public.t2u_locked_guard();
create trigger t2u_events_locked before insert on public.events for each row execute function public.t2u_locked_guard();

-- Times and hours only change through clock in/out and Fix times (those run as the database owner).
-- Directly, a driver can only confirm, and a foreman can only switch plant/job-site starts.
create function public.t2u_guard_asg() returns trigger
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
  if new.start_at is distinct from old.start_at and not public.t2u_runs_job(old.job_id) then
    raise exception 'Only the foreman changes where trucks start';
  end if;
  return new;
end $$;
create trigger t2u_guard_asg before update on public.assignments for each row execute function public.t2u_guard_asg();

-- Approving goes through approve_job (which checks every truck), not a direct status change
create function public.t2u_guard_job() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user <> 'authenticated' or public.t2u_admin() then return new; end if;
  if (new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at)
     or (new.status is distinct from old.status and (new.status in ('approved', 'booked', 'done') or old.status = 'approved')) then
    raise exception 'Approving a day goes through Approve';
  end if;
  return new;
end $$;
create trigger t2u_guard_job before update on public.jobs for each row execute function public.t2u_guard_job();
