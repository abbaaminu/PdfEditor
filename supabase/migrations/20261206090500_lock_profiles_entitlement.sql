-- supabase/migrations/20261206090500_lock_profiles_entitlement.sql
-- `profiles.is_pro` is server-derived state: close the client write path.
--
-- The previous policies let a signed-in user insert/update their own profiles
-- row (as long as a subscription existed). That was the only reason the browser
-- was ever allowed to write an entitlement, and it is no longer needed: the
-- webhook + triggers in 20261206090400_sync_profiles_is_pro.sql own the column.
--
-- After this migration a browser POST/PATCH to `profiles` fails with 401/403,
-- so `{ is_pro: true }` can never be self-granted.

drop policy if exists "Users confirm their own paid profile" on public.profiles;
drop policy if exists "Users update their own paid profile" on public.profiles;

-- Reads stay: the client needs to poll its own row to observe the webhook.
drop policy if exists "Users read their own profile" on public.profiles;
create policy "Users read their own profile"
on public.profiles
for select
to authenticated
using (auth.uid() = id);

grant select on public.profiles to authenticated;
revoke insert, update, delete on public.profiles from anon;
revoke insert, update, delete on public.profiles from authenticated;
