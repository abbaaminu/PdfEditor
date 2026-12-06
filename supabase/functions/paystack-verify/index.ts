// supabase/functions/paystack-verify/index.ts
// Verifies a Paystack checkout the browser came back from.
//
// Called after the redirect with `?reference=...`, it re-reads the transaction
// from Paystack with the secret key and refuses anything that is not a fully paid
// NGN 2,000 charge for *this* monthly plan belonging to *this* user:
//
//   * `status === 'success'`   (a pending/abandoned/failed charge grants nothing)
//   * `currency === 'NGN'` and `amount === plan amount`
//   * `plan.plan_code === PAYSTACK_PLAN_CODE`
//   * `metadata.user_id === <JWT user>` (or a checkout record created for them)
//
// It is *not* the authority on its own: the webhook is. Verify only writes the
// same subscription row the webhook writes, so a customer whose webhook is late
// still gets access immediately; the webhook later corrects the details.
//
// Deploy: supabase functions deploy paystack-verify   # verify_jwt = true

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const PAYSTACK_SECRET_KEY = Deno.env.get('PAYSTACK_SECRET_KEY') ?? '';
const PAYSTACK_API = 'https://api.paystack.co';

const MONTHLY_AMOUNT_KOBO =
  Number.parseInt(Deno.env.get('PAYSTACK_MONTHLY_AMOUNT_KOBO') ?? '', 10) || 200_000;
const CURRENCY = (Deno.env.get('PAYSTACK_CURRENCY') ?? 'NGN').toUpperCase();
const PLAN_CODE = Deno.env.get('PAYSTACK_PLAN_CODE') ?? '';

/** Fallback period when Paystack has not told us the next payment date yet. */
const PROVISIONAL_PERIOD_MS = 31 * 24 * 60 * 60 * 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE_PATTERN = /^[A-Za-z0-9.:=_@-]{6,120}$/;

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

/** Paystack echoes `metadata` as sent, but some payloads carry it as a JSON string. */
function readMetadata(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function toIsoDate(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function readPlanCode(plan: unknown): string | null {
  if (typeof plan === 'string' && plan.trim() !== '') return plan.trim();
  if (plan && typeof plan === 'object') {
    const code = (plan as { plan_code?: unknown }).plan_code;
    if (typeof code === 'string' && code.trim() !== '') return code.trim();
  }
  return null;
}

function readPlanAmount(plan: unknown): number | null {
  if (plan && typeof plan === 'object') {
    const amount = Number((plan as { amount?: unknown }).amount);
    if (Number.isFinite(amount) && amount > 0) return amount;
  }
  return null;
}

interface PaystackVerifyResponse {
  status?: boolean;
  message?: string;
  data?: {
    status?: string;
    reference?: string;
    amount?: number;
    currency?: string;
    paid_at?: string;
    metadata?: unknown;
    plan?: unknown;
    subscription?: { subscription_code?: string; next_payment_date?: string } | null;
    subscription_code?: string;
    customer?: { customer_code?: string };
  };
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  if (!PAYSTACK_SECRET_KEY || !PLAN_CODE) {
    console.error(
      '[paystack-verify] PAYSTACK_SECRET_KEY / PAYSTACK_PLAN_CODE are not configured - cannot verify.'
    );
    return json({ error: 'Paystack is not configured.' }, 500);
  }

  try {
    const authorization = req.headers.get('Authorization') ?? '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';
    if (!token) {
      return json({ error: 'Log in to confirm your payment.' }, 401);
    }

    const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) {
      return json({ error: 'Your session has expired. Log in again.' }, 401);
    }

    const payload = (await req.json().catch(() => null)) as { reference?: unknown } | null;
    const reference = typeof payload?.reference === 'string' ? payload.reference.trim() : '';
    if (!REFERENCE_PATTERN.test(reference)) {
      return json({ error: 'Missing payment reference.' }, 400);
    }

    const response = await fetch(
      `${PAYSTACK_API}/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const result = (await response.json().catch(() => ({}))) as PaystackVerifyResponse;
    const transaction = result?.data;

    if (!response.ok || result?.status !== true || !transaction) {
      console.warn(`[paystack-verify] verify failed (HTTP ${response.status}) for ${reference}`);
      return json({ error: result?.message ?? 'Could not verify that payment.' }, 400);
    }

    if (transaction.status !== 'success') {
      return json(
        { verified: false, error: `Payment is ${transaction.status ?? 'not successful'}.` },
        409
      );
    }

    // Currency and amount must match the plan we sell.
    const currency = (transaction.currency ?? '').toUpperCase();
    const amount = Number(transaction.amount);
    const expectedAmount = readPlanAmount(transaction.plan) ?? MONTHLY_AMOUNT_KOBO;

    if (currency !== CURRENCY) {
      console.warn(`[paystack-verify] currency mismatch for ${reference}: ${currency}`);
      return json({ verified: false, error: 'Payment currency does not match.' }, 409);
    }
    if (!Number.isFinite(amount) || amount < expectedAmount) {
      console.warn(`[paystack-verify] amount mismatch for ${reference}: ${amount}`);
      return json({ verified: false, error: 'Payment amount does not match the plan.' }, 409);
    }

    // ...and it must be the monthly plan, not some other product.
    const planCode = readPlanCode(transaction.plan);
    if (planCode !== PLAN_CODE) {
      console.warn(`[paystack-verify] plan mismatch for ${reference}: ${planCode ?? 'none'}`);
      return json({ verified: false, error: 'Payment is not for the Pro plan.' }, 409);
    }

    // Ownership: the transaction metadata (or our own checkout record) must point
    // at the authenticated user, so a leaked reference cannot unlock an account.
    const metadata = readMetadata(transaction.metadata);
    const metadataUserId =
      typeof metadata.user_id === 'string' && UUID_PATTERN.test(metadata.user_id)
        ? metadata.user_id
        : null;

    let ownedByCaller = metadataUserId === user.id;
    if (!ownedByCaller) {
      const { data: checkout } = await supabaseAdmin
        .from('paystack_checkouts')
        .select('user_id')
        .eq('reference', reference)
        .maybeSingle();
      ownedByCaller = checkout?.user_id === user.id;
    }
    if (!ownedByCaller) {
      console.warn(`[paystack-verify] reference ${reference} is not owned by ${user.id}`);
      return json({ verified: false, error: 'That payment belongs to another account.' }, 403);
    }

    const subscriptionCode =
      (typeof transaction.subscription?.subscription_code === 'string' &&
        transaction.subscription.subscription_code) ||
      (typeof transaction.subscription_code === 'string' && transaction.subscription_code) ||
      null;

    // Keep the real subscription code if a webhook already stored one: overwriting
    // it with the provisional id would break attribution of later renewals.
    let providerSubscriptionId = subscriptionCode;
    if (!providerSubscriptionId) {
      const { data: existingRow } = await supabaseAdmin
        .from('subscriptions')
        .select('provider_subscription_id')
        .eq('user_id', user.id)
        .eq('provider', 'paystack')
        .maybeSingle();
      providerSubscriptionId =
        (existingRow?.provider_subscription_id as string | null) ?? `ref-${reference}`;
    }

    const nextPaymentDate = toIsoDate(transaction.subscription?.next_payment_date);
    const currentPeriodEnd =
      nextPaymentDate ?? new Date(Date.now() + PROVISIONAL_PERIOD_MS).toISOString();
    const occurredAt = toIsoDate(transaction.paid_at) ?? new Date().toISOString();

    const { data: applied, error: applyError } = await supabaseAdmin.rpc(
      'apply_paystack_subscription',
      {
        p_user_id: user.id,
        p_customer_code: transaction.customer?.customer_code ?? null,
        p_subscription_code: providerSubscriptionId,
        p_status: 'active',
        p_plan_code: planCode,
        p_current_period_end: currentPeriodEnd,
        p_occurred_at: occurredAt,
        p_cancel_at_period_end: false,
        p_amount_minor: Number.isFinite(amount) ? amount : null,
        p_currency: currency,
      }
    );

    if (applyError) {
      console.error('[paystack-verify] apply_paystack_subscription failed:', applyError.message);
      return json({ error: 'Payment verified but activation failed. Contact support.' }, 500);
    }

    // Attribution record is now consumed; harmless if the reference was not ours.
    await supabaseAdmin
      .from('paystack_checkouts')
      .update({ consumed_at: new Date().toISOString() })
      .eq('reference', reference)
      .eq('user_id', user.id)
      .is('consumed_at', null);

    const { data: entitlement } = await supabaseAdmin.rpc('has_active_entitlement', {
      p_user_id: user.id,
    });

    return json({
      ok: true,
      verified: true,
      reference,
      subscription_code: providerSubscriptionId,
      result: typeof applied === 'string' ? applied : 'applied',
      pro: entitlement === true,
    });
  } catch (err) {
    console.error('[paystack-verify] unhandled error:', err);
    return json({ error: 'Could not verify that payment. Try again.' }, 500);
  }
});
