-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Pilot (version 1, used inside one company first)
--  Brings the database up to what the app does today:
--    · four job types: off haul material, deliver asphalt, round trip, deliver material
--    · dump and load sites next to the asphalt plants, plus each company's own saved sites
--    · what's being hauled, notes about the site, the trip steps, Pay more
--    · how many trucks start at the plant, and which trucks do
--    · load tickets remember the site they went to; dispatch notes can be trip changes
--    · two truck types for now (dump truck and super dump), both $125/hr
-- ════════════════════════════════════════════════════════════════════

-- ── Places: asphalt plants, recycling yards, transfer stations, landfills, quarries ──
-- One list. Shared places have no company; a company's own saved sites ("Another job site or address") have one.
alter table public.plants
  add column site        text check (site in ('transfer', 'landfill', 'quarry', 'custom')),   -- null = asphalt plant or recycling yard
  add column use_for     text check (use_for in ('dump', 'load')),                           -- custom sites: what they were saved for
  add column mats        text,                                                               -- what a quarry sells, e.g. "Base rock, gravel"
  add column city        text,
  add column company_id  uuid references public.companies (id) on delete cascade,
  add column created_by  uuid references auth.users (id) on delete set null,
  add column created_at  timestamptz not null default now();
alter table public.plants alter column id set default ('X' || replace(gen_random_uuid()::text, '-', ''));
create index on public.plants (company_id);

drop policy pl_read on public.plants;
create policy pl_read on public.plants for select to authenticated
  using (company_id is null or company_id = public.t2u_company() or public.t2u_admin()
         or exists (select 1 from public.jobs j where j.plant_id = plants.id and (public.t2u_runs_job(j.id) or public.t2u_on_job(j.id))));
create policy pl_insert on public.plants for insert to authenticated
  with check (company_id = public.t2u_company() and site = 'custom' and public.t2u_approved());
grant insert on public.plants to authenticated;

-- ── Jobs ──────────────────────────────────────────────────────────
comment on column public.jobs.kind is '0 off haul material, 1 deliver asphalt, 2 round trip (grindings out, asphalt in), 3 deliver material';
alter table public.jobs
  add column material    text,                         -- "Dirt", "Base rock"… (off haul and deliver material)
  add column site_note   text,                         -- notes about the dump or load site
  add column steps       text[],                       -- the trip steps, only when the contractor edited them
  add column boost       int not null default 0 check (boost between 0 and 100),   -- Pay more: dollars an hour on top of the standard rate
  add column plant_start int not null default 0 check (plant_start >= 0),          -- how many trucks start at the plant
  add column notes       text;
alter table public.jobs add constraint jobs_kind check (kind between 0 and 3 or kind_text is not null);
alter table public.jobs alter column rates set default '{"w10": 125, "sd": 125}';

-- Two truck types for now. More come back as a setting later, not a new enum.
alter table public.job_needs add constraint job_needs_types check (truck_type in ('w10', 'sd'));

-- ── Who starts where ─────────────────────────────────────────────
alter table public.assignments add column start_at text not null default 'site' check (start_at in ('site', 'plant'));

-- ── Load tickets keep the site the load went to ───────────────────
alter table public.tickets add column site text;

-- ── Dispatch notes: a plain note, or a change to the trip ─────────
alter table public.job_updates
  add column kind    text not null default 'note' check (kind in ('note', 'trip')),
  add column read_by uuid[] not null default '{}';     -- drivers who tapped "Got it"

-- A driver marks a dispatch note read. Only the read_by list changes, and only for themselves.
create function public.mark_update_read(p_update bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare jid uuid;
begin
  select job_id into jid from public.job_updates where id = p_update;
  if jid is null or not public.t2u_on_job(jid) then raise exception 'Not your job'; end if;
  update public.job_updates set read_by = array_append(read_by, auth.uid())
    where id = p_update and not (auth.uid() = any (read_by));
end $$;
revoke all on function public.mark_update_read(bigint) from public;
grant execute on function public.mark_update_read(bigint) to authenticated;
