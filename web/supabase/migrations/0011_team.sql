-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Team: foremen add their own people and trucks
--    · An invite link (a short code) says who it's for: name, phone, driver or foreman, truck.
--      The person opens it, picks a sign-in and password, and is in: approved, in the company,
--      on the truck. Codes work once and expire after 7 days.
--    · Foremen manage their company's trucks (add, plate, who drives) and people (name, phone),
--      and can remove someone (they can't sign in to company work any more).
-- ════════════════════════════════════════════════════════════════════

-- Steps that run as the database owner (join, remove) may set role and approval; people still can't do it for themselves
create or replace function public.t2u_guard_profile() returns trigger
language plpgsql set search_path = '' as $$   -- runs as the caller, so current_user tells a person from an approved step
begin
  if auth.uid() is null or public.t2u_admin() or current_user <> 'authenticated' then
    new.updated_at := now(); return new;
  end if;
  if tg_op = 'INSERT' then
    if new.user_id is distinct from auth.uid() then raise exception 'You can only create your own profile'; end if;
    if new.role = 'admin' then raise exception 'Admins are added by Trucks2U'; end if;
    new.status := 'review';
  else
    if new.role is distinct from old.role or new.status is distinct from old.status or new.user_id is distinct from old.user_id then
      raise exception 'Your role and approval are set by Trucks2U';
    end if;
  end if;
  if new.company_id is not null and (tg_op = 'INSERT' or new.company_id is distinct from old.company_id)
     and not exists (select 1 from public.companies c where c.id = new.company_id and c.created_by = auth.uid()) then
    raise exception 'You can only join a company you created';
  end if;
  new.updated_at := now();
  return new;
end $$;

create table public.invites (
  code        text primary key default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
  company_id  uuid not null references public.companies (id) on delete cascade,
  full_name   text not null,
  phone       text,
  role        public.t2u_role not null default 'driver' check (role in ('driver', 'contractor')),
  truck_id    uuid references public.trucks (id) on delete set null,
  created_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '7 days',
  used_by     uuid references auth.users (id) on delete set null,
  used_at     timestamptz
);
alter table public.invites enable row level security;
grant select, insert, delete on public.invites to authenticated;
create policy inv_team on public.invites for select to authenticated using (company_id = public.t2u_company() and public.t2u_role() = 'contractor');
create policy inv_add on public.invites for insert to authenticated with check (company_id = public.t2u_company() and public.t2u_role() = 'contractor' and public.t2u_approved());
create policy inv_del on public.invites for delete to authenticated using (company_id = public.t2u_company() and public.t2u_role() = 'contractor');

-- What an invite says, for the join screen (before the person is in the company)
create function public.invite_info(p_code text) returns json
language sql stable security definer set search_path = '' as $$
  select json_build_object('name', i.full_name, 'role', i.role, 'company', c.name, 'truck', t.unit,
    'ok', i.used_by is null and i.expires_at > now())
  from public.invites i join public.companies c on c.id = i.company_id left join public.trucks t on t.id = i.truck_id
  where i.code = upper(trim(p_code))
$$;
grant execute on function public.invite_info(text) to anon, authenticated;

create function public.join_company(p_code text) returns void
language plpgsql security definer set search_path = '' as $$
declare i public.invites; e text;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into i from public.invites where code = upper(trim(p_code)) for update;
  if i.code is null then raise exception 'That invite link is not right. Ask for a new one'; end if;
  if i.used_by is not null and i.used_by <> auth.uid() then raise exception 'That invite link was already used. Ask for a new one'; end if;
  if i.expires_at < now() and i.used_by is null then raise exception 'That invite link has expired. Ask for a new one'; end if;
  if exists (select 1 from public.profiles where user_id = auth.uid() and company_id is not null and company_id <> i.company_id) then
    raise exception 'This sign-in already belongs to another company';
  end if;
  select email into e from auth.users where id = auth.uid();
  insert into public.profiles (user_id, full_name, phone, email, role, company_id, status)
    values (auth.uid(), i.full_name, i.phone, e, i.role, i.company_id, 'approved')
    on conflict (user_id) do update set full_name = excluded.full_name, phone = coalesce(excluded.phone, public.profiles.phone),
      role = excluded.role, company_id = excluded.company_id, status = 'approved';
  if i.truck_id is not null then update public.trucks set driver_id = auth.uid() where id = i.truck_id and company_id = i.company_id; end if;
  update public.invites set used_by = auth.uid(), used_at = now() where code = i.code;
end $$;
revoke all on function public.join_company(text) from public;
grant execute on function public.join_company(text) to authenticated;

-- Foremen manage their company's trucks
drop policy tr_write on public.trucks;
create policy tr_write on public.trucks for all to authenticated
  using (company_id = public.t2u_company() and public.t2u_role() in ('owner', 'broker', 'contractor'))
  with check (company_id = public.t2u_company() and public.t2u_role() in ('owner', 'broker', 'contractor'));
-- a truck can only be given to someone in the same company
create function public.t2u_truck_driver_ok() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.driver_id is not null and current_user = 'authenticated'
     and not exists (select 1 from public.profiles p where p.user_id = new.driver_id and p.company_id = new.company_id) then
    raise exception 'That driver is not in your company';
  end if;
  return new;
end $$;
create trigger t2u_truck_driver_ok before insert or update of driver_id on public.trucks for each row execute function public.t2u_truck_driver_ok();

-- Foremen fix their people's names and phone numbers
create policy pr_team on public.profiles for update to authenticated
  using (company_id is not null and company_id = public.t2u_company() and public.t2u_role() = 'contractor')
  with check (company_id = public.t2u_company());

-- Remove someone from the company: off their trucks, and no longer approved
create function public.team_remove(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.t2u_role() <> 'contractor' or not exists (select 1 from public.profiles where user_id = p_user and company_id = public.t2u_company()) then
    raise exception 'Only a foreman in the same company can remove someone';
  end if;
  if p_user = auth.uid() then raise exception 'You can''t remove yourself'; end if;
  update public.trucks set driver_id = null where driver_id = p_user and company_id = public.t2u_company();
  update public.profiles set status = 'suspended' where user_id = p_user;
end $$;
revoke all on function public.team_remove(uuid) from public;
grant execute on function public.team_remove(uuid) to authenticated;
