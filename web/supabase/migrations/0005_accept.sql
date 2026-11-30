-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Drivers accept jobs
--    · "Today" is California's today (the database clock runs on UTC, 7–8 hours ahead)
--    · The first trucks to accept fill the plant starts, the rest start at the job site
--    · A driver who can't make it gives the spot back, and the job opens up again
-- ════════════════════════════════════════════════════════════════════

create function public.t2u_today() returns date
language sql stable set search_path = '' as $$ select (now() at time zone 'America/Los_Angeles')::date $$;
grant execute on function public.t2u_today() to authenticated;

drop policy jb_read on public.jobs;
create policy jb_read on public.jobs for select to authenticated
  using (company_id = public.t2u_company() or public.t2u_admin() or public.t2u_on_job(id)
         or (status = 'searching' and day >= public.t2u_today() and public.t2u_approved()
             and public.t2u_role() in ('driver', 'owner', 'broker')));

create or replace function public.accept_job(p_job uuid, p_truck uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs; t public.trucks; open int; aid uuid; at_plant int;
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
    into open;
  if open <= 0 then raise exception 'No spots left for this truck type'; end if;
  if exists (select 1 from public.assignments a join public.jobs x on x.id = a.job_id
             where a.truck_id = p_truck and a.status <> 'cancelled' and x.status <> 'cancelled' and x.day = j.day) then
    raise exception 'This truck already has a job that day';
  end if;
  -- plant starts go to the first trucks in; the foreman can switch them on the job page
  select count(*) into at_plant from public.assignments where job_id = p_job and status <> 'cancelled' and start_at = 'plant';
  insert into public.assignments (job_id, truck_id, driver_id, company_id, truck_type, start_at)
    values (p_job, p_truck, t.driver_id, t.company_id, t.type, case when at_plant < j.plant_start then 'plant' else 'site' end) returning id into aid;
  -- every spot filled: the job is booked
  if not exists (select 1 from public.job_needs n where n.job_id = p_job
                 and n.count > (select count(*) from public.assignments a where a.job_id = p_job and a.truck_type = n.truck_type and a.status <> 'cancelled')) then
    update public.jobs set status = 'booked', updated_at = now() where id = p_job;
  end if;
  return aid;
end $$;

-- "I can't make it": the driver (or the truck's company, or the foreman) gives the spot back
create function public.leave_job(p_asg uuid) returns void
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
  update public.jobs set status = 'searching', updated_at = now() where id = a.job_id and status = 'booked';
end $$;
revoke all on function public.leave_job(uuid) from public;
grant execute on function public.leave_job(uuid) to authenticated;
