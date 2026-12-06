-- supabase/migrations/20261206090200_create_paddle_events.sql
-- Audit + idempotency log for Paddle webhook deliveries.
--
-- Every verified notification is recorded here *before* it is applied. The
-- `notification_id` primary key makes Paddle's at-least-once retries
-- idempotent: a duplicate insert fails with 23505 and the handler answers 200
-- without touching entitlements twice.
--
-- Service-role only: RLS on, no policies, no client grants.

create table if not exists public.paddle_events (
  notification_id text primary key,
  event_type text not null,
  occurred_at timestamptz not null,
  subscription_id text,
  -- Deliberately *not* a foreign key: this is an audit log and a notification
  -- carrying an unknown user id must not fail the whole delivery.
  user_id uuid,
  -- applied | stale | ignored | duplicate (+ short reason)
  result text,
  payload jsonb,
  received_at timestamptz not null default now()
);

comment on table public.paddle_events is
  'Verified Paddle notifications (dedupe by notification_id) and their outcome.';

create index if not exists paddle_events_subscription_idx
  on public.paddle_events (subscription_id, occurred_at desc);

create index if not exists paddle_events_user_idx
  on public.paddle_events (user_id, occurred_at desc);

alter table public.paddle_events enable row level security;

revoke all on public.paddle_events from anon;
revoke all on public.paddle_events from authenticated;
