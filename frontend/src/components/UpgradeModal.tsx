import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BadgeCheck,
  Check,
  CircleAlert,
  CreditCard,
  Crown,
  ExternalLink,
  LoaderCircle,
  Sparkles,
  X,
} from 'lucide-react';
import { redeemCode } from '../lib/promo';
import { supabase } from '../lib/supabase';
import { useAuthStore } from '../store/auth-context';
import { useToast } from './toast-context';
import {
  externalPaymentsHidden,
  isElectronApp as isElectron,
  WEB_UPGRADE_URL,
} from '../lib/payments';
import {
  PAYSTACK_MONTHLY_NAIRA,
  createPaystackManageLink,
  fetchOwnSubscription,
  startPaystackCheckout,
} from '../lib/paystack';
import type { OwnSubscription } from '../lib/paystack';

interface UpgradeModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Optional banner text shown above the pricing (e.g. the trial-limit message). */
  message?: string;
}

type BillingCycle = 'monthly' | 'yearly';
type AuthMode = 'login' | 'signup';

/** Minimal structural typing for the Paddle global exposed by the embed script. */
interface PaddleCheckoutOpenOptions {
  items: Array<{ priceId: string; quantity: number }>;
  customer?: { email?: string };
  discountCode?: string;
  settings?: Record<string, unknown>;
  /** Attached to the transaction so the Paddle webhook can map it to a user. */
  customData?: Record<string, unknown>;
  successCallback?: () => void;
  eventCallback?: (event: PaddleEvent) => void;
}

interface PaddleCheckout {
  open: (options: PaddleCheckoutOpenOptions) => void;
}

interface PaddleInstance {
  Checkout: PaddleCheckout;
}

interface PaddleEvent {
  name?: string;
  type?: string;
  data?: unknown;
}

const COMPLETED_EVENT = 'checkout.completed';
const CLOSED_EVENT = 'checkout.closed';
const FAILED_EVENTS = new Set(['checkout.error', 'checkout.failed']);

/** Hosted checkout used by the desktop build lives in `lib/payments`. */

let paddleInitialization: Promise<PaddleInstance | null> | null = null;

function getPriceId(billingCycle: BillingCycle): string {
  const monthly = (import.meta.env.VITE_PADDLE_PRICE_MONTHLY as string | undefined)?.trim();
  const yearly = (import.meta.env.VITE_PADDLE_PRICE_YEARLY as string | undefined)?.trim();
  return billingCycle === 'monthly'
    ? monthly || 'pri_monthly_id_here'
    : yearly || 'pri_yearly_id_here';
}

/**
 * Extracts the full, human-readable message from anything Supabase throws.
 *
 * `catch (err: any)` + `err.message` is not used because explicit `any` is
 * rejected by the project's ESLint config, and a plain `err instanceof Error`
 * check would drop the message from PostgREST errors — those are plain objects
 * carrying `message`/`details`/`hint`/`code`, not Error instances.
 */
function describeError(err: unknown): string {
  if (typeof err === 'string' && err.trim()) return err;
  if (err && typeof err === 'object') {
    const { message } = err as { message?: unknown };
    if (typeof message === 'string' && message.trim()) return message;
  }
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
    return String(err);
  }
  return 'Unable to authenticate.';
}

/**
 * Formats a billing timestamp for the "Pro is Active" screen. Falls back to the
 * raw value so an unexpected format is visible rather than swallowed.
 */
function formatBillingDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

/**
 * One-line summary of the row that keeps this account Pro, e.g.
 * "Billed via Paystack · renews Jan 12, 2026".
 */
function describeSubscription(subscription: OwnSubscription): string {
  const rail = subscription.provider === 'paystack' ? 'Paystack' : 'Paddle';
  const when = subscription.currentPeriodEnd
    ? ` · ${subscription.cancelAtPeriodEnd ? 'ends' : 'renews'} ${formatBillingDate(
        subscription.currentPeriodEnd
      )}`
    : '';
  return `Billed via ${rail}${when}`;
}

export const UpgradeModal: React.FC<UpgradeModalProps> = ({ isOpen, onClose, message }) => {
  const { isProUser, pollProStatus, refreshProStatus, signOut, user } = useAuthStore();
  const toast = useToast();

  const [billingCycle, setBillingCycle] = useState<BillingCycle>('monthly');
  const [isCheckingOut, setIsCheckingOut] = useState(false);
  const [isAwaitingActivation, setIsAwaitingActivation] = useState(false);
  const [isDemoCheckout, setIsDemoCheckout] = useState(false);
  const [promoCode, setPromoCode] = useState('');
  const [promoError, setPromoError] = useState('');
  const [isApplyingPromo, setIsApplyingPromo] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  /** Paystack checkout is a full-page redirect, so this only covers the request. */
  const [isStartingPaystack, setIsStartingPaystack] = useState(false);
  const [isOpeningManage, setIsOpeningManage] = useState(false);
  /** Billing rail / renewal date shown on the "Pro is Active" screen. */
  const [ownSubscription, setOwnSubscription] = useState<OwnSubscription | null>(null);

  const sessionActiveRef = useRef(false);
  const demoTimerRef = useRef<number | null>(null);
  /** Set by the DEV-only fake checkout so it is never mistaken for a real sale. */
  const demoCheckoutRef = useRef(false);

  useEffect(() => {
    if (isOpen) return;
    sessionActiveRef.current = false;
    if (demoTimerRef.current !== null) {
      window.clearTimeout(demoTimerRef.current);
      demoTimerRef.current = null;
    }
  }, [isOpen]);

  useEffect(() => {
    return () => {
      sessionActiveRef.current = false;
      if (demoTimerRef.current !== null) {
        window.clearTimeout(demoTimerRef.current);
        demoTimerRef.current = null;
      }
    };
  }, []);

  // Only needed by the "Pro is Active" screen: which rail billed this account,
  // when it renews, and whether Paystack's manage/cancel page is available.
  // The stale value is never rendered (the Pro branch is what uses it), so it is
  // only ever *set* from the async result rather than cleared in the effect body.
  useEffect(() => {
    if (!isOpen || !isProUser || !user) return;
    let active = true;
    void fetchOwnSubscription(user.id).then((subscription) => {
      if (active) setOwnSubscription(subscription);
    });
    return () => {
      active = false;
    };
  }, [isOpen, isProUser, user]);

  const handleClose = useCallback(() => {
    sessionActiveRef.current = false;
    demoCheckoutRef.current = false;
    setIsCheckingOut(false);
    setIsAwaitingActivation(false);
    setIsDemoCheckout(false);
    if (demoTimerRef.current !== null) {
      window.clearTimeout(demoTimerRef.current);
      demoTimerRef.current = null;
    }
    onClose();
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleClose, isOpen]);

  const handlePurchaseComplete = useCallback(async () => {
    if (!sessionActiveRef.current) return;
    sessionActiveRef.current = false;
    if (demoTimerRef.current !== null) {
      window.clearTimeout(demoTimerRef.current);
      demoTimerRef.current = null;
    }

    // The DEV-only fake checkout never hits Paddle, so there is no webhook that
    // could grant anything server-side. Say so instead of pretending.
    if (demoCheckoutRef.current) {
      demoCheckoutRef.current = false;
      setIsDemoCheckout(false);
      setIsCheckingOut(false);
      toast.error(
        'Demo checkout: no payment was taken, so nothing was activated. Pro is granted by the Paddle webhook only.'
      );
      return;
    }

    if (!user) {
      setIsCheckingOut(false);
      toast.error('Log in so the purchase can be attached to your account.');
      return;
    }

    // Pro is granted by the Paddle webhook, never by this callback. Wait for the
    // server to report the new entitlement; if the webhook is slow we say
    // "still processing" rather than unlocking anything locally.
    setIsCheckingOut(false);
    setIsAwaitingActivation(true);
    const unlocked = await pollProStatus();
    setIsAwaitingActivation(false);

    if (unlocked) {
      toast.success('Welcome to Pro! All Pro features are now unlocked.');
      handleClose();
      return;
    }

    toast.error(
      'Payment received. Activation is still processing — reopen this window in a minute and your Pro access will be there.'
    );
  }, [handleClose, pollProStatus, toast, user]);

  const handleAuthSubmit = useCallback(async () => {
    if (!supabase) {
      setAuthError('Authentication is not configured on this device.');
      return;
    }
    const email = authEmail.trim();
    if (!email || authPassword.length < 6) {
      setAuthError('Enter a valid email and a password with at least 6 characters.');
      return;
    }

    setIsAuthenticating(true);
    setAuthError('');
    try {
      const result =
        authMode === 'login'
          ? await supabase.auth.signInWithPassword({ email, password: authPassword })
          : await supabase.auth.signUp({ email, password: authPassword });
      if (result.error) throw result.error;

      if (!result.data.session || !result.data.user) {
        toast.success('Account created. Check your email to confirm your account, then log in.');
        setAuthMode('login');
        return;
      }

      const userId = result.data.user.id;
      let isPro = false;
      let profileError: string | null = null;
      try {
        const { data, error } = await supabase
          .from('profiles')
          .select('is_pro')
          .eq('id', userId)
          .maybeSingle();
        if (error) throw error;
        isPro = data?.is_pro === true;
      } catch (err) {
        // Never fail quietly: log the exact PostgREST/Supabase error (message
        // first, then the raw object for stack/details) and keep it in a
        // dedicated variable so it is reported as a profile problem rather than
        // being mistaken for an authentication failure.
        const profileMessage = describeError(err);
        console.error('Supabase Profile Error:', profileMessage, err);
        profileError = profileMessage;
      }

      if (isPro) {
        // The database says this account is Pro; mirror that server answer into
        // the store instead of trusting a local flag. `userId` is passed
        // explicitly because the provider's session ref may still be empty.
        const unlocked = await refreshProStatus(userId);
        if (unlocked) {
          toast.success('Pro Activated!');
          handleClose();
        } else {
          setAuthError(
            'Signed in, but your Pro status could not be confirmed. Reload the app to try again.'
          );
        }
      } else if (profileError) {
        setAuthError(
          `Signed in, but your Pro status could not be verified: ${profileError}`
        );
      } else {
        toast.success('Signed in. Your account is not currently Pro.');
      }
    } catch (err) {
      setAuthError(describeError(err));
      console.error('Supabase Auth Error:', describeError(err), err);
    } finally {
      setIsAuthenticating(false);
    }
  }, [authEmail, authMode, authPassword, handleClose, refreshProStatus, toast]);

  const handleCheckoutEvent = useCallback(
    (event: PaddleEvent) => {
      const data = event?.data;
      const nestedType =
        typeof data === 'object' && data !== null
          ? (data as { type?: string }).type
          : undefined;
      const completed =
        event?.type === COMPLETED_EVENT ||
        event?.name === COMPLETED_EVENT ||
        nestedType === COMPLETED_EVENT;
      if (completed) {
        void handlePurchaseComplete();
        return;
      }
      const closed = event?.type === CLOSED_EVENT || event?.name === CLOSED_EVENT;
      const failed = FAILED_EVENTS.has(event?.type ?? '') || FAILED_EVENTS.has(event?.name ?? '');
      if (closed || failed) {
        setIsCheckingOut(false);
      }
    },
    [handlePurchaseComplete]
  );

  const startCheckout = useCallback(async (overridePromo?: string) => {
    if (isCheckingOut || isAwaitingActivation) return;

    // A purchase must belong to an account: the webhook maps the transaction to
    // a user through customData.user_id, so a signed-out checkout would be paid
    // for but never credited.
    if (!user) {
      toast.error('Log in or create an account first — the purchase has to be linked to your account.');
      return;
    }

    const purchaser = user;
    sessionActiveRef.current = true;
    demoCheckoutRef.current = false;
    setIsDemoCheckout(false);
    setIsCheckingOut(true);

    // Desktop (Electron) builds never initialise Paddle locally: send the user
    // to the hosted web checkout in their default browser instead. The web app
    // keeps the existing Paddle SDK flow untouched (see below).
    if (isElectron) {
      window.open(WEB_UPGRADE_URL, '_blank');
      toast.success(
        `Checkout opened in your browser. If it did not appear, visit ${WEB_UPGRADE_URL}.`
      );
      handleClose();
      return;
    }

    const activeDiscount = (overridePromo ?? promoCode).trim() || undefined;

    try {
      const items = [{ priceId: getPriceId(billingCycle), quantity: 1 }];

      const openCheckout = (): PaddleCheckoutOpenOptions => {
        const options: PaddleCheckoutOpenOptions = {
          items,
          discountCode: activeDiscount,
          // Always present: the webhook refuses events it cannot attribute.
          customData: { user_id: purchaser.id },
          successCallback: handlePurchaseComplete,
          eventCallback: handleCheckoutEvent,
        };
        if (purchaser.email) options.customer = { email: purchaser.email };
        return options;
      };

      // 1. Prefer global Paddle instance
      const globalPaddle = (window as unknown as { Paddle?: PaddleInstance }).Paddle;
      if (globalPaddle?.Checkout?.open) {
        if (!sessionActiveRef.current) return;
        globalPaddle.Checkout.open(openCheckout());
        return;
      }

      // 2. Fallback to initialize Paddle SDK
      const token = (
        import.meta.env.VITE_PADDLE_CLIENT_TOKEN ||
        import.meta.env.VITE_PADDLE_SELLER_ID ||
        ''
      ).trim();

      if (token) {
        if (!paddleInitialization) {
          paddleInitialization = import('@paddle/paddle-js')
            .then(({ initializePaddle }) => {
              const environment =
                import.meta.env.VITE_PADDLE_ENV === 'production' ? 'production' : 'sandbox';
              return initializePaddle({
                environment,
                token,
                eventCallback: handleCheckoutEvent,
              }) as unknown as PaddleInstance | null;
            })
            .catch((err) => {
              paddleInitialization = null;
              throw err;
            });
        }
        const instance = await paddleInitialization;
        if (!sessionActiveRef.current || !instance) return;
        instance.Checkout.open(openCheckout());
        return;
      }

      // 3. Development fallback
      if (import.meta.env.DEV) {
        if (!sessionActiveRef.current) return;
        // Marked so the fake completion never claims a real entitlement.
        demoCheckoutRef.current = true;
        setIsDemoCheckout(true);
        demoTimerRef.current = window.setTimeout(() => {
          demoTimerRef.current = null;
          void handlePurchaseComplete();
        }, 700);
        return;
      }

      if (sessionActiveRef.current) {
        toast.error(
          'Paddle is not configured on this device. Please contact support to complete your upgrade.'
        );
      }
    } catch (err) {
      if (sessionActiveRef.current) {
        toast.error(
          err instanceof Error ? err.message : 'Unable to start checkout. Please try again.'
        );
      }
    } finally {
      setIsCheckingOut(false);
    }
  }, [billingCycle, handleCheckoutEvent, handleClose, handlePurchaseComplete, isAwaitingActivation, isCheckingOut, promoCode, toast, user]);

  /**
   * Paystack (NGN) checkout, shown only for the monthly plan.
   *
   * The browser asks the `paystack-init` Edge Function for a hosted checkout URL:
   * the plan, the ₦2,000 amount and the customer email all come from the server,
   * so nothing about the price can be tampered with here. Pro is granted
   * afterwards by the webhook (and confirmed by `paystack-verify` on return).
   */
  const startPaystackCheckoutFlow = useCallback(async () => {
    if (isCheckingOut || isAwaitingActivation || isStartingPaystack) return;

    if (!user) {
      toast.error('Log in or create an account first — the payment has to be linked to your account.');
      return;
    }

    // Desktop shells cannot return from a full-page redirect, so they open the
    // hosted web upgrade page in the browser (same destination as Paddle).
    if (isElectron) {
      window.open(WEB_UPGRADE_URL, '_blank');
      toast.success(
        `Checkout opened in your browser. If it did not appear, visit ${WEB_UPGRADE_URL}.`
      );
      handleClose();
      return;
    }

    setIsStartingPaystack(true);
    const outcome = await startPaystackCheckout();

    if (outcome.status === 'redirect') {
      // Full-page navigation on purpose: Paystack hosts the card form and the
      // server — not this callback — decides whether Pro is granted.
      window.location.assign(outcome.authorizationUrl);
      return;
    }

    setIsStartingPaystack(false);
    toast.error(outcome.message);
  }, [
    handleClose,
    isAwaitingActivation,
    isCheckingOut,
    isStartingPaystack,
    toast,
    user,
  ]);

  const openManageSubscription = useCallback(async () => {
    if (isOpeningManage) return;
    setIsOpeningManage(true);
    const result = await createPaystackManageLink();
    setIsOpeningManage(false);
    if (result.status === 'ok') {
      window.open(result.url, '_blank', 'noopener,noreferrer');
      return;
    }
    toast.error(result.message);
  }, [isOpeningManage, toast]);

  const applyPromoCode = useCallback(async () => {
    const trimmedCode = promoCode.trim();
    if (!trimmedCode || isApplyingPromo) return;

    if (!user) {
      setPromoError('Log in first — a promo code is added to your account.');
      return;
    }

    setIsApplyingPromo(true);
    setPromoError('');

    try {
      // The code is verified and consumed by the `redeem-code` Edge Function.
      // Nothing about the code list lives in this bundle any more.
      const result = await redeemCode(trimmedCode);
      if (result.status === 'accepted') {
        // The grant is already committed in Postgres; re-read it from the server
        // instead of unlocking anything locally.
        const unlocked = await refreshProStatus(user.id);
        if (unlocked) {
          toast.success('Pro Activated!');
          handleClose();
        } else {
          setPromoError(
            'The code was accepted and saved to your account, but your Pro status could not be loaded. Reload the app to see it.'
          );
        }
        return;
      }
      setPromoError(result.message);
    } catch (err) {
      // redeemCode never throws, but an unexpected failure must not be silent.
      console.error('[upgrade] promo redemption failed:', err);
      setPromoError('Could not redeem the code right now. Try again.');
    } finally {
      setIsApplyingPromo(false);
    }
  }, [handleClose, isApplyingPromo, promoCode, refreshProStatus, toast, user]);

  // Any in-flight purchase blocks all the purchase buttons.
  const isCheckoutBusy = isCheckingOut || isAwaitingActivation || isStartingPaystack;

  if (!isOpen) return null;

  if (isProUser) {
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
        onClick={handleClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Pro subscription status"
          className="relative w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 text-center text-slate-100 shadow-2xl"
          onClick={(event) => event.stopPropagation()}
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-3 top-3"
          >
            <button
              type="button"
              aria-label="Close"
              onClick={(event) => {
                event.stopPropagation();
                handleClose();
              }}
              className="pointer-events-auto relative z-50 cursor-pointer rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </span>
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-400">
            <BadgeCheck className="h-8 w-8" />
          </div>
          <h3 className="text-2xl font-bold">Pro is Active</h3>
          <p className="mt-2 text-sm text-slate-400">
            Your Pro features are unlocked on your account. Thank you for supporting the app!
          </p>
          {ownSubscription && (
            <p className="mt-1 text-xs text-slate-500">{describeSubscription(ownSubscription)}</p>
          )}
          <button
            type="button"
            onClick={handleClose}
            className="mt-6 w-full rounded-xl bg-emerald-600 py-3 font-semibold text-white transition hover:bg-emerald-500"
          >
            Continue
          </button>
          {ownSubscription?.provider === 'paystack' && (
            <button
              type="button"
              onClick={() => void openManageSubscription()}
              disabled={isOpeningManage}
              className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl border border-slate-700 py-3 font-semibold text-slate-200 transition hover:border-indigo-400/60 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isOpeningManage ? (
                <LoaderCircle className="h-5 w-5 animate-spin" />
              ) : (
                <ExternalLink className="h-5 w-5" />
              )}
              Manage or cancel subscription
            </button>
          )}
          {user && (
            <button
              type="button"
              onClick={() => {
                void signOut();
                handleClose();
              }}
              className="mt-3 w-full rounded-xl border border-slate-700 py-3 font-semibold text-slate-300 transition hover:border-red-400/60 hover:text-red-300"
            >
              Log Out
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Upgrade to Pro"
        className="relative w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 text-slate-100 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-3 top-3"
        >
          <button
            type="button"
            aria-label="Close"
            onClick={(event) => {
              event.stopPropagation();
              handleClose();
            }}
            className="pointer-events-auto relative z-50 cursor-pointer rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </span>

        <div className="text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-indigo-600/20 text-indigo-400">
            <Crown className="h-6 w-6" />
          </div>
          <h3 className="text-2xl font-bold">Upgrade to Pro</h3>
          <p className="mt-1 text-sm text-slate-400">Unlock unlimited PDF & Document features</p>
        </div>

        {message && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-left text-sm leading-relaxed text-amber-200">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{message}</span>
          </div>
        )}

        {isAwaitingActivation && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-indigo-500/30 bg-indigo-500/10 p-3 text-left text-sm leading-relaxed text-indigo-200">
            <LoaderCircle className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
            <span>
              Confirming your subscription with Paddle… this usually takes a few seconds.
            </span>
          </div>
        )}

        <div className="mt-5 border-t border-slate-800 pt-4">
          <div className="flex rounded-lg border border-slate-700 bg-slate-800 p-1">
            <button
              type="button"
              onClick={() => {
                setAuthMode('login');
                setAuthError('');
              }}
              className={`flex-1 rounded-md px-3 py-2 text-xs font-semibold transition ${
                authMode === 'login' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Log in
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode('signup');
                setAuthError('');
              }}
              className={`flex-1 rounded-md px-3 py-2 text-xs font-semibold transition ${
                authMode === 'signup' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Sign up
            </button>
          </div>
          <div className="mt-3 space-y-2">
            <input
              type="email"
              value={authEmail}
              onChange={(event) => setAuthEmail(event.target.value)}
              placeholder="Email address"
              autoComplete="email"
              className="w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <input
              type="password"
              value={authPassword}
              onChange={(event) => setAuthPassword(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleAuthSubmit();
                }
              }}
              placeholder="Password"
              autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
              className="w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <button
              type="button"
              onClick={() => void handleAuthSubmit()}
              disabled={isAuthenticating}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-indigo-500/50 px-3 py-2 text-sm font-semibold text-indigo-300 transition hover:bg-indigo-500/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isAuthenticating && <LoaderCircle className="h-4 w-4 animate-spin" />}
              {authMode === 'login' ? 'Log in' : 'Create account'}
            </button>
            {authError && <p className="text-xs text-red-300" role="alert">{authError}</p>}
          </div>
        </div>

        {user && (
          <button
            type="button"
            onClick={() => {
              void signOut();
              handleClose();
            }}
            className="mt-4 w-full rounded-lg border border-slate-700 py-2 text-sm font-semibold text-slate-300 transition hover:border-red-400/60 hover:text-red-300"
          >
            Log Out
          </button>
        )}

        {/* Plan Switcher */}
        <div className="mt-6 flex justify-center">
          <div className="flex items-center rounded-lg border border-slate-700 bg-slate-800 p-1">
            <button
              type="button"
              onClick={() => setBillingCycle('monthly')}
              className={`rounded-md px-4 py-1.5 text-xs font-semibold transition ${
                billingCycle === 'monthly'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Monthly ($2/mo)
            </button>
            <button
              type="button"
              onClick={() => setBillingCycle('yearly')}
              className={`rounded-md px-4 py-1.5 text-xs font-semibold transition ${
                billingCycle === 'yearly'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Yearly ($20/yr)
              <span className="ml-1.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-400">
                Save 16%
              </span>
            </button>
          </div>
        </div>

        {/* Features List */}
        <ul className="mt-6 space-y-3 text-sm text-slate-300">
          <li className="flex items-center gap-3">
            <Check className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>Batch PDF Compression & Splitting</span>
          </li>
          <li className="flex items-center gap-3">
            <Check className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>Custom Watermark Engine</span>
          </li>
          <li className="flex items-center gap-3">
            <Check className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>Unlimited Word to PDF Conversions</span>
          </li>
          <li className="flex items-center gap-3">
            <Check className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>Images to PDF & high-fidelity exports</span>
          </li>
        </ul>

        {externalPaymentsHidden ? (
          <p className="mt-6 rounded-lg border border-slate-800 bg-slate-800/50 p-3 text-center text-xs leading-relaxed text-slate-400">
            Subscriptions are not available in this build. Use the web app to subscribe, or
            redeem a promo code below.
          </p>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void startCheckout()}
              disabled={isCheckoutBusy || !user}
              className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 py-3 font-semibold text-white shadow-lg transition hover:bg-indigo-500 active:scale-98 disabled:cursor-not-allowed disabled:opacity-70"
            >
              {isCheckoutBusy ? (
                <LoaderCircle className="h-5 w-5 animate-spin" />
              ) : (
                <Sparkles className="h-5 w-5" />
              )}
              {isAwaitingActivation
                ? 'Confirming with Paddle…'
                : isCheckingOut
                  ? 'Opening checkout…'
                  : !user
                    ? 'Log in to subscribe'
                    : isElectron
                      ? 'Subscribe in browser'
                      : `Subscribe for ${billingCycle === 'monthly' ? '$2.00 / month' : '$20.00 / year'}`}
            </button>

            {/* Paystack is NGN-card only and monthly only; the amount and plan are
                fixed server-side by the `paystack-init` Edge Function. */}
            {billingCycle === 'monthly' && (
              <div className="mt-3">
                <div className="mb-3 flex items-center gap-3">
                  <span aria-hidden="true" className="h-px flex-1 bg-slate-800" />
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    or pay in Naira
                  </span>
                  <span aria-hidden="true" className="h-px flex-1 bg-slate-800" />
                </div>
                <button
                  type="button"
                  onClick={() => void startPaystackCheckoutFlow()}
                  disabled={isCheckoutBusy || !user}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/50 bg-emerald-500/10 py-3 font-semibold text-emerald-200 transition hover:bg-emerald-500/20 active:scale-98 disabled:cursor-not-allowed disabled:opacity-70"
                >
                  {isStartingPaystack ? (
                    <LoaderCircle className="h-5 w-5 animate-spin" />
                  ) : (
                    <CreditCard className="h-5 w-5" />
                  )}
                  {isStartingPaystack
                    ? 'Opening Paystack…'
                    : `Pay with Paystack (NGN ${PAYSTACK_MONTHLY_NAIRA.toLocaleString()}/month)`}
                </button>
                <p className="mt-2 text-center text-xs text-slate-400">
                  Naira cards · renews monthly · cancel any time from the manage link
                </p>
              </div>
            )}
          </>
        )}
        {!user && !externalPaymentsHidden && (
          <p className="mt-2 text-center text-xs text-slate-400">
            Subscriptions are tied to your account — log in or sign up above to continue.
          </p>
        )}

        <div className="mt-4 border-t border-slate-800 pt-4">
          <label htmlFor="promo-code" className="block text-xs font-semibold text-slate-400">
            Have a promo code?
          </label>
          <div className="mt-2 flex gap-2">
            <input
              id="promo-code"
              value={promoCode}
              onChange={(event) => {
                setPromoCode(event.target.value);
                setPromoError('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void applyPromoCode();
                }
              }}
              placeholder="Enter code"
              autoComplete="off"
              disabled={isApplyingPromo || !user}
              aria-invalid={Boolean(promoError)}
              className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <button
              type="button"
              onClick={() => void applyPromoCode()}
              disabled={!promoCode.trim() || isCheckingOut || isApplyingPromo || !user}
              className="flex items-center gap-1.5 rounded-lg border border-indigo-500/50 px-3 py-2 text-xs font-semibold text-indigo-300 transition hover:bg-indigo-500/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isApplyingPromo && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
              Apply
            </button>
          </div>
          {promoError && (
            <p role="alert" className="mt-2 text-xs text-red-300">
              {promoError}
            </p>
          )}
          {!user && !promoError && (
            <p className="mt-2 text-xs text-slate-400">Log in to redeem a promo code.</p>
          )}
        </div>

        {isDemoCheckout && (
          <p className="mt-3 text-center text-xs text-amber-400">
            Demo checkout enabled — no payment is collected in development.
          </p>
        )}
      </div>
    </div>
  );
};