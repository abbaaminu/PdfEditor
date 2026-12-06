// frontend/src/lib/promo.ts
// Promo-code / license-key redemption for the upgrade modal.
//
// Codes are NOT shipped in the bundle and the browser cannot read them any more.
// The old implementation compared the entered code against VITE_PRO_PROMO_CODES
// and wrote `has_pro_access` to localStorage, so anyone could read the codes out
// of the JS bundle (or just set the localStorage flag) and unlock Pro for free.
//
// Redemption now happens in the `redeem-code` Edge Function: it requires a
// signed-in user, hashes the normalised code, locks the license row, enforces the
// redemption budget and writes a server-side grant. The client only learns the
// outcome and then re-reads `profiles.is_pro` from the server.

import { readFunctionError, supabase } from './supabase';

export type RedemptionResult =
  /** The server granted (or already had granted) Pro for this code. */
  | { status: 'accepted'; message: string }
  /** The code is unknown, revoked, expired, exhausted or malformed. */
  | { status: 'rejected'; message: string }
  /** Network/config failure — the code may still be fine. */
  | { status: 'error'; message: string };

const GENERIC_ERROR = 'Could not redeem the code right now. Try again.';
const INVALID_MESSAGE = 'That code is not valid.';

/**
 * Must match `normalizeCode()` in supabase/functions/redeem-code/index.ts, which
 * in turn must match how `license_keys.code_hash` is seeded.
 */
function normalizeCode(code: string): string {
  return code.trim().toUpperCase().replace(/\s+/g, '');
}

/**
 * Cheap client-side sanity check, mirroring the bounds enforced by the
 * `redeem-code` Edge Function; the server remains the only authority.
 */
function isValidCodeFormat(code: string): boolean {
  const normalized = normalizeCode(code);
  return normalized.length >= 4 && normalized.length <= 128;
}

/**
 * Redeems a promo / license code on the server. Never throws.
 *
 * The caller must re-read the server entitlement afterwards: a redirect-loop
 * style "accepted" answer is not proof of Pro, only `profiles.is_pro` is.
 */
export async function redeemCode(code: string): Promise<RedemptionResult> {
  const normalized = normalizeCode(code);

  if (!normalized) {
    return { status: 'rejected', message: 'Enter a promo code.' };
  }
  if (!isValidCodeFormat(normalized)) {
    return { status: 'rejected', message: INVALID_MESSAGE };
  }
  if (!supabase) {
    return {
      status: 'error',
      message: 'Promo codes are unavailable because Supabase is not configured on this device.',
    };
  }

  try {
    const { data, error } = await supabase.functions.invoke('redeem-code', {
      body: { code: normalized },
    });

    if (error) {
      const details = await readFunctionError(error);
      if (details.status === 401) {
        return { status: 'error', message: details.message ?? 'Log in to redeem a code.' };
      }
      if (details.status && details.status >= 400 && details.status < 500) {
        return { status: 'rejected', message: details.message ?? INVALID_MESSAGE };
      }
      return { status: 'error', message: details.message ?? GENERIC_ERROR };
    }

    const payload = (data ?? {}) as { ok?: boolean; message?: string; error?: string };
    if (payload.ok === true) {
      return { status: 'accepted', message: payload.message ?? 'Pro unlocked.' };
    }
    return {
      status: 'rejected',
      message: payload.error ?? payload.message ?? INVALID_MESSAGE,
    };
  } catch (err) {
    console.error('[promo] redeem-code request failed:', err);
    return { status: 'error', message: GENERIC_ERROR };
  }
}
