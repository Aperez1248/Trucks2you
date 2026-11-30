-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Breaks
--  A driver starts and ends breaks while on the clock (events break_start / break_end).
--  Clocking out takes break time out of the hours; a break still open at clock-out ends then.
-- ════════════════════════════════════════════════════════════════════

create function public.t2u_break_time(p_asg uuid, p_until timestamptz) returns interval
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(least(coalesce((select min(e2.at) from public.events e2
                                       where e2.assignment_id = p_asg and e2.kind = 'break_end' and e2.at >= e.at), p_until), p_until) - e.at), interval '0')
  from public.events e where e.assignment_id = p_asg and e.kind = 'break_start' and e.at <= p_until
$$;

create or replace function public.clock_out(p_asg uuid, p_lat double precision default null, p_lng double precision default null) returns numeric
language plpgsql security definer set search_path = '' as $$
declare a public.assignments; h numeric; br interval;
begin
  select * into a from public.assignments where id = p_asg for update;
  if a.id is null or not public.t2u_drives(a) then raise exception 'Not your truck'; end if;
  if a.status <> 'onsite' then raise exception 'You are not clocked in'; end if;
  -- an open break ends at clock-out
  if (select kind from public.events where assignment_id = p_asg and kind in ('break_start', 'break_end') order by at desc, id desc limit 1) = 'break_start' then
    insert into public.events (assignment_id, kind, source) values (p_asg, 'break_end', 'tap');
  end if;
  br := public.t2u_break_time(p_asg, now());
  h := round(greatest(0, extract(epoch from (now() - a.check_in - br))) / 3600 * 4) / 4;   -- to the quarter hour, breaks not paid
  update public.assignments set status = 'done', check_out = now(), hours = h where id = p_asg;
  insert into public.events (assignment_id, kind, lat, lng, source)
    values (p_asg, 'clock_out', p_lat, p_lng, case when p_lat is null then 'tap' else 'gps' end);
  return h;
end $$;

-- Only events from someone on the clock, and only the kinds the app writes
alter table public.events add constraint events_kind check (kind in ('clock_in', 'clock_out', 'break_start', 'break_end') or kind like 'status:%');
