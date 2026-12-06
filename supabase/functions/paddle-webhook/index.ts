// supabase/functions/paddle-webhook/index.ts
// Paddle **Billing** webhook that keeps `subscriptions` / `profiles` in sync.
//
// Verified with the Paddle Billing signature scheme (NOT the Paddle Classic
// `Paddle-Secret-Key` header):
//
//   Paddle-Signature: ts=<unix seconds>;h1=<hex hmac sha256>
//   h1 = HMAC_SHA256(secret, "<ts>:<raw request body>")
//
// Handling:
//   * every delivery is signature-checked against PADDLE_WEBHOOK_SECRET and the
//     handler fails closed (500) when that secret is missing;
//   * deliveries are logged in `paddle_events` keyed by `notification_id`, so
//     Paddle's at-least-once retries are idempotent;
//   * state is applied through `apply_paddle_subscription()`, which refuses to
//     let an older `occurred_at` overwrite a newer one;
//   * `profiles.is_pro` is derived by a database trigger from the resulting
//     subscription / grant rows - this function never writes it directly.
//
// Deploy:
//   supabase secrets set PADDLE_WEBHOOK_SECRET=pdl_ntfset_...
//   supabase functions deploy paddle-webhook   # config.toml sets verify_jwt = false
//
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by the Edge runtime.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

// Paddle calls this endpoint without a Supabase JWT, so the only credential is
// the signature below. Never log or return this value.
const WEBHOOK_SECRET =
  Deno.env.get('PADDLE_WEBHOOK_SECRET') ?? Deno.env.get('PADDLE_WEBHOOK_SECRET_KEY') ?? '';

// Paddle's documented default is a 5 second tolerance.
const SIGNATURE_TOLERANCE_SECONDS =
  Number.parseInt(Deno.env.get('PADDLE_SIGNATURE_TOLERANCE_SECONDS') ?? '', 10) || 5;

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  throw new Error(
    'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. These are injected automatically by the Supabase Edge runtime.'
  );
}

// Service-role client: bypasses RLS so webhooks can write subscriptions.
const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

/** Subscription lifecycle events that can change entitlement. */
const HANDLED_EVENT_TYPES = new Set([
  'subscription.created',
  'subscription.updated',
  'subscription.activated',
  'subscription.trialing',
  'subscription.canceled',
  'subscription.past_due',
  'subscription.paused',
  'subscription.resumed',
  'subscription.imported',
]);

/** Fallback status when a notification omits `data.status`. */
const STATUS_BY_EVENT_TYPE: Record<string, string> = {
  'subscription.activated': 'active',
  'subscription.resumed': 'active',
  'subscription.trialing': 'trialing',
  'subscription.canceled': 'canceled',
  'subscription.past_due': 'past_due',
  'subscription.paused': 'paused',
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PaddleSubscriptionEventData {
  id?: string;
  customer_id?: string;
  status?: string;
  custom_data?: { user_id?: string };
  items?: Array<{ price?: { id?: string } }>;
  /** Paddle classic webhooks provide an epoch-seconds timestamp. */
  current_period_end?: string | number;
  /** Paddle Billing (v2) exposes the billing window instead. */
  current_billing_period?: { ends_at?: string };
}

interface PaddleWebhookEvent {
  event_type?: string;
  notification_id?: string;
  event_id?: string;
  occurred_at?: string;
  data?: PaddleSubscriptionEventData;
}

interface SignatureCheck {
  ok: boolean;
  /** HTTP status to answer with when `ok` is false. */
  status: number;
  reason: string;
}

const encoder = new TextEncoder();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Normalise a Paddle date into a Postgres timestamptz-compatible string. */
function toIsoDate(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    // Treat bare numbers as epoch seconds (Paddle classic convention).
    const date = new Date(value * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    bytes[i] = byte;
  }
  return bytes;
}

/**
 * Pull `ts` and `h1` out of `Paddle-Signature`.
 * The header is `ts=<unix>;h1=<hex>` and may contain extra parameters.
 */
function parseSignatureHeader(header: string): { ts: string; h1: string } | null {
  let ts = '';
  let h1 = '';
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === 'ts') ts = value;
    else if (key === 'h1') h1 = value;
  }
  return ts && h1 ? { ts, h1 } : null;
}

/**
 * Verify a Paddle Billing webhook signature.
 *
 * `crypto.subtle.verify` compares in constant time, so this is not vulnerable to
 * the timing attacks a plain `===` on hex strings would allow.
 */
async function verifySignature(
  rawBody: string,
  header: string | null,
  secret: string,
  toleranceSeconds: number
): Promise<SignatureCheck> {
  if (!header) {
    return { ok: false, status: 401, reason: 'missing Paddle-Signature header' };
  }

  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return { ok: false, status: 400, reason: 'malformed Paddle-Signature header' };
  }

  const timestamp = Number.parseInt(parsed.ts, 10);
  if (!Number.isFinite(timestamp)) {
    return { ok: false, status: 400, reason: 'malformed timestamp in Paddle-Signature' };
  }

  const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
  if (ageSeconds > toleranceSeconds) {
    return {
      ok: false,
      status: 408,
      reason: `signature timestamp is ${ageSeconds}s old (tolerance ${toleranceSeconds}s)`,
    };
  }

  const signatureBytes = hexToBytes(parsed.h1);
  if (!signatureBytes) {
    return { ok: false, status: 400, reason: 'signature hash is not valid hex' };
  }

  // `BufferSource` needs a plain ArrayBuffer; copying into a fresh one keeps the
  // type exact across TS/lib versions (a Uint8Array view may over a
  // SharedArrayBuffer, which `crypto.subtle.verify` rejects).
  const signature = new ArrayBuffer(signatureBytes.length);
  new Uint8Array(signature).set(signatureBytes);

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    encoder.encode(`${parsed.ts}:${rawBody}`)
  );

  return valid
    ? { ok: true, status: 200, reason: 'ok' }
    : { ok: false, status: 401, reason: 'signature mismatch' };
}

function resolveStatus(eventType: string, status: string | undefined): string | null {
  if (typeof status === 'string' && status.trim() !== '') return status.trim();
  return STATUS_BY_EVENT_TYPE[eventType] ?? null;
}

interface EventRecord {
  notificationId: string;
  eventType: string;
  occurredAt: string;
  subscriptionId: string | null;
  userId: string | null;
  payload: unknown;
}

/** Persist the notification. Returns `duplicate: true` on a repeated delivery. */
async function recordEvent(
  record: EventRecord
): Promise<{ duplicate: boolean; error: string | null }> {
  const { error } = await supabaseAdmin.from('paddle_events').insert({
    notification_id: record.notificationId,
    event_type: record.eventType,
    occurred_at: record.occurredAt,
    subscription_id: record.subscriptionId,
    user_id: record.userId,
    payload: record.payload,
  });

  if (!error) return { duplicate: false, error: null };
  // Unique violation on the notification_id primary key.
  if (error.code === '23505') return { duplicate: true, error: null };
  return { duplicate: false, error: error.message };
}

/** Best-effort audit outcome; never fails the delivery. */
async function markResult(notificationId: string, result: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from('paddle_events')
    .update({ result })
    .eq('notification_id', notificationId);
  if (error) {
    console.error('[paddle-webhook] could not record event result:', error.message);
  }
}

serve(async (req: Request) => {
  try {
    if (req.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405);
    }

    // Fail closed: without the signing secret every delivery is rejected.
    if (!WEBHOOK_SECRET) {
      console.error(
        '[paddle-webhook] PADDLE_WEBHOOK_SECRET is not configured - refusing all deliveries. ' +
          'Set it with `supabase secrets set PADDLE_WEBHOOK_SECRET=...`.'
      );
      return json({ error: 'Webhook secret is not configured' }, 500);
    }

    // The signature covers the exact bytes Paddle sent, so read the body as text
    // once and verify *before* parsing or re-serialising it.
    const rawBody = await req.text();

    const signature = await verifySignature(
      rawBody,
      req.headers.get('Paddle-Signature'),
      WEBHOOK_SECRET,
      SIGNATURE_TOLERANCE_SECONDS
    );

    if (!signature.ok) {
      console.warn(`[paddle-webhook] rejected delivery: ${signature.reason}`);
      return json({ error: signature.reason }, signature.status);
    }

    let event: PaddleWebhookEvent;
    try {
      event = JSON.parse(rawBody) as PaddleWebhookEvent;
    } catch {
      return json({ error: 'Invalid JSON body' }, 400);
    }

    const eventType = typeof event.event_type === 'string' ? event.event_type : '';
    const data = event.data ?? {};
    const subscriptionId = typeof data.id === 'string' && data.id !== '' ? data.id : null;
    const rawUserId =
      typeof data.custom_data?.user_id === 'string' ? data.custom_data.user_id : null;
    const userId = rawUserId && UUID_PATTERN.test(rawUserId) ? rawUserId : null;
    const occurredAt = toIsoDate(event.occurred_at) ?? new Date().toISOString();

    // Paddle always sends notification_id; fall back to a deterministic id so a
    // missing field cannot silently disable deduplication.
    const notificationId =
      (typeof event.notification_id === 'string' && event.notification_id) ||
      (typeof event.event_id === 'string' && event.event_id) ||
      `${eventType}:${subscriptionId ?? 'unknown'}:${occurredAt}`;

    const recorded = await recordEvent({
      notificationId,
      eventType: eventType || 'unknown',
      occurredAt,
      subscriptionId,
      userId,
      payload: event,
    });

    if (recorded.duplicate) {
      return json(
        { ok: true, handled: false, notification_id: notificationId, result: 'duplicate' },
        200
      );
    }

    if (recorded.error) {
      // Could not persist the notification: let Paddle retry.
      console.error('[paddle-webhook] could not record event:', recorded.error);
      return json({ error: 'Could not record webhook event' }, 500);
    }

    const finish = async (
      result: string,
      body: Record<string, unknown> = {},
      status = 200
    ): Promise<Response> => {
      await markResult(notificationId, result);
      return json({ ok: status < 400, notification_id: notificationId, result, ...body }, status);
    };

    if (!HANDLED_EVENT_TYPES.has(eventType)) {
      // Acknowledge and ignore: e.g. transaction.*, customer.*, address.*
      return finish('ignored:unsupported_event', { event_type: eventType });
    }

    if (!subscriptionId) {
      return finish('ignored:missing_subscription_id', { event_type: eventType });
    }

    if (!userId) {
      // Answer 200, not 400: "missing user id" is a client bug, not a transient
      // failure, so Paddle should not keep retrying the delivery.
      return finish(
        rawUserId ? 'ignored:invalid_user_id' : 'ignored:missing_user_id',
        { event_type: eventType, subscription_id: subscriptionId }
      );
    }

    const status = resolveStatus(eventType, data.status);

    const { data: applied, error: rpcError } = await supabaseAdmin.rpc(
      'apply_paddle_subscription',
      {
        p_user_id: userId,
        p_customer_id: data.customer_id ?? null,
        p_subscription_id: subscriptionId,
        p_status: status,
        p_price_id: data.items?.[0]?.price?.id ?? null,
        p_current_period_end: toIsoDate(
          data.current_period_end ?? data.current_billing_period?.ends_at ?? null
        ),
        p_occurred_at: occurredAt,
      }
    );

    if (rpcError) {
      console.error('[paddle-webhook] apply_paddle_subscription failed:', rpcError.message);
      return json({ error: rpcError.message }, 500);
    }

    // applied | stale | ignored | conflict - `paddle_events.result` records it.
    const result = typeof applied === 'string' && applied !== '' ? applied : 'ignored';

    return finish(result, {
      event_type: eventType,
      subscription_id: subscriptionId,
      status,
    });
  } catch (err) {
    console.error('[paddle-webhook] unhandled error:', err);
    const message = err instanceof Error ? err.message : 'Internal server error';
    return json({ error: message }, 500);
  }
});
