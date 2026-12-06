-- supabase/migrations/20261206090000_create_license_keys.sql
-- Server-side promo / license codes.
--
-- Codes are stored as SHA-256 hashes (lower-case hex) of the *normalised* code
-- so this table is never a plaintext list of working codes. It is deliberately
-- unreadable and unwritable from the browser: RLS is enabled with zero policies
-- and every privilege is revoked from `anon` / `authenticated`. Only the
-- service-role client (the `redeem-code` edge function) touches it, through the
-- `redeem_license_key` function at the bottom of this file.

create table if not exists public.license_keys (
  code_hash text primary key, -- sha256 hex of the uppercased trimmed code
  label text,
  max_redemptions integer not null default 1 check (max_redemptions > 0),
  redemption_count integer not null default 0 check (redemption_count >= 0),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

comment on table public.license_keys is
  'Hashed promo/license codes. Server-side only: no anon/authenticated grants.';

alter table public.license_keys enable row level security;

-- Belt and braces: even if a policy is ever added by mistake, no client role
-- holds a privilege on the table.
revoke all on public.license_keys from anon;
revoke all on public.license_keys from authenticated;

create index if not exists license_keys_expires_at_idx
  on public.license_keys (expires_at);

-- Redemption happens in `public.redeem_license_key(text, uuid)`, defined in
-- 20261206090100_create_pro_grants.sql (it inserts into public.pro_grants, so
-- that table has to exist first).
