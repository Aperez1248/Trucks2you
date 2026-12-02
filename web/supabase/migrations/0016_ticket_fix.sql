-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Fix load tickets later
--  A driver who couldn't snap a ticket at the plant adds or fixes it at the end of the day
--  (or any day after), until the foreman approves the day. Approved days stay locked (0008).
-- ════════════════════════════════════════════════════════════════════
revoke update on public.tickets from authenticated;
grant update (no, tons, photo_path) on public.tickets to authenticated;   -- the number, tons and photo; never which truck or day
create policy tk_update on public.tickets for update to authenticated
  using (exists (select 1 from public.assignments a where a.id = assignment_id and (a.driver_id = auth.uid() or a.company_id = public.t2u_company())))
  with check (exists (select 1 from public.assignments a where a.id = assignment_id and (a.driver_id = auth.uid() or a.company_id = public.t2u_company())));
