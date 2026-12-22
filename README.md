# Prime Games — PS5 Rental Management

Private production application for **Prime Games** (Dar es Salaam): PS5 console
rentals with a public booking landing page, a customer account portal, and an
admin operations console.

> **Status:** production runs on **Cloudflare Pages + Supabase** (https://www.primegames.co.tz, apex `primegames.co.tz`).
> Phases 1–6 complete. The legacy Qoder Sites deployment and its backend are
> retired; the code for them has been removed from this repo. See
> [Migration roadmap](#migration-roadmap).

## Architecture (current)

- **Landing page** — vanilla HTML/CSS/JS (`web/`), EN/SW i18n, public booking form.
- **Customer + Admin portal** — React 18 + TypeScript + Vite SPA (`portal/`),
  HashRouter. For production it builds with base `/portal/` into `web/portal/`;
  for local/harness work it builds with base `/app/` into `web/app/`.
- **Backend** — Supabase Edge Function `app`
  (`supabase/functions/app/`), called as
  `https://<project>.supabase.co/functions/v1/app?action=<name>`; server-side
  pricing and validation (client money values are never trusted).
- **Data** — one Supabase project: Postgres (schema + RLS), Auth, Storage (private
  KYC bucket). `web/site-config.js` points the browser at the Supabase function
  on the production domain and keeps same-origin paths for local harnesses.

## Repository layout

```
.
├── portal/                 # React + TS + Vite customer/admin SPA
│   ├── src/                # Components, pages, lib, config
│   ├── vite.config.ts      # base /app/ -> ../web/app (production build overrides base to /portal/)
│   └── .env.example        # Public frontend env template
├── supabase/
│   ├── functions/app/      # Production Edge Function (handler + libs)
│   ├── migrations/         # Schema through 0028 (identity + outbox remediation)
│   └── validation/         # 0011 structure (incl. 0028 Section D) + 0012 scenario tests
├── dev/                    # Local harnesses, test suite, TOTP enrollment
├── web/                    # Static landing + built portal
│   ├── index.html          # Landing (source)
│   ├── aliases/            # /book, /admin, /admin/login, /reset-password (rewritten via _redirects)
│   ├── _redirects          # Hosting route rewrites for the alias pages
│   ├── site-config.js      # Host-aware portal/API wiring
│   ├── app/                # Local portal build (gitignored)
│   └── portal/             # Production portal build (gitignored)
├── .gitignore
└── README.md
```

Local-only design references (`dev/figma/`, `vibe_images/`) are intentionally
**not tracked** and remain on the development machine.

## Prerequisites

- Node.js 18+ (developed on Node 24)
- npm

## Local development

Run the backend + landing harness (no external services required):

```bash
node dev/edge-server.mjs 4174
```

This serves `web/` at `http://127.0.0.1:4174` and the API at
`/functions/v1/app`, running the real Supabase handler against an **empty
in-memory fixture database**. Fixture admin password: `local-test-admin`
(local only). Pass `ADMIN_PASSWORD` in the environment to exercise another
credential; authenticator enrollment happens in the console (Admin → Security).

For React hot reload, run the portal dev server in a second terminal:

```bash
cd portal
npm install
npm run dev          # http://127.0.0.1:4175, proxies /functions -> 127.0.0.1:4174
```

## Build

```bash
cd portal
npm install
npm run build          # local/harness layout: tsc --noEmit, vite base /app/ -> web/app/
npm run build:prod     # production layout: vite base /portal/ -> web/portal/
```

Cloudflare Pages serves the `web/` output directory. Build command
`cd portal && npm ci && npm run build:prod`, with frontend env
`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (see `portal/.env.example`) and
`VITE_API_BASE=https://poaxanthiifatydqbnqq.supabase.co/functions/v1/app`.
Routes `/book`, `/admin`, `/admin/login` and `/reset-password` are rewritten to
`web/aliases/*.html` by `web/_redirects`. Direct upload from a built tree:
`npx wrangler pages deploy web --project-name=prime-games --branch=main`.

## Environment variables

**Frontend** (`portal/.env`, copy from `portal/.env.example`):

| Variable | Purpose |
| --- | --- |
| `VITE_SUPABASE_URL` | Public Supabase project URL |
| `VITE_SUPABASE_ANON_KEY` | Public publishable/anon key (public by design; RLS enforces access) |
| `VITE_API_BASE` | Absolute Edge Function URL in production; relative for local harness |

These are baked into the client build. **Never** put a `service_role` key in
frontend env.

**Backend** (Supabase Edge Function secrets, never committed):

| Variable | Purpose |
| --- | --- |
| `ADMIN_PASSWORD` | Admin operations password (HMAC key for admin tokens) |
| `SUPABASE_URL` | Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role key, server-side only |
| `CORS_ORIGINS` | Comma-separated browser origin allowlist (fail-closed) |
| `OTP_HASH_PEPPER` | Random secret (≥16 chars) mixed into every OTP hash; rotate invalidates all pending codes |
| `NEXTSMS_API_TOKEN` | NextSMS v2 API token, sent as a bearer token to the Internet SMS API |
| `NEXTSMS_SENDER_ID` | Approved NextSMS Sender ID, exactly as registered (case-sensitive) |
| `NEXTSMS_WEBHOOK_VERIFY_TOKEN` | Random token required on NextSMS delivery callbacks; optional, but required to record final delivery results |
| `PORTAL_URL` | Customer portal URL used in lifecycle messages (default `https://www.primegames.co.tz/portal/`) |
| `TRACKER_LINK_BASE` | Base URL for guest tracker links, e.g. `https://www.primegames.co.tz/portal/#/t` |
| `SUPPORT_WHATSAPP_URL` | Fallback WhatsApp link when a guest tracker link cannot be minted |

Phone verification is disabled safely until `NEXTSMS_API_TOKEN`,
`NEXTSMS_SENDER_ID` and `OTP_HASH_PEPPER` are present: `otp_start` answers
`503 sms_not_configured` and no code is generated, stored or marked verified. See
[SMS phone verification](#sms-phone-verification-otp) for the NextSMS setup.

The authenticator secret is **not** an environment variable: it is enrolled from
the admin console and stored in `public.admin_settings` (migration 0014,
service_role only).

## Security

- No secrets are committed. `portal/.env` is gitignored; `portal/.env.example`
  holds public publishable values only.
- Customer PII (bookings, ID numbers) lives in the database, never in this repo.
- The dev harness uses empty fixture tables and a local-only password.

## Admin password & recovery

The admin password is an edge-function secret — never in the repo or the browser:

```bash
supabase secrets set ADMIN_PASSWORD='<new-password>'
```

Rotating it invalidates every issued admin token, because tokens are HMAC'd with
it (`x-admin-token`, 12 h TTL).

Password recovery uses a code from an authenticator app. The app is connected
from the admin console, never from a shared secret in the repo or environment:

1. Sign in at `/admin/login` with the admin password.
2. Open **Admin → Security** and choose *Set up authenticator*.
3. Scan the QR code (or type the displayed key) into Google Authenticator /
   Authy / 1Password.
4. Enter the current 6-digit code to activate it.

Until enrollment is verified, `admin_recover` fails closed
(`503 recovery_not_configured`) and the login screen says no authenticator is
connected. The secret is stored server-side in `admin_settings`
(service_role-only; migration 0014) and is never returned to the browser after
setup. *Replace authenticator* keeps the old app working until the new one
verifies. Treat the authenticator entry as a second credential: anyone with a
current code can sign in. `admin_login`, `admin_recover`, and
`admin_totp_verify` are throttled per client IP (best effort, per warm instance).

If both the password and the authenticator are lost, rotate
`ADMIN_PASSWORD` with `supabase secrets set`.

Locally, the same enrollment works against the in-memory fixture:

```bash
ADMIN_PASSWORD='<new-password>' node dev/edge-server.mjs
# sign in, then Admin → Security → Set up authenticator
```

## Customer password reset

Customers reset their own password from the portal sign-in screen
(**Forgot password?** → email → link). Requesting a link never reveals whether
an account exists; only throttling errors are surfaced. The emailed Supabase
recovery link lands on `/reset-password`, a static hand-off page
(`web/aliases/reset-password.html`) that moves the session tokens out of the
URL fragment into `sessionStorage` and opens the SPA route `#/reset-password`,
where the customer picks a new password (the session is then signed out).

Supabase Auth must allow that URL, or the email link falls back to the Site URL
and cannot complete. In **Authentication → URL Configuration**: set the Site
URL to the live production domain and add `https://<domain>/**` to the redirect
allowlist.

## SMS phone verification (OTP)

Members prove ownership of the phone they booked with by entering a one-time
code delivered through **NextSMS Internet SMS API v2**. Codes are 6 digits from
a CSPRNG, stored only as SHA-256 `pepper:phone:code` hashes, expire after 5
minutes, allow 5 attempts, and are rate-limited per phone (60 s resend cooldown,
5 sends/hour). A code is never returned in an API response or logged.

Verified ownership is non-destructive: guest customer rows, bookings, rentals
and ledger rows keep their IDs. The verified account is linked to matching guest
rows through `customer_links` (`link_method='otp'`), and read paths, the credit
gate and risk reporting aggregate over the identity group. Ambiguous groups
(several names on one phone) become `conflict` links for admin review — never an
automatic merge.

Since 0028 the claim is verified-first and atomic: `link_verified_phone`
validates the caller-owned, fresh (≤15 min) verification inside the database
before any customer row is touched, stamps `claimed_at` so replays are
read-only, and only then promotes the oldest matching guest (or creates one
standard member when there are none). The generic `link_customer_auth` RPC now
accepts only the admin-assisted method; the old OTP shortcut is rejected, so an
invalid, expired or foreign verification can never attach guest history. Two
accounts that verify the same phone cannot both attach it: the second claim
fails `phone_already_verified` and no cross-account links are written.

A failed provider send is closed out by `fail_phone_verification`, which burns
the code, writes one audited `send_failed` event and — only for definitive
provider rejections — releases the cooldown/quota slot. Uncertain outcomes
(network aborts, malformed responses) burn the code but keep the rate-limit
counters, so forcing send errors cannot bypass abuse limits.

### NextSMS setup

1. Create a NextSMS account, obtain approval for the Sender ID used by
   `NEXTSMS_SENDER_ID`, and ensure the account has SMS credit.
2. Open **Customer Profile → Customization → API Keys**, generate an API token,
   and store it only in the Edge Function secrets as `NEXTSMS_API_TOKEN`.
3. Optionally configure **Customer Profile → Customization → Webhooks** with
   delivery callback URL
   `https://<project-ref>.supabase.co/functions/v1/app?action=nextsms_webhook`
   and a random verify token matching `NEXTSMS_WEBHOOK_VERIFY_TOKEN`. NextSMS
   sends callbacks only for messages sent after saving the URL and does not
   retry callbacks.

### Enabling it

```bash
supabase secrets set \
  OTP_HASH_PEPPER='<random ≥16 chars>' \
  NEXTSMS_API_TOKEN='<api token>' \
  NEXTSMS_SENDER_ID='<approved sender id>' \
  NEXTSMS_WEBHOOK_VERIFY_TOKEN='<random token>'
```

Until the token, Sender ID and OTP pepper are set the portal shows a clear "not
configured" state; no code is sent and no phone can be marked verified. Deploy
the `app` Edge Function after setting secrets (see the deployment order in the
project operations notes).

## Guest tracking, charged extensions & lifecycle notifications

Migration `0027_guest_tracking_extensions_notifications.sql` adds the extension
ledger column (`rentals.extension_fee`), `extension_requests`,
`guest_tracking_links` and the `notification_events` outbox, plus the pricing
RPCs (`rental_extension_options`, `extension_quote`,
`create_extension_request`, `extend_rental`, `decline_extension_request`) and
the triggers that queue lifecycle SMS messages.

### Charged extensions

Requests are made by members from **Dashboard → Extend rental** and by guests
from their tracker page. The browser sends only the requested return time and a
package choice; the server prices it and the request waits for admin approval in
**Admin → Bookings & Rentals → Rentals** (*Approve* records the M-Pesa/cash
receipt and moves the due time in one transaction; *Decline* leaves it
untouched). Requests never move the due time while pending. Approval and payment
must be completed before the request's original due time: at that boundary the
request expires, the normal overdue sweep continues, and no extension receipt
can be recorded. Overdue rentals cannot request, quote, or approve extensions;
return and late-fee recovery remain unchanged. Pricing rules
(Africa/Dar_es_Salaam):

- **Weekend** — flat 50,000 only when the current due falls on a Friday and the
  new due is within the same weekend (to Sunday 23:59).
- **Night** — 15,000 per started 12h block, only when the current due is exactly
  21:00.
- **Starter** — 25,000/day (`ceil(hours/24)`) once the extension reaches 24h.
- **Hourly** — otherwise 2,000/hour, half-up rounded (1h29m→1h, 1h30m→2h).

Elapsed durations are priced at whole-minute precision, matching the browser's
`datetime-local` input; sub-minute remainders cannot add an extra day or block.

### Guest tracker

Guests receive a private link (`TRACKER_LINK_BASE/<token>`, HMAC token, only its
hash is stored). It shows live status/timer, late fees, and an *Extend rental*
button, and stops working 3 days after the return. Admins copy/revoke/rotate the
link from the Rentals tab (*Track link*); registered customers use their account
instead and get `409 not_guest`.

### Lifecycle notifications

Confirmed bookings and active rentals queue SMS messages via DB triggers:
booking confirmation, rental started, 24h and 1h reminders, due now, overdue,
extension confirmed/declined, and returned. `pg_cron` job `rental-notifications`
runs every minute to enqueue time-based events and, when `pg_net` and the two
Vault secrets are present, call the dispatcher
(`?action=dispatch_notifications`). Each tick also expires extension requests
whose original deadline has passed. Admins can retry manually from the Rentals
tab (*Send queued notifications*, and per-row *Retry* on failed/stale events).

Only failed/stale events can be manually requeued; sent/delivered events are
never replayed. Abandoned `processing` claims recover automatically after a
15-minute lease, and concurrent dispatchers claim each pending row once.
Provider delivery remains at-least-once: a NextSMS timeout cannot prove that
the provider rejected the send. Accepted sends are stored as `sent`, never
`delivered`; only an authenticated `DELIVERED` callback advances that state.
Invalid destinations, unapproved senders and other permanent rejections become
`failed`, while temporary provider failures, throttling and exhausted credits
use bounded retries with backoff. Stale events are dropped rather than sent: a
reminder whose due time has since moved (extension) or whose rental closed never
goes out.

Since 0028 the outbox is fenced and honest. Every dispatch claims its row with
a fresh `claim_token` and increments `attempts` at claim time (bounded at 5);
every finish/recovery write re-checks the token, so a stale worker can never
complete or recover another worker's claim, and rows at the attempt limit fail
permanently instead of retrying forever. Database failures are reported as
errors, never disguised as pending. Sends whose outcome the provider cannot
prove (network abort, malformed 200) become `failed` with
`provider_uncertain:<reason>` and are never silently retried — admins reconcile
them from the Rentals tab (*Retry*). Two new kinds queue transactionally with
the booking (no provider call inside the transaction): `emergency_contact`, and
`account_notice` when a guest books with a registered member's number; both
require no rental and are sent by the dispatcher like every other kind.

NextSMS callbacks are token-compared (not cryptographically signed) and are
never retried by the provider: a receipt for an unknown message answers `404`,
a receipt that contradicts the stored state answers `409`, an identical repeat
is idempotent (`already_processed`), and only the final statuses
DELIVERED/EXPIRED/DELETED/UNDELIVERABLE/REJECTED/SKIPPED/DISCARDED close an
event — everything else is ignored. A message whose callback is missed stays
`sent`.

### Enablement order (after approval)

1. Apply `0027_guest_tracking_extensions_notifications.sql` in the SQL Editor.
2. Deploy the `app` Edge Function; set the env vars listed above.
3. Store Vault secrets `prime_games_service_role_key` and
   `prime_games_edge_url` (full `.../functions/v1/app` URL) so the cron
   dispatcher can run; without them events simply queue.
4. Configure NextSMS's delivery callback at `?action=nextsms_webhook` with the
   verify token described above. Send responses use `PENDING` plus `messageId`
   for provider acceptance; final delivery results arrive separately by callback.

### 0028 remediation enablement (pending production approval)

Migration `0028_security_notification_remediation.sql` and the matching Edge
release must ship **together** — there is no safe independent order. The new
Edge code requires the `claim_token` column, the `fail_phone_verification` RPC
and the two new outbox kinds; the new database rejects the old Edge's OTP
shortcut (`link_customer_auth('otp', …)` is refused) and treats
`emergency_contact`/`account_notice` events as unknown kinds.

1. **Preflight** (before applying): both queries must return 0 rows, or the new
   unique indexes abort the migration —
   `select customer_id, count(*) from public.customer_links where status = 'linked' group by 1 having count(*) > 1;`
   and
   `select provider_message_id, count(*) from public.notification_events where provider_message_id is not null group by 1 having count(*) > 1;`
2. Apply `0028_security_notification_remediation.sql` in the SQL Editor, then
   deploy the matching `app` Edge Function immediately.
3. Verify with `validation/0011_validate_structure.sql` **Section D** (catalog +
   grant assertions) and `validation/0012_scenario_tests.sql` (TEST 8 now
   exercises the verified-first RPC and asserts the OTP shortcut is dead).

Residual risks to review before go-live: at-least-once SMS duplication if a
crash follows provider acceptance (claim fencing protects database state, not
the external send); NextSMS never retries callbacks, so a missed receipt leaves
an event `sent`; `provider_uncertain:*` failures require manual reconciliation;
and OTP quota release on definitive provider rejections is a deliberate
rate-limit trade-off.

## Migration roadmap

| Phase | Scope | Status |
| --- | --- | --- |
| 1 | Repository & infrastructure audit | Complete |
| 2 | GitHub source control & repository hygiene | Complete |
| 3 | Supabase database consolidation | Complete |
| 4 | Backend → Supabase Edge Functions | Complete |
| 5 | Frontend integration & production hosting preparation | Complete |
| 6 | Production cutover & validation | Complete |
| 7 | Optional post-migration improvements | Pending (separate approval) |
| 8 | Security & notification remediation (0028) | Local complete — production apply pending approval |

## Ownership

Private / proprietary. © Prime Games. All rights reserved.