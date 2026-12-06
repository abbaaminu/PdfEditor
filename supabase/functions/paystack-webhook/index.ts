// supabase/functions/paystack-webhook/index.ts
// Paystack webhook: the authority on subscription state for the NGN rail.
//
// Verification follows the Paystack docs exactly:
//
//   x-paystack-signature: <hex HMAC-SHA512 of the raw request body, key = secret>
//
// Nothing is parsed or acted on before the signature matches, and the function
// fails closed (500) when PAYSTACK_SECRET_KEY is missing. Paystack retries for 72
// hours unless it receives a 2xx, so:
//
//   * every delivery is recorded in `paystack_events` (dedupe key = event + sha256
//     of the raw body) and a repeat answers 200 without touching entitlements;
//   * events that cannot be attributed to an account answer 200 `ignored:*`
//     instead of 500, because retrying will not help;
//   * only our own failures (database/RPC) return 500 so Paystack does retry.
//
// Renewals frequently carry no metadata, so attribution falls back to the stored
// Paystack subscription code, then the customer code, then the reference created
// by paystack-init.
//
// Deploy: supabase functions deploy paystack-webhook   # verify_jwt = false

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const PAYSTACK_SECRET_KEY = Deno.env.get('PAYSTACK_SECRET_KEY') ?? '';

const MONTHLY_AMOUNT_KOBO =
  Number.parseInt(Deno.env.get('PAYSTACK_MONTHLY_AMOUNT_KOBO') ?? '', 10) || 200_000;
const CURRENCY = (Deno.env.get('PAYSTACK_CURRENCY') ?? 'NGN').toUpperCase();
const PLAN_CODE = Deno.env.get('PAYSTACK_PLAN_CODE') ?? '';

/** Used when a payload has no next_payment_date we can trust. */
const PROVISIONAL_PERIOD_MS = 31 * 24 * 60 * 60 * 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  throw new Error(
    'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. These are injected automatically by the Supabase Edge runtime.'
  );
}

const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const encoder = new TextEncoder();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** Length-independent comparison so a wrong signature cannot be probed by timing. */
function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * `x-paystack-signature` is the hex HMAC-SHA512 of the *raw* body keyed with the
 * secret key. `crypto.subtle.sign` + constant-time hex compare keeps that exact
 * contract without depending on `verify`'s BufferSource typing.
 */
async function verifySignature(rawBody: string, header: string | null): Promise<boolean> {
  if (!header || header.trim() === '') return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(PAYSTACK_SECRET_KEY),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
  return constantTimeEquals(toHex(new Uint8Array(mac)), header.trim().toLowerCase());
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return toHex(new Uint8Array(digest));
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

interface PaystackSubscriptionRef {
  subscription_code?: string;
  next_payment_date?: string;
  status?: string;
}

interface PaystackEventData {
  reference?: string;
  status?: string;
  amount?: number;
  currency?: string;
  paid_at?: string;
  metadata?: unknown;
  plan?: unknown;
  customer?: { customer_code?: string; email?: string };
  subscription?: PaystackSubscriptionRef | null;
  subscription_code?: string;
  email_token?: string;
  next_payment_date?: string;
  createdAt?: string;
  updatedAt?: string;
  invoice_code?: string;
  paid?: boolean;
  period_end?: string;
  transaction?: { reference?: string } | null;
}

interface PaystackWebhookEvent {
  event?: string;
  data?: PaystackEventData;
}

/** What an event tells us to write for the subscription row. */
interface AppliedState {
  status: string | null;
  periodEnd: string | null;
  cancelAtPeriodEnd: boolean | null;
  planCode: string | null;
  emailToken: string | null;
  amountMinor: number | null;
  currency: string | null;
  result: string;
}

/** Normalises Paystack's `status` strings onto the values the DB understands. */
function normalizeStatus(raw: string | undefined, fallback: string | null): string | null {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return fallback;
  if (value === 'active') return 'active';
  if (value === 'non-renewing') return 'non-renewing';
  if (value === 'cancelled' || value === 'canceled') return 'cancelled';
  if (value === 'attention') return 'attention';
  if (value === 'completed') return 'cancelled';
  return value;
}

function provisionalPeriodEnd(): string {
  return new Date(Date.now() + PROVISIONAL_PERIOD_MS).toISOString();
}

/**
 * Maps an event onto the state we persist. Returns `{ skip }` for events that
 * must be acknowledged but never applied (wrong currency/amount/plan).
 */
function stateForEvent(
  event: string,
  data: PaystackEventData
): AppliedState | { skip: string } {
  const subscription = data.subscription ?? null;
  const planCode = readPlanCode(data.plan);

  if (planCode && planCode !== PLAN_CODE) {
    return { skip: 'ignored:plan_mismatch' };
  }

  switch (event) {
    case 'charge.success': {
      const currency = (data.currency ?? '').toUpperCase();
      const amount = Number(data.amount);
      const expected = readPlanAmount(data.plan) ?? MONTHLY_AMOUNT_KOBO;
      if (currency !== CURRENCY) return { skip: 'ignored:currency_mismatch' };
      if (!Number.isFinite(amount) || amount < expected) {
        return { skip: 'ignored:amount_mismatch' };
      }
      return {
        status: 'active',
        periodEnd:
          toIsoDate(subscription?.next_payment_date) ??
          toIsoDate(data.next_payment_date) ??
          provisionalPeriodEnd(),
        cancelAtPeriodEnd: false,
        planCode,
        emailToken: data.email_token ?? null,
        amountMinor: Number.isFinite(amount) ? amount : null,
        currency,
        result: 'applied',
      };
    }

    case 'subscription.create': {
      const status = normalizeStatus(data.status, 'active') ?? 'active';
      return {
        status,
        periodEnd: toIsoDate(data.next_payment_date),
        cancelAtPeriodEnd: status === 'non-renewing',
        planCode,
        emailToken: data.email_token ?? null,
        amountMinor: Number.isFinite(Number(data.amount)) ? Number(data.amount) : null,
        currency: (data.currency ?? '').toUpperCase() || null,
        result: 'applied',
      };
    }

    case 'subscription.not_renew':
      // Customer cancelled: still paid until the next payment date.
      return {
        status: 'non-renewing',
        periodEnd: toIsoDate(data.next_payment_date),
        cancelAtPeriodEnd: true,
        planCode,
        emailToken: data.email_token ?? null,
        amountMinor: null,
        currency: null,
        result: 'applied:cancelling',
      };

    case 'subscription.disable':
      // Paystack stopped the subscription. Access runs to the paid-through date.
      return {
        status: 'cancelled',
        periodEnd: toIsoDate(data.next_payment_date),
        cancelAtPeriodEnd: true,
        planCode,
        emailToken: null,
        amountMinor: null,
        currency: null,
        result: 'applied:cancelled',
      };

    case 'invoice.create':
      // Upcoming renewal (usually 3 days out): keep the row fresh, leave the
      // status alone - the customer is still inside the paid period.
      return {
        status: null,
        periodEnd: toIsoDate(data.next_payment_date) ?? toIsoDate(data.period_end),
        cancelAtPeriodEnd: null,
        planCode,
        emailToken: null,
        amountMinor: null,
        currency: null,
        result: 'noted:pending_invoice',
      };

    case 'invoice.update': {
      const invoiceStatus = (data.status ?? '').toLowerCase();
      const paid = data.paid === true || invoiceStatus === 'success';
      const failed = invoiceStatus === 'failed';
      if (!paid && !failed) {
        return {
          status: null,
          periodEnd: toIsoDate(data.next_payment_date) ?? toIsoDate(data.period_end),
          cancelAtPeriodEnd: null,
          planCode,
          emailToken: null,
          amountMinor: null,
          currency: (data.currency ?? '').toUpperCase() || null,
          result: 'noted:invoice_pending',
        };
      }
      return {
        status: paid ? 'active' : 'attention',
        periodEnd: toIsoDate(data.period_end) ?? toIsoDate(data.next_payment_date),
        cancelAtPeriodEnd: paid ? false : null,
        planCode,
        emailToken: null,
        amountMinor: Number.isFinite(Number(data.amount)) ? Number(data.amount) : null,
        currency: (data.currency ?? '').toUpperCase() || null,
        result: paid ? 'applied:renewed' : 'applied:payment_failed',
      };
    }

    case 'invoice.payment_failed':
      // Renewal charge failed: Paystack retries; meanwhile Pro is on hold.
      return {
        status: 'attention',
        periodEnd: toIsoDate(data.next_payment_date) ?? toIsoDate(data.period_end),
        cancelAtPeriodEnd: null,
        planCode,
        emailToken: null,
        amountMinor: null,
        currency: null,
        result: 'applied:payment_failed',
      };

    default:
      return { skip: 'ignored:unsupported_event' };
  }
}

interface Attribution {
  userId: string | null;
  reference: string | null;
  subscriptionCode: string | null;
  customerCode: string | null;
  source: string;
}

/**
 * Works out which account an event belongs to.
 *
 * Order matters: metadata is present on the checkout charge and is the most
 * explicit signal; renewals normally carry no metadata at all, so we fall back to
 * the subscription code, then the customer code, then the reference paystack-init
 * recorded before sending the customer to the payment page.
 */
async function resolveAttribution(
  data: PaystackEventData,
  metadata: Record<string, unknown>
): Promise<Attribution> {
  const subscriptionCode =
    (typeof data.subscription?.subscription_code === 'string' &&
      data.subscription.subscription_code) ||
    (typeof data.subscription_code === 'string' && data.subscription_code) ||
    null;
  const customerCode =
    typeof data.customer?.customer_code === 'string' ? data.customer.customer_code : null;
  const reference =
    (typeof data.reference === 'string' && data.reference) ||
    (typeof data.transaction?.reference === 'string' && data.transaction.reference) ||
    null;

  const metadataUserId =
    typeof metadata.user_id === 'string' && UUID_PATTERN.test(metadata.user_id)
      ? metadata.user_id
      : null;

  const base = { reference, subscriptionCode, customerCode };

  if (metadataUserId) {
    return { ...base, userId: metadataUserId, source: 'metadata' };
  }

  if (subscriptionCode) {
    const { data: row } = await supabaseAdmin
      .from('subscriptions')
      .select('user_id')
      .eq('provider', 'paystack')
      .eq('provider_subscription_id', subscriptionCode)
      .maybeSingle();
    if (typeof row?.user_id === 'string') {
      return { ...base, userId: row.user_id, source: 'subscription_code' };
    }
  }

  if (customerCode) {
    const { data: row } = await supabaseAdmin
      .from('subscriptions')
      .select('user_id')
      .eq('provider', 'paystack')
      .eq('provider_customer_id', customerCode)
      .maybeSingle();
    if (typeof row?.user_id === 'string') {
      return { ...base, userId: row.user_id, source: 'customer_code' };
    }
  }

  if (reference) {
    const { data: checkout } = await supabaseAdmin
      .from('paystack_checkouts')
      .select('user_id')
      .eq('reference', reference)
      .maybeSingle();
    if (typeof checkout?.user_id === 'string') {
      return { ...base, userId: checkout.user_id, source: 'reference' };
    }
  }

  return { ...base, userId: null, source: 'unattributed' };
}

serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  // Fail closed: without the secret every delivery is rejected.
  if (!PAYSTACK_SECRET_KEY || !PLAN_CODE) {
    console.error(
      '[paystack-webhook] PAYSTACK_SECRET_KEY / PAYSTACK_PLAN_CODE are not configured - refusing all deliveries. ' +
        'Set them with `supabase secrets set PAYSTACK_SECRET_KEY=... PAYSTACK_PLAN_CODE=...`.'
    );
    return json({ error: 'Webhook is not configured' }, 500);
  }

  // The signature covers the exact bytes Paystack sent, so verify before parsing.
  const rawBody = await req.text();
  const signatureValid = await verifySignature(
    rawBody,
    req.headers.get('x-paystack-signature')
  );

  if (!signatureValid) {
    console.warn('[paystack-webhook] rejected delivery: invalid x-paystack-signature');
    return json({ error: 'Invalid signature' }, 401);
  }

  let event: PaystackWebhookEvent;
  try {
    event = JSON.parse(rawBody) as PaystackWebhookEvent;
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const eventType = typeof event.event === 'string' ? event.event.trim() : '';
  const data = event.data ?? {};

  try {
    // Retries of the same delivery produce byte-identical bodies.
    const dedupeKey = `${eventType || 'unknown'}:${await sha256Hex(rawBody)}`;
    const metadata = readMetadata(data.metadata);
    const attribution = await resolveAttribution(data, metadata);

    const { error: insertError } = await supabaseAdmin.from('paystack_events').insert({
      dedupe_key: dedupeKey,
      event_type: eventType || 'unknown',
      reference: attribution.reference,
      subscription_code: attribution.subscriptionCode,
      user_id: attribution.userId,
      payload: event,
    });

    if (insertError) {
      // Primary-key collision: Paystack is retrying a delivery we already handled.
      if (insertError.code === '23505') {
        return json({ ok: true, handled: false, result: 'duplicate', event_type: eventType });
      }
      console.error('[paystack-webhook] could not record event:', insertError.message);
      return json({ error: 'Could not record webhook event' }, 500);
    }

    const finish = async (
      result: string,
      body: Record<string, unknown> = {}
    ): Promise<Response> => {
      const { error: resultError } = await supabaseAdmin
        .from('paystack_events')
        .update({ result })
        .eq('dedupe_key', dedupeKey);
      if (resultError) {
        console.error('[paystack-webhook] could not record event result:', resultError.message);
      }
      return json({ ok: true, result, event_type: eventType, ...body });
    };

    if (!eventType) {
      return finish('ignored:missing_event');
    }

    // Acknowledge, do not retry: there is no account we could credit.
    if (attribution.source === 'unattributed') {
      console.warn(
        `[paystack-webhook] ${eventType}: cannot attribute to a user ` +
          `(subscription=${attribution.subscriptionCode ?? 'none'}, ` +
          `reference=${attribution.reference ?? 'none'})`
      );
      return finish('ignored:unattributed', {
        reference: attribution.reference,
        subscription_code: attribution.subscriptionCode,
      });
    }

    const state = stateForEvent(eventType, data);
    if ('skip' in state) {
      return finish(state.skip, {
        reference: attribution.reference,
        subscription_code: attribution.subscriptionCode,
      });
    }

    const userId = attribution.userId as string;
    const occurredAt =
      toIsoDate(data.paid_at) ??
      toIsoDate(data.updatedAt) ??
      toIsoDate(data.createdAt) ??
      new Date().toISOString();

    // Prefer the code in the payload; otherwise reuse the stored one for this
    // user, and finally fall back to the reference so the very first charge (which
    // can land before subscription.create) still grants access.
    let subscriptionCode = attribution.subscriptionCode;
    if (!subscriptionCode) {
      const { data: existingRow } = await supabaseAdmin
        .from('subscriptions')
        .select('provider_subscription_id')
        .eq('user_id', userId)
        .eq('provider', 'paystack')
        .maybeSingle();
      subscriptionCode =
        (existingRow?.provider_subscription_id as string | null) ??
        (attribution.reference ? `ref-${attribution.reference}` : null);
    }
    if (!subscriptionCode) {
      return finish('ignored:missing_subscription_id', { reference: attribution.reference });
    }

    const { data: applied, error: applyError } = await supabaseAdmin.rpc(
      'apply_paystack_subscription',
      {
        p_user_id: userId,
        p_customer_code: attribution.customerCode,
        p_subscription_code: subscriptionCode,
        p_status: state.status,
        p_plan_code: state.planCode,
        p_current_period_end: state.periodEnd,
        p_occurred_at: occurredAt,
        p_email_token: state.emailToken,
        p_cancel_at_period_end: state.cancelAtPeriodEnd,
        p_amount_minor: state.amountMinor,
        p_currency: state.currency,
      }
    );

    if (applyError) {
      // Our failure, not Paystack's: return 500 so the delivery is retried.
      console.error('[paystack-webhook] apply_paystack_subscription failed:', applyError.message);
      return json({ error: 'Could not apply subscription state' }, 500);
    }

    if (attribution.reference) {
      await supabaseAdmin
        .from('paystack_checkouts')
        .update({ consumed_at: new Date().toISOString() })
        .eq('reference', attribution.reference)
        .eq('user_id', userId)
        .is('consumed_at', null);
    }

    const result = typeof applied === 'string' && applied !== '' ? applied : state.result;
    return finish(result, {
      reference: attribution.reference,
      subscription_code: subscriptionCode,
      attributed_by: attribution.source,
      status: state.status,
      current_period_end: state.periodEnd,
    });
  } catch (err) {
    console.error('[paystack-webhook] unhandled error:', err);
    const message = err instanceof Error ? err.message : 'Internal server error';
    return json({ error: message }, 500);
  }
});
