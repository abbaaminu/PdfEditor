// frontend/src/lib/supabase.ts
import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';

const DEFAULT_SUPABASE_URL = 'https://nabxjubdxxqewrqocsbz.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5hYnhqdWJkeHhxZXdycW9jc2J6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg3NjAzMzYsImV4cCI6MjEwNDMzNjMzNn0.6s8Iw85vO8pn0Y-KPjpUb8b0OoVO2cYzNXjMxJYLcAQ';

const SUPABASE_URL =
  (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() || DEFAULT_SUPABASE_URL;
const SUPABASE_ANON_KEY =
  (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() ||
  DEFAULT_SUPABASE_ANON_KEY;
const SUPABASE_AUTH_STORAGE_KEY = `sb-${new URL(SUPABASE_URL).hostname.split('.')[0]}-auth-token`;

export const isSupabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

/**
 * Clears the local session and any *legacy* Pro keys older builds may have left
 * behind. `has_pro_access` / `pro_unlocked` / `pdfeditor.pro` are read by nothing
 * any more — Pro lives in `profiles.is_pro` — but they are still removed so an
 * upgrading device cannot keep a stale local flag around.
 */
async function clearLocalAuthState(): Promise<void> {
  for (const key of ['pdfeditor.pro', 'pro_unlocked', 'has_pro_access', SUPABASE_AUTH_STORAGE_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Storage can be unavailable in restricted browser contexts.
    }
  }
}

/** Sign out the current user and clear local session state. */
export async function signOutUser(): Promise<void> {
  try {
    if (supabase) {
      await supabase.auth.signOut({ scope: 'local' });
    }
  } finally {
    await clearLocalAuthState();
  }
}

/**
 * Reads the signed-in user's Pro entitlement.
 *
 * `profiles.is_pro` is derived in Postgres from *all* billing rows (Paddle and
 * Paystack subscriptions, plus promo/licence grants) and clients have no write
 * access to it. The value is read through the `current_pro_status()` RPC rather
 * than a plain `select` because that RPC recomputes with `now()`: a cancelled or
 * expired plan stops granting access on time even if its provider's "period
 * ended" webhook is late or never arrives.
 *
 * The `select` fallback only exists for a project where the Paystack migration has
 * not been applied yet (the RPC would not exist), so a partially deployed backend
 * still shows *some* status instead of breaking the UI.
 */
export async function fetchProfileProStatus(userId: string): Promise<boolean | null> {
  if (!supabase) return null;

  const { data, error } = await supabase.rpc('current_pro_status');
  if (!error && typeof data === 'boolean') return data;

  if (error && error.code !== 'PGRST202' && error.code !== '42883') {
    // A real failure (network, RLS) is still handled by the fallback below, but
    // it is logged so it is not silent.
    console.warn('[supabase] current_pro_status failed:', error.message);
  }

  const { data: row, error: rowError } = await supabase
    .from('profiles')
    .select('is_pro')
    .eq('id', userId)
    .maybeSingle();
  if (rowError) throw rowError;
  return row?.is_pro === true;
}

/**
 * Reads the JSON body of a failed `functions.invoke` (FunctionsHttpError).
 * Shared by the promo and Paystack clients so error copy stays consistent.
 */
export async function readFunctionError(
  error: unknown
): Promise<{ status?: number; message?: string }> {
  const context = (error as { context?: Response }).context;
  if (!context || typeof context.json !== 'function') return {};
  try {
    const body = (await context.json()) as { error?: string; message?: string };
    return { status: context.status, message: body?.error ?? body?.message };
  } catch {
    return { status: context.status };
  }
}
