-- supabase/migrations/20261206090400_sync_profiles_is_pro.sql
-- Make `public.profiles.is_pro` derived state.
--
-- Before this migration `is_pro` was written in two places (the webhook and the
-- browser), so a cancellation could leave it stuck at `true`. From now on it is
-- recomputed by a trigger from the two authoritative sources:
--
--   * public.subscriptions  - a row with status 'active' | 'trialing'
--   * public.pro_grants     - an unexpired, unrevoked grant (promo codes, comps)
--
-- Nothing client-side can influence it: the following migration removes the
-- client insert/update policies and privileges on `profiles`.

create or replace function public.has_active_entitlement(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1
        from public.subscriptions s
       where s.user_id = p_user_id
         and s.status in ('active', 'trialing')
    )
    or exists (
      select 1
        from public.pro_grants g
       where g.user_id = p_user_id
         and g.revoked_at is null
         and (g.expires_at is null or g.expires_at > now())
    );
$$;

comment on function public.has_active_entitlement(uuid) is
  'True when the user has an active/trialing Paddle subscription or a live grant.';

-- Write the derived flag, creating the profiles row when it does not exist yet
-- (a brand-new payer may never have had one).
create or replace function public.recompute_profile_entitlement(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_pro boolean;
begin
  if p_user_id is null then
    return;
  end if;

  v_is_pro := public.has_active_entitlement(p_user_id);

  insert into public.profiles as p (id, is_pro)
  values (p_user_id, v_is_pro)
  on conflict (id) do update
    set is_pro = excluded.is_pro,
        updated_at = now()
    where p.is_pro is distinct from excluded.is_pro;
end;
$$;

-- Row trigger shared by both entitlement sources.
create or replace function public.sync_profile_entitlement()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    perform public.recompute_profile_entitlement(old.user_id);
    return null;
  end if;

  perform public.recompute_profile_entitlement(new.user_id);

  if tg_op = 'UPDATE' and old.user_id is distinct from new.user_id then
    perform public.recompute_profile_entitlement(old.user_id);
  end if;

  return null;
end;
$$;

drop trigger if exists subscriptions_sync_profile_entitlement on public.subscriptions;
create trigger subscriptions_sync_profile_entitlement
after insert or update or delete on public.subscriptions
for each row
execute function public.sync_profile_entitlement();

drop trigger if exists pro_grants_sync_profile_entitlement on public.pro_grants;
create trigger pro_grants_sync_profile_entitlement
after insert or update or delete on public.pro_grants
for each row
execute function public.sync_profile_entitlement();

-- Only the service role / triggers may recompute entitlements.
revoke all on function public.has_active_entitlement(uuid) from public;
revoke all on function public.has_active_entitlement(uuid) from anon;
revoke all on function public.has_active_entitlement(uuid) from authenticated;
grant execute on function public.has_active_entitlement(uuid) to service_role;

revoke all on function public.recompute_profile_entitlement(uuid) from public;
revoke all on function public.recompute_profile_entitlement(uuid) from anon;
revoke all on function public.recompute_profile_entitlement(uuid) from authenticated;
grant execute on function public.recompute_profile_entitlement(uuid) to service_role;

revoke all on function public.sync_profile_entitlement() from public;

-- Backfill: create/refresh the rows for every user that has an entitlement row.
insert into public.profiles (id, is_pro)
select e.user_id, public.has_active_entitlement(e.user_id)
from (
  select s.user_id from public.subscriptions s
  union
  select g.user_id from public.pro_grants g
) e
on conflict (id) do update
  set is_pro = excluded.is_pro,
      updated_at = now();

-- ...and correct any row that is still `true` without a live entitlement.
update public.profiles p
   set is_pro = public.has_active_entitlement(p.id),
       updated_at = now()
 where p.is_pro is distinct from public.has_active_entitlement(p.id);
