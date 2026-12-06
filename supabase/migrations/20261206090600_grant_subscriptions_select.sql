-- supabase/migrations/20261206090600_grant_subscriptions_select.sql
-- The RLS policy "Users read their own subscription" already existed, but the
-- table-level GRANT was never issued, so `select` from PostgREST still failed
-- with 42501 ("permission denied for table subscriptions"). Without the grant
-- no client could observe its own subscription row.
--
-- This also (re)adds the table to the realtime publication idempotently - the
-- original migration would error on a second run.

grant select on public.subscriptions to authenticated;

do $$
begin
  if exists (
    select 1 from pg_publication where pubname = 'supabase_realtime'
  ) and not exists (
    select 1
      from pg_publication_tables
     where pubname = 'supabase_realtime'
       and schemaname = 'public'
       and tablename = 'subscriptions'
  ) then
    alter publication supabase_realtime add table public.subscriptions;
  end if;
end;
$$;
