-- supabase/migrations/20261207090100_apply_provider_subscription.sql
-- Provider-neutral, ordered, idempotent application of subscription state.
--
-- Both rails deliver at-least-once and not strictly in order, so every write goes
-- through one function that:
--   * refuses to let an older event overwrite a newer one (`provider_event_at`);
--   * keeps identifiers the event did not carry (coalesce) instead of wiping them;
--   * is keyed by (user_id, provider), so renewals, re-subscriptions and
--     provisional transaction rows all land on the same row.
--
-- Service-role only: called by the paddle-webhook / paystack-* edge functions.

create or replace function public.apply_provider_subscription(
  p_provider text,
  p_user_id uuid,
  p_provider_customer_id text,
  p_provider_subscription_id text,
  p_status text,
  p_price_id text,
  p_current_period_end timestamptz,
  p_occurred_at timestamptz,
  p_plan_code text default null,
  p_cancel_at_period_end boolean default null,
  p_manage_link text default null,
  p_email_token text default null,
  p_amount_minor bigint default null,
  p_currency text default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_provider text := lower(btrim(coalesce(p_provider, '')));
  v_result text;
begin
  if v_provider not in ('paddle', 'paystack') then
    return 'ignored:unknown_provider';
  end if;

  -- Without these we cannot attribute the event to an account at all.
  if p_user_id is null or p_provider_subscription_id is null or p_occurred_at is null then
    return 'ignored';
  end if;

  begin
    insert into public.subscriptions as s (
      user_id,
      provider,
      provider_customer_id,
      provider_subscription_id,
      provider_plan_code,
      status,
      price_id,
      current_period_end,
      cancel_at_period_end,
      manage_link,
      email_token,
      amount_minor,
      currency,
      provider_event_at,
      updated_at,
      -- Legacy Paddle columns, kept in sync for Paddle rows only.
      paddle_customer_id,
      paddle_subscription_id,
      paddle_event_at
    )
    values (
      p_user_id,
      v_provider,
      p_provider_customer_id,
      p_provider_subscription_id,
      p_plan_code,
      p_status,
      p_price_id,
      p_current_period_end,
      coalesce(p_cancel_at_period_end, false),
      p_manage_link,
      p_email_token,
      p_amount_minor,
      p_currency,
      p_occurred_at,
      now(),
      case when v_provider = 'paddle' then p_provider_customer_id end,
      case when v_provider = 'paddle' then p_provider_subscription_id end,
      case when v_provider = 'paddle' then p_occurred_at end
    )
    on conflict (user_id, provider) do update
      set provider_customer_id =
            coalesce(excluded.provider_customer_id, s.provider_customer_id),
          provider_subscription_id =
            coalesce(excluded.provider_subscription_id, s.provider_subscription_id),
          provider_plan_code =
            coalesce(excluded.provider_plan_code, s.provider_plan_code),
          status = coalesce(excluded.status, s.status),
          price_id = coalesce(excluded.price_id, s.price_id),
          -- Never shorten the paid-through date because an event omitted it.
          current_period_end =
            coalesce(excluded.current_period_end, s.current_period_end),
          cancel_at_period_end =
            coalesce(p_cancel_at_period_end, s.cancel_at_period_end),
          manage_link = coalesce(excluded.manage_link, s.manage_link),
          email_token = coalesce(excluded.email_token, s.email_token),
          amount_minor = coalesce(excluded.amount_minor, s.amount_minor),
          currency = coalesce(excluded.currency, s.currency),
          provider_event_at = excluded.provider_event_at,
          updated_at = now(),
          paddle_customer_id = coalesce(s.paddle_customer_id, excluded.paddle_customer_id),
          paddle_subscription_id =
            coalesce(s.paddle_subscription_id, excluded.paddle_subscription_id),
          paddle_event_at = coalesce(s.paddle_event_at, excluded.paddle_event_at)
      -- Ordering guard: an event older than the newest applied one is a no-op.
      where s.provider_event_at is null
         or excluded.provider_event_at >= s.provider_event_at
    returning 'applied' into v_result;
  exception
    when unique_violation then
      -- This provider subscription id already belongs to another account (e.g. the
      -- customer paid while signed in to a second account). Not transient, so the
      -- webhook acknowledges instead of retrying forever.
      return 'conflict';
  end;

  -- The `where` guard suppressed the update: this event is stale.
  return coalesce(v_result, 'stale');
end;
$$;

comment on function public.apply_provider_subscription(
  text, uuid, text, text, text, text, timestamptz, timestamptz,
  text, boolean, text, text, bigint, text
) is
  'Upserts one (user, provider) subscription row from a verified provider event.';

revoke all on function public.apply_provider_subscription(
  text, uuid, text, text, text, text, timestamptz, timestamptz,
  text, boolean, text, text, bigint, text
) from public;
revoke all on function public.apply_provider_subscription(
  text, uuid, text, text, text, text, timestamptz, timestamptz,
  text, boolean, text, text, bigint, text
) from anon;
revoke all on function public.apply_provider_subscription(
  text, uuid, text, text, text, text, timestamptz, timestamptz,
  text, boolean, text, text, bigint, text
) from authenticated;
grant execute on function public.apply_provider_subscription(
  text, uuid, text, text, text, text, timestamptz, timestamptz,
  text, boolean, text, text, bigint, text
) to service_role;

-- Paddle wrapper: signature unchanged so supabase/functions/paddle-webhook did
-- not need to change. Re-created through the generic function so both rails share
-- one code path (and one ordering guard).
create or replace function public.apply_paddle_subscription(
  p_user_id uuid,
  p_customer_id text,
  p_subscription_id text,
  p_status text,
  p_price_id text,
  p_current_period_end timestamptz,
  p_occurred_at timestamptz
)
returns text
language sql
security definer
set search_path = public
as $$
  select public.apply_provider_subscription(
    'paddle',
    p_user_id,
    p_customer_id,
    p_subscription_id,
    p_status,
    p_price_id,
    p_current_period_end,
    p_occurred_at
  );
$$;

revoke all on function public.apply_paddle_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz
) from public;
revoke all on function public.apply_paddle_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz
) from anon;
revoke all on function public.apply_paddle_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz
) from authenticated;
grant execute on function public.apply_paddle_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz
) to service_role;

-- Paystack wrapper. `p_email_token` is the cancellation token Paystack sends in
-- its subscription payloads; it is only ever used server-side (paystack-manage).
create or replace function public.apply_paystack_subscription(
  p_user_id uuid,
  p_customer_code text,
  p_subscription_code text,
  p_status text,
  p_plan_code text,
  p_current_period_end timestamptz,
  p_occurred_at timestamptz,
  p_email_token text default null,
  p_manage_link text default null,
  p_cancel_at_period_end boolean default null,
  p_amount_minor bigint default null,
  p_currency text default null
)
returns text
language sql
security definer
set search_path = public
as $$
  select public.apply_provider_subscription(
    'paystack',
    p_user_id,
    p_customer_code,
    p_subscription_code,
    p_status,
    null, -- Paddle-only price id
    p_current_period_end,
    p_occurred_at,
    p_plan_code,
    p_cancel_at_period_end,
    p_manage_link,
    p_email_token,
    p_amount_minor,
    p_currency
  );
$$;

comment on function public.apply_paystack_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz,
  text, text, boolean, bigint, text
) is
  'Upserts the Paystack row of public.subscriptions from a verified event.';

revoke all on function public.apply_paystack_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz,
  text, text, boolean, bigint, text
) from public;
revoke all on function public.apply_paystack_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz,
  text, text, boolean, bigint, text
) from anon;
revoke all on function public.apply_paystack_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz,
  text, text, boolean, bigint, text
) from authenticated;
grant execute on function public.apply_paystack_subscription(
  uuid, text, text, text, text, timestamptz, timestamptz,
  text, text, boolean, bigint, text
) to service_role;
