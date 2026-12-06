// supabase/functions/redeem-code/index.ts
// Server-side promo / license code redemption.
//
// The browser previously looked codes up in a `VITE_PROMO_CODES` env var, wrote
// a flag to localStorage and could mint itself Pro. Now the only way a code can
// grant anything is here: the caller must be signed in (Supabase verifies the
// JWT because `verify_jwt = true` in config.toml), the code is hashed and looked
// up with the service-role key, and the grant is written by the
// `redeem_license_key()` SQL function - atomic, idempotent and rate-limited by
// the code's own redemption budget.
//
// Codes are stored hashed, so seed them the same way this function hashes them:
//   insert into public.license_keys (code_hash, label, max_redemptions)
//   values (
//     encode(digest(upper(regexp_replace('PRO-LAUNCH', '\s', '', 'g')), 'sha256'), 'hex'),
//     'Launch promo', 100
//   );
// (requires `create extension if not exists pgcrypto;`)
//
// Deploy: supabase functions deploy redeem-code   # verify_jwt = true in config.toml

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  throw new Error(
    'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. These are injected automatically by the Supabase Edge runtime.'
  );
}

const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// Auth is a bearer token, not a cookie, so a wildcard origin is safe here and
// keeps the function usable from the Capacitor/Electron webviews too.
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

/**
 * Must match the normalisation used when seeding `license_keys`:
 * trim, upper-case, drop every whitespace character.
 */
function normalizeCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** Response copy kept deliberately vague for unknown/revoked/expired codes. */
const INVALID_MESSAGE = 'That code is not valid.';

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  try {
    const authorization = req.headers.get('Authorization') ?? '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';

    if (!token) {
      return json({ error: 'Log in to redeem a code.' }, 401);
    }

    // Validates the JWT against GoTrue with the service-role client.
    const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) {
      return json({ error: 'Your session has expired. Log in again.' }, 401);
    }

    let payload: unknown = null;
    try {
      payload = await req.json();
    } catch {
      return json({ error: INVALID_MESSAGE }, 400);
    }

    const code = normalizeCode((payload as { code?: unknown } | null)?.code);
    if (code.length < 4 || code.length > 128) {
      return json({ error: INVALID_MESSAGE }, 400);
    }

    const codeHash = await sha256Hex(code);

    const { data: outcome, error: redeemError } = await supabaseAdmin.rpc(
      'redeem_license_key',
      { p_code_hash: codeHash, p_user_id: user.id }
    );

    if (redeemError) {
      console.error('[redeem-code] redeem_license_key failed:', redeemError.message);
      return json({ error: 'Could not redeem the code right now. Try again.' }, 500);
    }

    switch (outcome) {
      case 'granted':
        return json({ ok: true, message: 'Pro unlocked.' });
      case 'already_granted':
        return json({ ok: true, message: 'This code is already on your account.' });
      case 'exhausted':
        return json({ error: 'This code has already been fully redeemed.' }, 409);
      case 'invalid':
      case 'revoked':
      case 'expired':
        return json({ error: INVALID_MESSAGE }, 404);
      default:
        console.error('[redeem-code] unexpected outcome:', outcome);
        return json({ error: 'Could not redeem the code right now. Try again.' }, 500);
    }
  } catch (err) {
    console.error('[redeem-code] unhandled error:', err);
    return json({ error: 'Could not redeem the code right now. Try again.' }, 500);
  }
});
