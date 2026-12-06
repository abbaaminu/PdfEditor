// frontend/src/lib/payments.ts
// Payment-platform detection and build flags shared by the upgrade UI.
//
// Nothing here decides entitlement: the server does. These helpers only choose
// which checkout buttons are offered, and where they send the user.

/**
 * Hosted web checkout, used by the desktop build (Paddle's JS checkout is
 * web-only and Paystack needs a full-page redirect).
 */
export const WEB_UPGRADE_URL =
  (import.meta.env.VITE_WEB_UPGRADE_URL as string | undefined)?.trim() ||
  'https://pdf.stackbuildco.com/upgrade';

/**
 * True inside the Electron desktop shell. The preload bridge always exposes
 * `window.electron`, so the UA check is only a fallback for edge cases.
 */
export const isElectronApp =
  /electron/i.test(navigator.userAgent) ||
  Boolean((window as unknown as { electron?: unknown }).electron);

function isEnabledFlag(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * Google Play policy forbids linking to an external payment page, so Play Store
 * builds ship with `VITE_HIDE_EXTERNAL_PAYMENTS=1`. That hides the Paddle and
 * Paystack buttons (promo-code redemption and existing subscriptions keep
 * working, since neither is a purchase funnel).
 */
export const externalPaymentsHidden = isEnabledFlag(
  import.meta.env.VITE_HIDE_EXTERNAL_PAYMENTS
);

/**
 * Where Paystack should send the customer after paying. A dedicated env var wins
 * because the Capacitor/Electron origins are not reachable by Paystack; on the web
 * the current page is the right return target.
 */
export function paystackCallbackUrl(): string {
  const configured = (import.meta.env.VITE_PAYSTACK_CALLBACK_URL as string | undefined)?.trim();
  if (configured) return configured;
  return `${window.location.origin}${window.location.pathname}`;
}
