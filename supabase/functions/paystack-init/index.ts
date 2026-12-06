// supabase/functions/paystack-init/index.ts
// Starts a Paystack subscription checkout for the signed-in user.
//
// The browser never sees PAYSTACK_SECRET_KEY and never chooses the price: the
// account comes from the verified JWT and the amount/plan come from the
// environment, so a caller cannot pay ₦1 for Pro. Paystack generates the hosted
// checkout page and we return its `authorization_url`.
//
// Blocking rule: a user who already has a live subscription (Paddle or Paystack)
// is refused with 409, so nobody ends up paying twice by accident.
//
// Deploy:
//   supabase secrets set PAYSTACK_SECRET_KEY=sk_live_... PAYSTACK_PLAN_CODE=PLN_...
//   # optional: PAYSTACK_MONTHLY_AMOUNT_KOBO (default 200000 = NGN 2,000)
//   #           PAYSTACK_CURRENCY (default NGN)
//   supabase functions deploy paystack-init   # verify_jwt = true in config.toml

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

// Never logged, never returned to the browser.
const PAYSTACK_SECRET_KEY = Deno.env.get('PAYSTACK_SECRET_KEY') ?? '';

const PAYSTACK_API = 'https://api.paystack.co';

/** The single monthly plan this app sells on Paystack (amount is in kobo). */
const MONTHLY_AMOUNT_KOBO =
  Number.parseInt(Deno.env.get('PAYSTACK_MONTHLY_AMOUNT_KOBO') ?? '', 10) || 200_000;
const CURRENCY = (Deno.env.get('PAYSTACK_CURRENCY') ?? 'NGN').toUpperCase();
const PLAN_CODE = Deno.env.get('PAYSTACK_PLAN_CODE') ?? '';

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  throw new Error(
    'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. These are injected automatically by the Supabase Edge runtime.'
  );
}

const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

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
 * Mirrors `public.subscription_status_grants()` in
 * supabase/migrations/20261207090000_subscriptions_per_provider.sql.
 * Kept in sync so the "one subscription at a time" check matches the database.
 */
function subscriptionGrantsPro(status: string | null, periodEnd: string | null): boolean {
  const normalized = (status ?? '').trim().toLowerCase();
  const end = periodEnd ? Date.parse(periodEnd) : Number.NaN;
  const paidThrough = Number.isFinite(end) ? end > Date.now() : null;

  switch (normalized) {
    case 'active':
    case 'trialing':
      return paidThrough === null ? true : paidThrough;
    case 'non-renewing':
    case 'canceled':
    case 'cancelled':
      return paidThrough === true;
    default:
      return false;
  }
}

/** Paystack references accept alphanumerics plus `-`, `:`, `.` and `=`. */
function createReference(): string {
  const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return `pro-${Date.now().toString(36)}-${suffix}`;
}

/** Only ever send the customer back to an http(s) page we can trust. */
function sanitizeCallbackUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

interface PaystackInitializeResponse {
  status?: boolean;
  message?: string;
  data?: {
    authorization_url?: string;
    access_code?: string;
    reference?: string;
  };
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  // Fail closed: without the secret and a plan there is nothing to sell.
  if (!PAYSTACK_SECRET_KEY || !PLAN_CODE) {
    console.error(
      '[paystack-init] PAYSTACK_SECRET_KEY / PAYSTACK_PLAN_CODE are not configured - refusing to start a checkout. ' +
        'Set them with `supabase secrets set PAYSTACK_SECRET_KEY=... PAYSTACK_PLAN_CODE=...`.'
    );
    return json({ error: 'Paystack is not configured.' }, 500);
  }

  try {
    const authorization = req.headers.get('Authorization') ?? '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';
    if (!token) {
      return json({ error: 'Log in to subscribe.' }, 401);
    }

    const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) {
      return json({ error: 'Your session has expired. Log in again.' }, 401);
    }

    // The email comes from the verified account, never from the request body.
    if (!user.email) {
      return json({ error: 'Your account has no email address to bill.' }, 400);
    }

    let payload: { callbackUrl?: unknown } = {};
    try {
      payload = (await req.json()) as { callbackUrl?: unknown };
    } catch {
      // A missing/non-JSON body is fine: the callback URL is optional.
      payload = {};
    }
    const callbackUrl = sanitizeCallbackUrl(payload?.callbackUrl);

    // One live subscription at a time, across both rails.
    const { data: existing, error: existingError } = await supabaseAdmin
      .from('subscriptions')
      .select('provider, status, current_period_end')
      .eq('user_id', user.id);

    if (existingError) {
      console.error('[paystack-init] could not read subscriptions:', existingError.message);
      return json({ error: 'Could not start checkout right now. Try again.' }, 500);
    }

    const blocking = (existing ?? []).find((row) =>
      subscriptionGrantsPro(row.status as string | null, row.current_period_end as string | null)
    );
    if (blocking) {
      return json(
        {
          error: 'You already have an active subscription.',
          code: 'already_subscribed',
          provider: blocking.provider,
        },
        409
      );
    }

    const reference = createReference();

    const requestBody: Record<string, unknown> = {
      email: user.email,
      amount: MONTHLY_AMOUNT_KOBO,
      currency: CURRENCY,
      plan: PLAN_CODE,
      reference,
      // Card only: the plan is card-billed, nothing else is offered.
      channels: ['card'],
      metadata: {
        user_id: user.id,
        provider: 'paystack',
        plan: 'monthly',
      },
    };
    if (callbackUrl) requestBody.callback_url = callbackUrl;

    const response = await fetch(`${PAYSTACK_API}/transaction/initialize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    const result = (await response.json().catch(() => ({}))) as PaystackInitializeResponse;

    const authorizationUrl = result?.data?.authorization_url;
    if (!response.ok || result?.status !== true || typeof authorizationUrl !== 'string') {
      console.error(
        `[paystack-init] initialize failed (HTTP ${response.status}):`,
        result?.message ?? 'unknown error'
      );
      return json({ error: result?.message ?? 'Could not start checkout. Try again.' }, 502);
    }

    // Attribution record: the first charge may arrive before subscription.create,
    // and its metadata is the only thing tying the money to an account.
    const { error: recordError } = await supabaseAdmin.from('paystack_checkouts').upsert(
      {
        reference,
        user_id: user.id,
        amount_minor: MONTHLY_AMOUNT_KOBO,
        currency: CURRENCY,
        plan_code: PLAN_CODE,
      },
      { onConflict: 'reference', ignoreDuplicates: true }
    );
    if (recordError) {
      // Not fatal: the charge metadata still attributes the payment.
      console.error('[paystack-init] could not record checkout reference:', recordError.message);
    }

    return json({
      authorization_url: authorizationUrl,
      access_code: result?.data?.access_code ?? null,
      reference: result?.data?.reference ?? reference,
    });
  } catch (err) {
    console.error('[paystack-init] unhandled error:', err);
    return json({ error: 'Could not start checkout. Try again.' }, 500);
  }
});
