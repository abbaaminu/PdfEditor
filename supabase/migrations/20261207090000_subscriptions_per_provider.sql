-- supabase/migrations/20261207090000_subscriptions_per_provider.sql
-- One row per (user_id, provider) instead of one row per user.
--
-- Why: Paddle and Paystack are billed independently. With a single row per user a
-- Paystack cancellation would overwrite the Paddle row (and vice versa), so a
-- customer paying on both rails could lose access on the one that is still valid.
--
-- After this migration:
--   * `subscriptions` is keyed by (user_id, provider);
--   * identifiers are provider-neutral (`provider_subscription_id`,
--     `provider_customer_id`); the legacy `paddle_*` columns stay in sync for
--     Paddle rows only;
--   * `profiles.is_pro` is true when *any* provider row still grants access;
--   * "cancelled" keeps access until `current_period_end`, and expiry is
--     evaluated with `now()` on every read (`current_pro_status()`), not only
--     when a webhook happens to arrive.

-- 1. Provider-neutral columns ------------------------------------------------
alter table public.subscriptions
  add column if not exists provider text,
  add column if not exists provider_subscription_id text,
  add column if not exists provider_customer_id text,
  add column if not exists provider_plan_code text,
  add column if not exists provider_event_at timestamptz,
  add column if not exists cancel_at_period_end boolean not null default false,
  add column if not exists manage_link text,
  -- Paystack's cancellation token for this subscription (server-side only).
  add column if not exists email_token text,
  add column if not exists amount_minor bigint,
  add column if not exists currency text;

comment on column public.subscriptions.provider is
  'Billing rail that owns this row: paddle | paystack.';
comment on column public.subscriptions.provider_subscription_id is
  'Provider subscription identifier (Paddle sub_…, Paystack SUB_…).';
comment on column public.subscriptions.cancel_at_period_end is
  'The customer cancelled: access continues until current_period_end.';
comment on column public.subscriptions.provider_event_at is
  'Timestamp of the newest provider event applied to this row (ordering guard).';

-- 2. Backfill the Paddle rows written by the previous schema -----------------
update public.subscriptions s
   set provider = coalesce(s.provider, 'paddle'),
       provider_subscription_id =
         coalesce(s.provider_subscription_id, s.paddle_subscription_id),
       provider_customer_id =
         coalesce(s.provider_customer_id, s.paddle_customer_id),
       provider_event_at = coalesce(s.provider_event_at, s.paddle_event_at)
 where s.provider is null
    or s.provider_subscription_id is null
    or s.provider_event_at is null;

-- 3. Drop the one-row-per-user / Paddle-only uniqueness ----------------------
alter table public.subscriptions
  alter column provider set default 'paddle',
  alter column provider set not null;

-- The Paddle id is only meaningful for Paddle rows now.
alter table public.subscriptions
  alter column paddle_subscription_id drop not null;

alter table public.subscriptions
  drop constraint if exists subscriptions_user_id_key;
alter table public.subscriptions
  drop constraint if exists subscriptions_paddle_subscription_id_key;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'subscriptions_provider_check'
  ) then
    alter table public.subscriptions
      add constraint subscriptions_provider_check
      check (provider in ('paddle', 'paystack'));
  end if;
end
$$;

-- One row per provider per user (ON CONFLICT target for the apply functions).
create unique index if not exists subscriptions_user_provider_key
  on public.subscriptions (user_id, provider);

-- A provider subscription id may only ever be attached to one row.
create unique index if not exists subscriptions_provider_subscription_key
  on public.subscriptions (provider, provider_subscription_id)
  where provider_subscription_id is not null;

create index if not exists subscriptions_user_id_idx
  on public.subscriptions (user_id);

-- 4. Entitlement rules -------------------------------------------------------
--
-- Paddle statuses:  active | trialing | past_due | paused | canceled
-- Paystack statuses: active | non-renewing | attention | cancelled
--
-- Only a paid-through period grants access. A cancellation (either rail) keeps
-- access until the period the customer already paid for ends.
create or replace function public.subscription_status_grants(
  p_status text,
  p_current_period_end timestamptz
)
returns boolean
language sql
stable
as $$
  select case lower(btrim(coalesce(p_status, '')))
    -- Paying, and the paid period has not lapsed. A subscription that has never
    -- reported a period end (Paddle omits it on some notifications) is trusted
    -- only while the status itself is Active/Trialing.
    when 'active' then p_current_period_end is null or p_current_period_end > now()
    when 'trialing' then p_current_period_end is null or p_current_period_end > now()
    -- Paystack: customer cancelled, still paid until next_payment_date.
    when 'non-renewing' then p_current_period_end is not null and p_current_period_end > now()
    -- Terminal cancellation: access runs to the end of the paid period, then
    -- stops. Without a period end there is nothing paid to honour.
    when 'canceled' then p_current_period_end is not null and p_current_period_end > now()
    when 'cancelled' then p_current_period_end is not null and p_current_period_end > now()
    -- past_due | paused | attention | incomplete | pending | anything unknown
    else false
  end;
$$;

comment on function public.subscription_status_grants(text, timestamptz) is
  'True when a subscription status + paid-through date still entitles the user to Pro.';

-- Any provider may grant; a cancelled one cannot remove the other's access.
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
         and public.subscription_status_grants(s.status, s.current_period_end)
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
  'True when ANY provider subscription is paid-through, or a live grant exists.';

-- 5. Server-side expiry on read ---------------------------------------------
-- `profiles.is_pro` is materialised by triggers, which means it only changes when
-- a webhook lands. If a provider's "period ended" delivery is late (or never
-- arrives) the column would keep saying Pro. This RPC recomputes with now(),
-- persists the correction and returns the live answer; the browser calls it
-- instead of trusting the stored flag.
create or replace function public.current_pro_status()
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_is_pro boolean;
begin
  if v_user_id is null then
    return false;
  end if;

  v_is_pro := public.has_active_entitlement(v_user_id);

  update public.profiles p
     set is_pro = v_is_pro,
         updated_at = now()
   where p.id = v_user_id
     and p.is_pro is distinct from v_is_pro;

  return v_is_pro;
end;
$$;

comment on function public.current_pro_status() is
  'Signed-in user''s Pro status, recomputed with now() so expiry cannot go stale.';

revoke all on function public.subscription_status_grants(text, timestamptz) from public;
revoke all on function public.subscription_status_grants(text, timestamptz) from anon;
revoke all on function public.subscription_status_grants(text, timestamptz) from authenticated;
grant execute on function public.subscription_status_grants(text, timestamptz) to service_role;

revoke all on function public.current_pro_status() from public;
revoke all on function public.current_pro_status() from anon;
grant execute on function public.current_pro_status() to authenticated;
grant execute on function public.current_pro_status() to service_role;

-- 6. Backfill every profile from the new predicate ---------------------------
update public.profiles p
   set is_pro = public.has_active_entitlement(p.id),
       updated_at = now()
 where p.is_pro is distinct from public.has_active_entitlement(p.id);
