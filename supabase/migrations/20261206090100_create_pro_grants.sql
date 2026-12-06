-- supabase/migrations/20261206090100_create_pro_grants.sql
-- Server-side Pro entitlements that do not come from Paddle (promo / license
-- codes, support grants, comps).
--
-- A user may read their own grants so the UI can show "Pro until …", but only
-- the service role may write them: there is no insert/update/delete policy and
-- all such privileges are revoked from `anon` / `authenticated`. The client can
-- therefore never mint an entitlement for itself.

create table if not exists public.pro_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  license_key_id text references public.license_keys (code_hash) on delete cascade,
  source text not null default 'license_key',
  granted_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  -- One grant per (user, code): makes redemption idempotent.
  unique (user_id, license_key_id)
);

comment on table public.pro_grants is
  'Server-authoritative Pro grants outside Paddle (promo codes, comps).';

create index if not exists pro_grants_user_id_idx on public.pro_grants (user_id);

alter table public.pro_grants enable row level security;

drop policy if exists "Users read their own grants" on public.pro_grants;
create policy "Users read their own grants"
on public.pro_grants
for select
to authenticated
using (auth.uid() = user_id);

grant select on public.pro_grants to authenticated;
revoke insert, update, delete on public.pro_grants from anon;
revoke insert, update, delete on public.pro_grants from authenticated;

-- Atomically redeem a code hash for a user.
--
-- Returns one of:
--   granted         - the grant was created (first redemption for this user)
--   already_granted - this user already redeemed this code (idempotent no-op)
--   invalid         - unknown hash (the caller must not distinguish this)
--   revoked         - code was revoked by an admin
--   expired         - code passed its expiry
--   exhausted       - no redemptions left
--
-- The license row is locked with `for update`, so two concurrent redemptions of
-- a single-use code cannot both succeed.
create or replace function public.redeem_license_key(
  p_code_hash text,
  p_user_id uuid
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key public.license_keys%rowtype;
  v_inserted integer;
begin
  if p_code_hash is null or p_code_hash = '' or p_user_id is null then
    return 'invalid';
  end if;

  select *
    into v_key
    from public.license_keys k
   where k.code_hash = p_code_hash
     for update;

  if not found then
    return 'invalid';
  end if;

  if v_key.revoked_at is not null then
    return 'revoked';
  end if;

  if v_key.expires_at is not null and v_key.expires_at <= now() then
    return 'expired';
  end if;

  insert into public.pro_grants (user_id, license_key_id, source, expires_at)
  values (p_user_id, v_key.code_hash, 'license_key', v_key.expires_at)
  on conflict (user_id, license_key_id) do nothing;

  get diagnostics v_inserted = row_count;

  if v_inserted = 0 then
    return 'already_granted';
  end if;

  if v_key.redemption_count >= v_key.max_redemptions then
    -- Out of redemptions: undo the grant we just created so the user does not
    -- keep an entitlement from a code that was already used up.
    delete from public.pro_grants g
     where g.user_id = p_user_id
       and g.license_key_id = v_key.code_hash;
    return 'exhausted';
  end if;

  update public.license_keys
     set redemption_count = redemption_count + 1
   where code_hash = v_key.code_hash;

  return 'granted';
end;
$$;

revoke all on function public.redeem_license_key(text, uuid) from public;
revoke all on function public.redeem_license_key(text, uuid) from anon;
revoke all on function public.redeem_license_key(text, uuid) from authenticated;
grant execute on function public.redeem_license_key(text, uuid) to service_role;
