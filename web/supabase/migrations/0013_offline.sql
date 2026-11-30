-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Works with no signal
--  A phone with no signal keeps clock-in, clock-out, taps and tickets, and sends them when signal
--  comes back. Clock in/out then carry the time they really happened (p_at). Limits: not in the
--  future, not more than 12 hours ago, clock-out after clock-in. The event notes it was sent later.
-- ════════════════════════════════════════════════════════════════════
drop function public.clock_in(uuid, double precision, double precision);
drop function public.clock_out(uuid, double precision, double precision);

create function public.t2u_check_at(p_at timestamptz) returns timestamptz
language plpgsql stable set search_path = '' as $$
begin
  if p_at is null then return now(); end if;
  if p_at > now() + interval '2 minutes' or p_at < now() - interval '12 hours' then
    raise exception 'That time is too far off. Ask the foreman to fix the times';
  end if;
  return p_at;
end $$;

create function public.clock_in(p_asg uuid, p_lat double precision default null, p_lng double precision default null, p_at timestamptz default null) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare a public.assignments; j public.jobs; t timestamptz := public.t2u_check_at(p_at);
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null or not public.t2u_drives(a) then raise exception 'Not your truck'; end if;
  select * into j from public.jobs where id = a.job_id;
  if a.status = 'cancelled' or j.status = 'cancelled' then raise exception 'This job was cancelled'; end if;
  if a.status <> 'assigned' then raise exception 'You are already clocked in'; end if;
  if j.day <> (t at time zone 'America/Los_Angeles')::date then raise exception 'You can clock in on the day of the job'; end if;
  update public.assignments set status = 'onsite', check_in = t where id = p_asg;
  insert into public.events (assignment_id, kind, at, lat, lng, source, note)
    values (p_asg, 'clock_in', t, p_lat, p_lng, case when p_lat is null then 'tap' else 'gps' end, case when p_at is not null then 'Sent later (no signal)' end);
  return t;
end $$;

create function public.clock_out(p_asg uuid, p_lat double precision default null, p_lng double precision default null, p_at timestamptz default null) returns numeric
language plpgsql security definer set search_path = '' as $$
declare a public.assignments; h numeric; br interval; t timestamptz := public.t2u_check_at(p_at);
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null or not public.t2u_drives(a) then raise exception 'Not your truck'; end if;
  if a.status <> 'onsite' then raise exception 'You are not clocked in'; end if;
  if t < a.check_in then raise exception 'Clock out has to be after clock in'; end if;
  if (select kind from public.events where assignment_id = p_asg and kind in ('break_start', 'break_end') order by at desc, id desc limit 1) = 'break_start' then
    insert into public.events (assignment_id, kind, at, source) values (p_asg, 'break_end', t, 'tap');
  end if;
  br := public.t2u_break_time(p_asg, t);
  h := round(greatest(0, extract(epoch from (t - a.check_in - br))) / 3600 * 4) / 4;
  update public.assignments set status = 'done', check_out = t, hours = h, break_min = round(extract(epoch from br) / 60) where id = p_asg;
  insert into public.events (assignment_id, kind, at, lat, lng, source, note)
    values (p_asg, 'clock_out', t, p_lat, p_lng, case when p_lat is null then 'tap' else 'gps' end, case when p_at is not null then 'Sent later (no signal)' end);
  return h;
end $$;
revoke all on function public.clock_in(uuid, double precision, double precision, timestamptz), public.clock_out(uuid, double precision, double precision, timestamptz) from public;
grant execute on function public.clock_in(uuid, double precision, double precision, timestamptz), public.clock_out(uuid, double precision, double precision, timestamptz) to authenticated;
