// frontend/src/lib/paystack.ts
// Paystack (NGN) checkout client.
//
// The browser never sees PAYSTACK_SECRET_KEY and never decides the price: it asks
// `paystack-init` for a hosted checkout URL (the server picks the plan, the amount
// and the email from the verified JWT), redirects, and afterwards asks
// `paystack-verify` to confirm the reference. Pro itself is only ever granted in
// Postgres from a verified provider event.

import { paystackCallbackUrl } from './payments';
import { readFunctionError, supabase } from './supabase';

/** Displayed price only; the charged amount comes from the Edge Function. */
export const PAYSTACK_MONTHLY_NAIRA = 2000;

const GENERIC_ERROR = 'Could not start Paystack checkout. Try again.';

export type PaystackInitOutcome =
  /** Send the browser to `authorizationUrl` to pay. */
  | { status: 'redirect'; authorizationUrl: string; reference: string }
  /** A live subscription already exists on this account. */
  | { status: 'blocked'; message: string }
  | { status: 'error'; message: string };

export type PaystackReturnOutcome =
  /** No `?reference=` in the URL: nothing to do. */
  | { status: 'none' }
  /** Payment verified and Pro is live on the server. */
  | { status: 'verified'; reference: string }
  /** Payment verified but the entitlement has not landed yet (webhook pending). */
  | { status: 'pending'; reference: string; message: string }
  | { status: 'failed'; message: string };

export interface OwnSubscription {
  provider: string;
  status: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  providerSubscriptionId: string | null;
}

interface PaystackInitResponse {
  authorization_url?: string;
  access_code?: string | null;
  reference?: string;
}

interface PaystackVerifyResponse {
  ok?: boolean;
  verified?: boolean;
  pro?: boolean;
  reference?: string;
  error?: string;
}

/** Starts a checkout; the caller performs the redirect on `status: 'redirect'`. */
export async function startPaystackCheckout(): Promise<PaystackInitOutcome> {
  if (!supabase) {
    return {
      status: 'error',
      message: 'Payments are unavailable because Supabase is not configured on this device.',
    };
  }

  try {
    const { data, error } = await supabase.functions.invoke('paystack-init', {
      body: { callbackUrl: paystackCallbackUrl() },
    });

    if (error) {
      const details = await readFunctionError(error);
      if (details.status === 409) {
        return {
          status: 'blocked',
          message: details.message ?? 'You already have an active subscription.',
        };
      }
      return { status: 'error', message: details.message ?? GENERIC_ERROR };
    }

    const payload = (data ?? {}) as PaystackInitResponse;
    if (typeof payload.authorization_url === 'string' && payload.authorization_url !== '') {
      return {
        status: 'redirect',
        authorizationUrl: payload.authorization_url,
        reference: typeof payload.reference === 'string' ? payload.reference : '',
      };
    }

    return { status: 'error', message: GENERIC_ERROR };
  } catch (err) {
    console.error('[paystack] paystack-init request failed:', err);
    return { status: 'error', message: GENERIC_ERROR };
  }
}

/**
 * Reads `?reference=` / `?trxref=` from the Paystack redirect and removes it from
 * the address bar so a reload cannot replay the verification.
 */
function readCallbackReference(): string | null {
  try {
    const url = new URL(window.location.href);
    const reference = url.searchParams.get('reference') ?? url.searchParams.get('trxref');
    if (!reference) return null;
    url.searchParams.delete('reference');
    url.searchParams.delete('trxref');
    const cleaned = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, document.title, cleaned);
    return reference.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Confirms a Paystack redirect with the server. Never throws.
 *
 * `verified` means Paystack says the payment is a fully paid NGN charge for the
 * Pro plan belonging to this account; it does not by itself mean Pro is unlocked -
 * check `status === 'verified'`, which requires the server to report entitlement.
 */
export async function consumePaystackCallback(): Promise<PaystackReturnOutcome> {
  const reference = readCallbackReference();
  if (!reference) return { status: 'none' };

  if (!supabase) {
    return { status: 'failed', message: 'Payments are not configured on this device.' };
  }

  try {
    // This runs on the first render after a full page load (the Paystack
    // redirect), where the persisted session may still be loading and
    // `functions.invoke` can only attach a JWT that already exists.
    await supabase.auth.getSession().catch(() => null);

    const { data, error } = await supabase.functions.invoke('paystack-verify', {
      body: { reference },
    });

    if (error) {
      const details = await readFunctionError(error);
      return {
        status: 'failed',
        message: details.message ?? 'We could not confirm that payment.',
      };
    }

    const payload = (data ?? {}) as PaystackVerifyResponse;
    if (payload.verified !== true) {
      return {
        status: 'failed',
        message: payload.error ?? 'We could not confirm that payment.',
      };
    }

    if (payload.pro === true) {
      return { status: 'verified', reference };
    }

    return {
      status: 'pending',
      reference,
      message: 'Payment confirmed. Activating your Pro access — this can take a minute.',
    };
  } catch (err) {
    console.error('[paystack] paystack-verify request failed:', err);
    return { status: 'failed', message: 'We could not confirm that payment. Try again.' };
  }
}

export type ManageLinkOutcome =
  | { status: 'ok'; url: string }
  | { status: 'error'; message: string };

/**
 * Asks the server for Paystack's hosted manage page (update card / cancel). The
 * link contains a signed token, so it is generated with the secret key server-side.
 */
export async function createPaystackManageLink(): Promise<ManageLinkOutcome> {
  if (!supabase) {
    return { status: 'error', message: 'Subscriptions are not configured on this device.' };
  }

  try {
    const { data, error } = await supabase.functions.invoke('paystack-manage', { body: {} });
    if (error) {
      const details = await readFunctionError(error);
      return {
        status: 'error',
        message: details.message ?? 'Could not open the subscription manager.',
      };
    }
    const payload = (data ?? {}) as { url?: string; error?: string };
    if (typeof payload.url === 'string' && payload.url !== '') {
      return { status: 'ok', url: payload.url };
    }
    return {
      status: 'error',
      message: payload.error ?? 'Could not open the subscription manager.',
    };
  } catch (err) {
    console.error('[paystack] paystack-manage request failed:', err);
    return { status: 'error', message: 'Could not open the subscription manager.' };
  }
}

/**
 * The signed-in user's most recently updated subscription row (either rail).
 * Used to show "Active via Paystack, renews on …" and the manage button.
 */
export async function fetchOwnSubscription(userId: string): Promise<OwnSubscription | null> {
  if (!supabase) return null;

  const { data, error } = await supabase
    .from('subscriptions')
    .select('provider, status, current_period_end, cancel_at_period_end, provider_subscription_id')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.warn('[paystack] could not read own subscription:', error.message);
    return null;
  }
  if (!data) return null;

  const row = data as {
    provider?: string | null;
    status?: string | null;
    current_period_end?: string | null;
    cancel_at_period_end?: boolean | null;
    provider_subscription_id?: string | null;
  };

  return {
    provider: row.provider ?? 'paddle',
    status: row.status ?? null,
    currentPeriodEnd: row.current_period_end ?? null,
    cancelAtPeriodEnd: row.cancel_at_period_end === true,
    providerSubscriptionId: row.provider_subscription_id ?? null,
  };
}
