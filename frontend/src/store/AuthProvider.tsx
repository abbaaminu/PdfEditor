import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FC, ReactNode } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { fetchProfileProStatus, isSupabaseConfigured, signOutUser, supabase } from '../lib/supabase';
import {
  AuthContext,
  MAX_FREE_USES,
  persistUsageCount,
  readStoredUsageCount,
  TRIAL_USAGE_STORAGE_KEY,
} from './auth-context';
import type { AuthStoreValue } from './auth-context';

export const AuthProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  // Pro state is never restored from the device: it starts locked and only the
  // server (`profiles.is_pro`) can unlock it.
  const [isProUser, setIsProUser] = useState<boolean>(false);
  const [isProLoading, setIsProLoading] = useState(false);
  const [usageCount, setUsageCount] = useState<number>(() => readStoredUsageCount());

  // Latest user id readable from callbacks that must not capture stale state.
  const userIdRef = useRef<string | null>(null);
  // Live mirror so async trial bookkeeping never reads a stale Pro snapshot.
  const isProUserRef = useRef(isProUser);
  useEffect(() => {
    isProUserRef.current = isProUser;
  }, [isProUser]);

  useEffect(() => {
    const client = supabase;
    if (!client) return;

    let disposed = false;
    const resetAuthState = async (reason: string) => {
      console.error(`[auth] resetting invalid session: ${reason}`);
      try {
        await signOutUser();
      } catch (error) {
        console.error('[auth] failed to clear invalid session:', error);
      } finally {
        if (!disposed) {
          setSession(null);
          setUser(null);
          userIdRef.current = null;
          setIsProUser(false);
          setIsProLoading(false);
        }
      }
    };

    const isJwtFailure = (error: unknown): boolean => {
      if (!error || typeof error !== 'object') return false;
      const value = error as { status?: number; code?: string; message?: string };
      return (
        value.status === 401 ||
        value.code === 'PGRST301' ||
        /jwt|token|refresh token|unauthorized|not authenticated/i.test(value.message ?? '')
      );
    };

    /** Query the DB for the user's profile to decide Pro status. */
    const fetchProStatus = async (userId: string) => {
      setIsProLoading(true);
      try {
        const isPro = await fetchProfileProStatus(userId);
        if (disposed) return;
        setIsProUser(isPro === true);
      } catch (error) {
        if (disposed) return;
        console.error('[auth] failed to load profile status:', error);
        // A failed *read* must never revoke an entitlement. Pro lives in
        // Postgres — derived from paid periods and live `pro_grants` rows (promo
        // / licence codes) — so a dropped request, an offline moment or a
        // transient 5xx would otherwise silently downgrade a user whose grant
        // is perfectly valid until the next focus/refresh. Only an explicit
        // `false` answer from the server (the try branch above) downgrades.
        setIsProLoading(false);
        if (isJwtFailure(error)) void resetAuthState('profile request returned an expired or invalid JWT');
        return;
      }
      setIsProLoading(false);
    };

    /** Apply a session change and verify the profile entitlement. */
    const applySession = async (nextSession: Session | null) => {
      if (disposed) return;
      setSession(nextSession);
      setUser(nextSession?.user ?? null);
      userIdRef.current = nextSession?.user?.id ?? null;
      if (nextSession?.user) {
        await fetchProStatus(nextSession.user.id);
      } else {
        // Signed out: no entitlement at all. Pro cannot be stored on the device.
        setIsProLoading(false);
        setIsProUser(false);
      }
    };

    // Initial session.
    client.auth
      .getSession()
      .then(({ data, error }) => {
        if (error) {
          void resetAuthState(error.message);
          return;
        }
        if (!disposed) void applySession(data.session);
      })
      .catch((err) => {
        console.error('[auth] failed to read session:', err);
        void resetAuthState(err instanceof Error ? err.message : 'session restore failed');
      });

    // Listen for sign in / out / token refresh.
    const { data: authListener } = client.auth.onAuthStateChange(
      (_event, nextSession) => {
        // Defer so supabase-js never deadlocks when we call auth APIs.
        window.setTimeout(() => {
          if (!disposed) void applySession(nextSession);
        }, 0);
      }
    );

    // Keep the in-memory trial counter in sync across tabs. Pro state is not
    // mirrored from storage: it is only ever read from the server.
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === TRIAL_USAGE_STORAGE_KEY) {
        setUsageCount(readStoredUsageCount());
      }
    };
    window.addEventListener('storage', handleStorage);
    const handleFocus = () => {
      if (userIdRef.current) void fetchProStatus(userIdRef.current);
    };
    const handlePageShow = () => {
      if (userIdRef.current) void fetchProStatus(userIdRef.current);
    };
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      disposed = true;
      authListener.subscription.unsubscribe();
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, []);

  const signOut = useCallback(async () => {
    try {
      await signOutUser();
    } catch (error) {
      console.error('[auth] sign-out request failed:', error);
    } finally {
      setSession(null);
      setUser(null);
      userIdRef.current = null;
      setIsProUser(false);
      setIsProLoading(false);
    }
  }, []);

  const refreshProStatus = useCallback(async (explicitUserId?: string) => {
    const currentUserId = explicitUserId ?? userIdRef.current;
    if (!currentUserId) return false;
    try {
      const isPro = (await fetchProfileProStatus(currentUserId)) === true;
      setIsProUser(isPro);
      return isPro;
    } catch (error) {
      console.error('[auth] failed to refresh profile status:', error);
      // Same rule as fetchProStatus: an unreachable server keeps the last known
      // answer instead of wiping access (e.g. a promo grant) over a bad request.
      return isProUserRef.current;
    }
  }, []);

  /**
   * Polls the server after a checkout completes: the provider webhook (Paddle or
   * Paystack) usually lands within a second or two, but never before the browser
   * callback. This is the only way the UI can observe an unlock, so a slow webhook
   * simply means "still pending" instead of a bogus local entitlement.
   */
  const pollProStatus = useCallback(
    async ({ attempts = 6, delayMs = 2000 }: { attempts?: number; delayMs?: number } = {}) => {
      const total = Math.max(1, attempts);
      for (let attempt = 1; attempt <= total; attempt += 1) {
        const isPro = await refreshProStatus();
        if (isPro) return true;
        if (attempt < total) {
          await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        }
      }
      return false;
    },
    [refreshProStatus]
  );

  /**
   * Records one successful free action. Pro subscribers bypass the trial, so
   * their actions never consume (or overflow) the per-device budget. The count
   * is capped at MAX_FREE_USES and only ever grows — no auto-resets/expiries.
   */
  const incrementUsage = useCallback(() => {
    if (isProUserRef.current) return;
    setUsageCount((current) => {
      const next = Math.min(current + 1, MAX_FREE_USES);
      persistUsageCount(next);
      return next;
    });
  }, []);

  /** Clears the per-device trial counter (dev/test utility, not user-facing). */
  const resetUsage = useCallback(() => {
    if (!import.meta.env.DEV) return;
    setUsageCount(0);
    persistUsageCount(0);
  }, []);

  // Dev-mode helper: expose window.resetTrialUsage so the counter can be
  // cleared from the console during rapid testing.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const devWindow = window as unknown as { resetTrialUsage?: () => void };
    devWindow.resetTrialUsage = resetUsage;
    return () => {
      devWindow.resetTrialUsage = undefined;
    };
  }, [resetUsage]);

  const value = useMemo<AuthStoreValue>(
    () => ({
      user,
      session,
      isProUser,
      isProLoading,
      isSupabaseReady: isSupabaseConfigured,
      signOut,
      refreshProStatus,
      pollProStatus,
      usageCount,
      remainingUses: Math.max(0, MAX_FREE_USES - usageCount),
      incrementUsage,
      resetUsage,
    }),
    [
      user,
      session,
      isProUser,
      isProLoading,
      usageCount,
      signOut,
      refreshProStatus,
      pollProStatus,
      incrementUsage,
      resetUsage,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

