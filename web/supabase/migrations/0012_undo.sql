-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Undo a status tap
--  A driver who tapped the wrong stop can take it back for a few minutes. Only their own status
--  taps, only recent ones, and never on an approved day. Clock-in/out, breaks and changes stay.
-- ════════════════════════════════════════════════════════════════════
grant delete on public.events to authenticated;
create policy ev_undo on public.events for delete to authenticated
  using (kind like 'status:%' and at > now() - interval '10 minutes'
         and exists (select 1 from public.assignments a join public.jobs j on j.id = a.job_id
                     where a.id = assignment_id and a.driver_id = auth.uid() and j.status <> 'approved'));
