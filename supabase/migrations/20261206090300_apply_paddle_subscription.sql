-- supabase/migrations/20261206090300_apply_paddle_subscription.sql
-- Ordered, idempotent application of Paddle subscription state.
--
-- Paddle delivers notifications at-least-once and *not* strictly in order, so a
-- late `subscription.updated` (say, "past_due") could otherwise overwrite a
-- newer "active". We therefore remember the `occurred_at` of the last applied
-- event per row and refuse to apply anything older or equal.
--
-- Service-role only: called by the paddle-webhook edge function.

alter table public.subscriptions
  add column if not exists paddle_event_at timestamptz;

comment on column public.subscriptions.paddle_event_at is
  'occurred_at of the newest Paddle event applied to this row (ordering guard).';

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
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result text;
begin
  -- Without these we cannot attribute the event to an account at all.
  if p_user_id is null or p_subscription_id is null or p_occurred_at is null then
    return 'ignored';
  end if;

  begin
    insert into public.subscriptions as s (
      user_id,
      paddle_customer_id,
      paddle_subscription_id,
      status,
      price_id,
      current_period_end,
      paddle_event_at,
      updated_at
    )
    values (
      p_user_id,
      p_customer_id,
      p_subscription_id,
      p_status,
      p_price_id,
      p_current_period_end,
      p_occurred_at,
      now()
    )
    on conflict (user_id) do update
      set paddle_customer_id = excluded.paddle_customer_id,
          paddle_subscription_id = excluded.paddle_subscription_id,
          status = excluded.status,
          price_id = excluded.price_id,
          current_period_end = excluded.current_period_end,
          paddle_event_at = excluded.paddle_event_at,
          updated_at = now()
      -- Ordering guard: never let an older notification win.
      where s.paddle_event_at is null
         or excluded.paddle_event_at >= s.paddle_event_at
    returning 'applied' into v_result;
  exception
    when unique_violation then
      -- e.g. this Paddle subscription id is already attached to another account
      -- (user bought while signed in to a second account). Not transient, so the
      -- webhook acknowledges instead of letting Paddle retry forever.
      return 'conflict';
  end;

  -- The `where` guard on the upsert suppressed the update: event is stale.
  return coalesce(v_result, 'stale');
end;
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
