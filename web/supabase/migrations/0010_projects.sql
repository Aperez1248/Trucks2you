-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Projects
--  A project groups a contractor's job days (one site, many days): planned days, totals for
--  days, hours, loads and tons. Only the contractor's own people see and change their projects.
-- ════════════════════════════════════════════════════════════════════
create table public.projects (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies (id) on delete cascade,
  name        text not null check (length(trim(name)) > 0),
  customer    text,
  contract    text,                         -- contract or PO number
  notes       text,
  plan        date[] not null default '{}', -- days planned, before trucks are requested
  status      text not null default 'active' check (status in ('active', 'done')),
  created_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now()
);
create index on public.projects (company_id);
alter table public.jobs add column project_id uuid references public.projects (id) on delete set null;
create index on public.jobs (project_id);

alter table public.projects enable row level security;
grant select, insert, update on public.projects to authenticated;
create policy pj_read on public.projects for select to authenticated
  using (company_id = public.t2u_company() or public.t2u_admin());
create policy pj_insert on public.projects for insert to authenticated
  with check (company_id = public.t2u_company() and public.t2u_role() = 'contractor' and public.t2u_approved());
create policy pj_update on public.projects for update to authenticated
  using (company_id = public.t2u_company() and public.t2u_role() = 'contractor')
  with check (company_id = public.t2u_company());

-- A job can only be put in one of its own company's projects
create function public.t2u_job_project_ok() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.project_id is not null and not exists (select 1 from public.projects p where p.id = new.project_id and p.company_id = new.company_id) then
    raise exception 'That project belongs to another company';
  end if;
  return new;
end $$;
create trigger t2u_job_project_ok before insert or update of project_id on public.jobs for each row execute function public.t2u_job_project_ok();
