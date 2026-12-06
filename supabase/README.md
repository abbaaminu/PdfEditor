# Server-side billing (Paddle + Paystack + Supabase)

Pro entitlement is decided entirely by the server. The browser can only *read*
it (through the `current_pro_status()` RPC, which recomputes `profiles.is_pro`
with `now()`); it has no write path to `profiles`, `subscriptions`, `pro_grants`,
`license_keys`, `paddle_events`, `paystack_events` or `paystack_checkouts`.

```
Paddle   ──signed webhook──▶ paddle-webhook   ─┐
Paystack ──signed webhook──▶ paystack-webhook ─┴▶ apply_provider_subscription()
                                                  │        (one row per provider)
promo code ──▶ redeem-code ──▶ redeem_license_key() ──▶ pro_grants
                                                  │
                                    trigger ──▶ profiles.is_pro ──▶ UI
```

`profiles.is_pro` is true when **any** provider row is paid-through (or a live
grant exists), so cancelling on one rail cannot remove access bought on the other.
A cancelled plan keeps access until `current_period_end`.

## 1. Apply the migrations

```bash
supabase link --project-ref <project-ref>
supabase db push          # applies supabase/migrations/*.sql
```

Order matters and is already encoded in the file names:

| Migration | Purpose |
| --- | --- |
| `20261206090000_create_license_keys.sql` | hashed promo/license codes, no client grants |
| `20261206090100_create_pro_grants.sql` | server-granted Pro + `redeem_license_key()` |
| `20261206090200_create_paddle_events.sql` | webhook audit + `notification_id` dedupe |
| `20261206090300_apply_paddle_subscription.sql` | ordered, idempotent subscription upsert |
| `20261206090400_sync_profiles_is_pro.sql` | derives `profiles.is_pro` from subscriptions/grants |
| `20261206090500_lock_profiles_entitlement.sql` | removes every client write policy on `profiles` |
| `20261206090600_grant_subscriptions_select.sql` | lets a user read their own subscription row |
| `20261207090000_subscriptions_per_provider.sql` | one row per `(user_id, provider)`, provider-neutral ids, paid-through expiry rules, `current_pro_status()` |
| `20261207090100_apply_provider_subscription.sql` | shared ordered/idempotent apply, Paddle + Paystack wrappers |
| `20261207090200_create_paystack_tables.sql` | `paystack_events` (webhook dedupe) + `paystack_checkouts` (reference → user) |

`20261207090000_…` is **destructive by design**: it drops the old
`unique(user_id)` / `unique(paddle_subscription_id)` constraints and rewrites
`public.subscriptions`. Run it during a quiet window, and keep a database backup.

## 2. Configure secrets

```bash
# --- Paddle -----------------------------------------------------------------
# Paddle Billing notification destination secret (pdl_ntfset_...).
# Signature scheme: Paddle-Signature: ts=<unix>;h1=<hex>
#                   h1 = HMAC_SHA256(secret, "<ts>:<raw body>")
supabase secrets set PADDLE_WEBHOOK_SECRET=...

# Optional: signature clock tolerance in seconds (default 5).
supabase secrets set PADDLE_SIGNATURE_TOLERANCE_SECONDS=5

# --- Paystack ---------------------------------------------------------------
# Secret key (sk_test_... / sk_live_...). NEVER put this in the frontend bundle
# or in a VITE_* variable.
supabase secrets set PAYSTACK_SECRET_KEY=sk_live_...

# Plan code for the monthly plan (PLN_...), created in the Paystack dashboard
# with interval = monthly and amount = 200000 kobo (NGN 2,000).
supabase secrets set PAYSTACK_PLAN_CODE=PLN_...

# Optional (defaults shown). Keep the amount equal to the plan amount.
supabase secrets set PAYSTACK_MONTHLY_AMOUNT_KOBO=200000
supabase secrets set PAYSTACK_CURRENCY=NGN
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected by the Edge runtime;
never put the service-role key in the frontend bundle.

Frontend build variables (Vite, **not** secrets):

| Variable | Purpose |
| --- | --- |
| `VITE_HIDE_EXTERNAL_PAYMENTS=1` | Play Store builds: hides the Paddle **and** Paystack purchase buttons (store policy). Promo redemption and existing subscriptions keep working. |
| `VITE_PAYSTACK_CALLBACK_URL` | Optional. Where Paystack returns the customer; defaults to the current page. |
| `VITE_WEB_UPGRADE_URL` | Hosted checkout opened in a browser by the Electron build. |

Play Store builds must ship without the external purchase buttons:

```bash
cd frontend
VITE_HIDE_EXTERNAL_PAYMENTS=1 npm run build && npx cap sync android
```

## 3. Deploy the functions

```bash
supabase functions deploy paddle-webhook     # verify_jwt = false (signature is the credential)
supabase functions deploy paystack-webhook   # verify_jwt = false (x-paystack-signature)
supabase functions deploy redeem-code        # verify_jwt = true  (must be signed in)
supabase functions deploy paystack-init      # verify_jwt = true
supabase functions deploy paystack-verify    # verify_jwt = true
supabase functions deploy paystack-manage    # verify_jwt = true
```

`verify_jwt` is pinned in `supabase/config.toml`; do not deploy with
`--no-verify-jwt` (it overrides the file for every function in the command).

Paddle notification destination:

```
https://<project-ref>.supabase.co/functions/v1/paddle-webhook
```

Subscribe at least to `subscription.created|activated|trialing|updated|canceled|past_due|paused|resumed`.

Paystack webhook URL (see §4 for the dashboard steps):

```
https://<project-ref>.supabase.co/functions/v1/paystack-webhook
```

Events to tick: `charge.success`, `subscription.create`, `subscription.not_renew`,
`subscription.disable`, `invoice.create`, `invoice.update`,
`invoice.payment_failed`.

## 4. Paystack dashboard setup

1. **Business + API keys** — Paystack Dashboard → *Settings → API Keys & Webhooks*.
   - Test mode: use the `sk_test_…` secret with test cards (`4084 0840 8408 4081`,
     any future expiry, CVV `408`, PIN `0000`, OTP `123456`).
   - Live mode: switch the dashboard to **Live**, then copy `sk_live_…` into
     `PAYSTACK_SECRET_KEY` (`supabase secrets set …`) and redeploy the four
     Paystack functions.
2. **Create the plan** — *Products → Plans → New Plan* (or `POST /plan`):
   - Name: `Pro Monthly`
   - Interval: **Monthly**
   - Amount: **NGN 2,000.00** (= `200000` kobo)
   - Currency: **NGN**
   - Copy the resulting `PLN_…` into `PAYSTACK_PLAN_CODE`.

   The plan amount and `PAYSTACK_MONTHLY_AMOUNT_KOBO` must stay equal; if you
   change the price, update both and redeploy.
3. **Webhook URL** — *Settings → API Keys & Webhooks → Webhook URL*:

   ```
   https://nabxjubdxxqewrqocsbz.supabase.co/functions/v1/paystack-webhook
   ```

   (Template: `https://<project-ref>.supabase.co/functions/v1/paystack-webhook`.)
   Save, then use **Test webhook** — an unsigned/mis-signed test must answer `401`.
4. **Events** — Paystack sends every subscribed event to that single URL. The
   handler implements the ones this app needs, so make sure they are enabled:

   | Event | Effect on the `subscriptions` row |
   | --- | --- |
   | `charge.success` | `active`, extends `current_period_end` (first charge **and** renewals) |
   | `subscription.create` | stores `SUB_…`, `email_token`, plan code, next payment date |
   | `subscription.not_renew` | `non-renewing` — still Pro until the paid period ends |
   | `subscription.disable` | `cancelled` — Pro until `current_period_end`, then stops |
   | `invoice.create` | records the upcoming invoice date, leaves the status alone |
   | `invoice.update` | `active` when paid (renewal), `attention` when the charge failed |
   | `invoice.payment_failed` | `attention` — Pro on hold until Paystack succeeds |

   Anything else is acknowledged (`200 ignored:unsupported_event`) so Paystack
   stops retrying.
5. **Manage/cancel link** — no dashboard setup needed: `paystack-manage` calls
   `GET /subscription/:code/manage/link` with the secret key and the app opens the
   returned `https://paystack.com/manage/subscriptions/…` page, where the customer
   can update their card or cancel. Cancelling fires `subscription.not_renew`
   (immediate) and later `subscription.disable` (at period end).
6. **Test payments** — enable *Test mode* and keep a second tab on
   *Transactions*; a successful checkout shows the `charge.success` payload the
   webhook received (the exact body is also stored in `public.paystack_events`).

## 5. Seed a promo code

Codes are stored as SHA-256 of the **normalised** code (trim → upper-case → drop
all whitespace), so `pro-launch` and `PRO LAUNCH` hash identically:

```sql
create extension if not exists pgcrypto;

insert into public.license_keys (code_hash, label, max_redemptions, expires_at)
values (
  encode(digest(upper(regexp_replace('PRO-LAUNCH', '\s', '', 'g')), 'sha256'), 'hex'),
  'Launch promo',
  100,
  now() + interval '30 days'
)
on conflict (code_hash) do nothing;
```

Revoke or expire a code server-side; nothing in the client can be edited to
re-enable it:

```sql
update public.license_keys set revoked_at = now() where label = 'Launch promo';
```

## 6. Behaviour notes

* `paddle-webhook` verifies the signature **before** parsing, rejects deliveries
  whose `ts` is older than the tolerance, and fails closed (`500`) when
  `PADDLE_WEBHOOK_SECRET` is missing.
* Repeated deliveries are deduplicated by `notification_id`; the outcome is
  stored in `paddle_events.result` (`applied`, `stale`, `ignored:*`, `conflict`,
  `duplicate`).
* `apply_paddle_subscription()` refuses to let an older `occurred_at` overwrite a
  newer row, so out-of-order Paddle retries cannot downgrade an active account.
* Notifications without `custom_data.user_id` are acknowledged with
  `200 ignored:missing_user_id` instead of `4xx`, so Paddle stops retrying.
  Checkout therefore requires a signed-in user (the frontend only opens the Paddle
  overlay once `user` is set).
* After checkout the frontend polls the server; it never unlocks anything
  locally. A slow webhook shows "still processing", not a fake entitlement.

### Paystack

* `paystack-webhook` verifies `x-paystack-signature`
  (`hex HMAC-SHA512(raw body, PAYSTACK_SECRET_KEY)`) **before** parsing, fails
  closed (`500`) without the secret, and returns `200` for duplicates
  (`paystack_events.dedupe_key = <event>:<sha256(raw body)>`).
* Attribution order for a delivery: `metadata.user_id` → stored `SUB_…` →
  stored `CUS_…` → the reference `paystack-init` recorded in
  `paystack_checkouts`. Renewals carry no metadata, so they map by stored code.
  A delivery that matches nothing answers `200 ignored:unattributed` (retrying
  would not help) and stays in `paystack_events` for reconciliation.
* `paystack-init` refuses to start a second checkout while a subscription is
  live (`409 already_subscribed`), and takes the email, plan and amount from the
  environment/`auth.users` - never from the request body.
* `paystack-verify` re-reads the transaction from Paystack and rejects anything
  that is not `success`, `NGN`, the right amount, the right plan, or not owned by
  the caller. It writes the same row the webhook writes, so a late webhook never
  leaves a paying customer locked out.
* Cancelling keeps Pro until `current_period_end`. Because that cut-off is a
  timestamp, the browser reads `current_pro_status()` (recomputed with `now()`)
  instead of the stored flag, so an expired plan stops working even if the final
  webhook is lost.
* Paystack is offered for the **monthly** plan only, and is hidden in Play Store
  builds via `VITE_HIDE_EXTERNAL_PAYMENTS=1`.

## 7. Verify

```bash
# 1) Signature rejection (expect 401)
curl -i -X POST "https://<ref>.supabase.co/functions/v1/paddle-webhook" \
  -H 'Content-Type: application/json' -d '{"event_type":"subscription.activated"}'

# 2) Paystack signature rejection (expect 401)
curl -i -X POST "https://<ref>.supabase.co/functions/v1/paystack-webhook" \
  -H 'Content-Type: application/json' -d '{"event":"charge.success"}'

# 3) Promo redemption requires auth (expect 401)
curl -i -X POST "https://<ref>.supabase.co/functions/v1/redeem-code" \
  -H 'Content-Type: application/json' -d '{"code":"PRO-LAUNCH"}'

# 4) Paystack checkout requires auth (expect 401)
curl -i -X POST "https://<ref>.supabase.co/functions/v1/paystack-init" \
  -H 'Content-Type: application/json' -d '{}'

# 5) Signed Paystack delivery replays safely (expect 200 duplicate the 2nd time)
BODY='{"event":"charge.success","data":{"reference":"test-ref","amount":200000,"currency":"NGN","status":"success","paid_at":"2026-01-01T00:00:00.000Z"}}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha512 -hmac "$PAYSTACK_SECRET_KEY" | sed 's/^.*= //')
curl -i -X POST "https://<ref>.supabase.co/functions/v1/paystack-webhook" \
  -H "x-paystack-signature: $SIG" -H 'Content-Type: application/json' -d "$BODY"

# 6) Entitlement state after a sandbox purchase / redemption
select id, is_pro from public.profiles where id = '<user-uuid>';
select provider, status, current_period_end, cancel_at_period_end, provider_subscription_id
  from public.subscriptions where user_id = '<user-uuid>';
select * from public.pro_grants where user_id = '<user-uuid>';
select notification_id, event_type, result from public.paddle_events order by received_at desc limit 5;
select event_type, result, reference, subscription_code from public.paystack_events order by received_at desc limit 5;

# 7) Live (expiry-aware) status the app itself reads
select public.has_active_entitlement('<user-uuid>');
```

A client `POST`/`PATCH` to `profiles` (e.g. `{"is_pro": true}`) must fail with
`401`/`403` — that is the check that the unlock is server-authoritative. The same
is true for `subscriptions` (no insert/update policy exists).
