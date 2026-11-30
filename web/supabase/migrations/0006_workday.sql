-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — The work day
--    · Clock in and out go through the server, so the time is the server's (not the phone's)
--      and hours are worked out the same way for everyone (to the quarter hour)
--    · Where the phone was when clocking in or out is kept with the event (when the driver allows it)
--    · Load ticket photos go in a private storage bucket; only people on that truck's job can see them
-- ════════════════════════════════════════════════════════════════════

create function public.t2u_drives(a public.assignments) returns boolean
language sql stable security definer set search_path = '' as $$
  select a.driver_id = auth.uid() or (a.company_id = public.t2u_company() and public.t2u_role() in ('owner', 'broker'))
$$;

create function public.clock_in(p_asg uuid, p_lat double precision default null, p_lng double precision default null) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare a public.assignments; j public.jobs;
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null or not public.t2u_drives(a) then raise exception 'Not your truck'; end if;
  select * into j from public.jobs where id = a.job_id;
  if a.status = 'cancelled' or j.status = 'cancelled' then raise exception 'This job was cancelled'; end if;
  if a.status <> 'assigned' then raise exception 'You are already clocked in'; end if;
  if j.day <> public.t2u_today() then raise exception 'You can clock in on the day of the job'; end if;
  update public.assignments set status = 'onsite', check_in = now() where id = p_asg;
  insert into public.events (assignment_id, kind, lat, lng, source)
    values (p_asg, 'clock_in', p_lat, p_lng, case when p_lat is null then 'tap' else 'gps' end);
  return now();
end $$;

create function public.clock_out(p_asg uuid, p_lat double precision default null, p_lng double precision default null) returns numeric
language plpgsql security definer set search_path = '' as $$
declare a public.assignments; h numeric;
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null or not public.t2u_drives(a) then raise exception 'Not your truck'; end if;
  if a.status <> 'onsite' then raise exception 'You are not clocked in'; end if;
  h := round(extract(epoch from (now() - a.check_in)) / 3600 * 4) / 4;   -- to the quarter hour
  update public.assignments set status = 'done', check_out = now(), hours = h where id = p_asg;
  insert into public.events (assignment_id, kind, lat, lng, source)
    values (p_asg, 'clock_out', p_lat, p_lng, case when p_lat is null then 'tap' else 'gps' end);
  return h;
end $$;
revoke all on function public.clock_in(uuid, double precision, double precision), public.clock_out(uuid, double precision, double precision) from public;
grant execute on function public.clock_in(uuid, double precision, double precision), public.clock_out(uuid, double precision, double precision) to authenticated;

-- Ticket photos: tickets/<assignment id>/<file>. Private; read through short-lived links.
insert into storage.buckets (id, name, public) values ('tickets', 'tickets', false) on conflict (id) do nothing;
create function public.t2u_asg_folder(name text) returns uuid
language sql immutable set search_path = '' as $$
  select case when (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then ((storage.foldername(name))[1])::uuid end
$$;
create policy t2u_ticket_photo_add on storage.objects for insert to authenticated
  with check (bucket_id = 'tickets' and exists (select 1 from public.assignments a
    where a.id = public.t2u_asg_folder(name) and (a.driver_id = auth.uid() or a.company_id = public.t2u_company())));
create policy t2u_ticket_photo_see on storage.objects for select to authenticated
  using (bucket_id = 'tickets' and (public.t2u_can_see_assignment(public.t2u_asg_folder(name)) or public.t2u_admin()));
