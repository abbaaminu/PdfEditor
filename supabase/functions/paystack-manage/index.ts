// supabase/functions/paystack-manage/index.ts
// Returns Paystack's hosted "manage subscription" link for the signed-in user.
//
// The link is generated with the secret key (GET /subscription/:code/manage/link)
// and opens Paystack's page where the customer can update their card or cancel.
// We never build that URL ourselves and never expose the secret or the email
// token to the browser.
//
// Deploy: supabase functions deploy paystack-manage   # verify_jwt = true

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const PAYSTACK_SECRET_KEY = Deno.env.get('PAYSTACK_SECRET_KEY') ?? '';
const PAYSTACK_API = 'https://api.paystack.co';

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

interface PaystackLinkResponse {
  status?: boolean;
  message?: string;
  data?: { link?: string };
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  if (!PAYSTACK_SECRET_KEY) {
    console.error('[paystack-manage] PAYSTACK_SECRET_KEY is not configured.');
    return json({ error: 'Paystack is not configured.' }, 500);
  }

  try {
    const authorization = req.headers.get('Authorization') ?? '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';
    if (!token) {
      return json({ error: 'Log in to manage your subscription.' }, 401);
    }

    const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) {
      return json({ error: 'Your session has expired. Log in again.' }, 401);
    }

    const { data: subscription, error: subscriptionError } = await supabaseAdmin
      .from('subscriptions')
      .select('provider_subscription_id, status')
      .eq('user_id', user.id)
      .eq('provider', 'paystack')
      .maybeSingle();

    if (subscriptionError) {
      console.error('[paystack-manage] could not read subscription:', subscriptionError.message);
      return json({ error: 'Could not load your subscription right now.' }, 500);
    }

    const subscriptionCode = subscription?.provider_subscription_id as string | undefined;
    if (!subscriptionCode || subscriptionCode.startsWith('ref-')) {
      // A `ref-…` id means we only ever saw the first charge, not the Paystack
      // subscription itself, so there is nothing to manage yet.
      return json({ error: 'No Paystack subscription found on this account.' }, 404);
    }

    const response = await fetch(
      `${PAYSTACK_API}/subscription/${encodeURIComponent(subscriptionCode)}/manage/link`,
      {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const result = (await response.json().catch(() => ({}))) as PaystackLinkResponse;
    const link = result?.data?.link;

    if (!response.ok || result?.status !== true || typeof link !== 'string') {
      console.error(
        `[paystack-manage] manage link failed (HTTP ${response.status}):`,
        result?.message ?? 'unknown error'
      );
      return json({ error: result?.message ?? 'Could not create the manage link.' }, 502);
    }

    // Cache the link on the row so support can find it, but the live one is
    // always freshly generated above.
    await supabaseAdmin
      .from('subscriptions')
      .update({ manage_link: link })
      .eq('user_id', user.id)
      .eq('provider', 'paystack');

    return json({ url: link, status: subscription?.status ?? null });
  } catch (err) {
    console.error('[paystack-manage] unhandled error:', err);
    return json({ error: 'Could not create the manage link. Try again.' }, 500);
  }
});
