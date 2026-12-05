# Payments

Donations on `/donate` go through Yoco Checkout. Every donate click that reaches Yoco is recorded as one row in the D1 table `payment_attempts`. Yoco remains the authoritative record of amounts; this table is an operational view.

For the admin page that reads this table, see [admin.md](admin.md). For what the Yoco API itself promises, see [yoco-behaviour.md](yoco-behaviour.md).

## How a donation flows

| Step | Code | What it does |
|---|---|---|
| Donor picks an amount | `functions/api/charge.js` | Creates a Yoco checkout and writes a `created` row |
| Optional details | `functions/api/donor.js` | Saves donor name and contact on that row (see [Donor details](#donor-details)) |
| Device note | `functions/api/device.js` | Saves a coarse device note on that row (see [Device note](#device-note)) |
| Donor returns | `functions/api/confirm.js` | Asks Yoco about the checkout and updates the row |
| Yoco webhook | `functions/api/yoco-webhook.js` | Signed event from Yoco; records the outcome even if the donor never returns |

Helpers: `lib/yoco.js` (Checkout API and webhook signatures), `lib/payment-ledger.js` (the ledger), `lib/donor-details.js`, `lib/client-device.js`, `lib/donor-retention.js`.

The thank-you screen is only the Yoco redirect, not the record. The donor's return to `/donate` updates the row, but the webhook is what records a payment when the browser never comes back.

## Setup

The D1 database `greendegree` already exists; its id is in `wrangler.toml`. For a fresh setup:

1. From this repo, create the database: `npx wrangler d1 create greendegree`, and put the printed id into `database_id` in `wrangler.toml`.
2. In Cloudflare Pages → greendegree → Settings → Functions → D1 database bindings, add a binding named `DB` that points at that database. Do this for **Production** and for **Preview**.
3. Apply the migrations (see [Migrations](#migrations)).
4. In Settings → Variables and Secrets, for Production and Preview:
   - `YOCO_SECRET_KEY`: the Yoco **secret** key (`sk_live_…` in production, no quotes or spaces). Not the public `pk_` key. A test key creates checkouts that reject real cards.
   - `YOCO_WEBHOOK_SECRET`: the `whsec_…` value from the [webhook](#yoco-webhook) step. Without it, payments are only recorded when the donor returns.
   - `PAYMENTS_TENANT_ID`: optional, defaults to `greendegree`. The merchant id stored on every attempt, so later clients can share the table.
5. In the Yoco app, confirm `greendegree.org` is listed under Checkout → Verified Domains. Live keys stay locked until a domain is verified, and a live checkout has to be referred from that domain.

`wrangler.toml` deliberately has no `pages_build_output_dir`. Adding that key would make the file replace the dashboard settings, including the Yoco secrets. Leave the secrets in the dashboard and bind D1 there as well.

If the `DB` binding is missing, donations still check out and nothing is written. The Pages Functions read the variables at request time, and only they can read the table, through the `DB` binding.

## Yoco webhook

Register one webhook in the Yoco app (there is a limit of five) for `https://greendegree.org/api/yoco-webhook`. Put the returned `whsec_…` value in `YOCO_WEBHOOK_SECRET`.

Events:

| Event | How it arrives | What the ledger does |
|---|---|---|
| `payment.succeeded` | Sent by default | Row becomes `succeeded`. If the row is missing (the insert at charge time failed), it is written after Yoco confirms the checkout is ours, completed, and matches the amount and mode |
| `checkout.expired` | Only if listed in the webhook's `events` | Row becomes `abandoned` |
| `refund.succeeded`, `refund.failed` | Sent by default | Refund recorded in `payment_refunds`; `refunded_cents` updated (needs migration `0002`) |
| `payment.failed` | Cannot be subscribed to, so expect never to receive it | Handled if it ever arrives: row becomes `failed` |

So subscribe the webhook to `payment.succeeded`, `checkout.expired`, `refund.succeeded` and `refund.failed`. Details in [yoco-behaviour.md](yoco-behaviour.md#webhook-events).

## The ledger

Each row in `payment_attempts` has:

- `tenant_id`: `greendegree` unless `PAYMENTS_TENANT_ID` is set.
- `status`: one of the statuses below.
- `amount_cents`, `checkout_id`, `payment_id`, `error_code`, `error_message`, `processing_mode` (`live` or `test`), and a `history` of changes.
- `refunded_cents` (migration `0002`); net received = `amount_cents - refunded_cents`. Status stays `succeeded` after a refund.
- `donor_name`, `donor_contact` (migration `0003`), usually NULL.
- `rechecked_at` (migration `0004`), `client_device`, `client_apple_pay` (migration `0005`).
- `donation_reference` (migration `0006`): the GD-XXXX reference a card attempt was made under.
- `notified_at` (migration `0007`): when the new-donation email went out. See [Donation email](#donation-email).

### Statuses

| Status | Meaning |
|---|---|
| `created` | Checkout opened at Yoco; no outcome yet |
| `succeeded` | Yoco reported the checkout `completed`. Only this counts as paid |
| `failed` | Donor came back from the Yoco failure page, or Yoco reported a failure |
| `cancelled` | Donor came back through the cancel link |
| `abandoned` | The checkout expired before payment |

Rows stuck on `created` were left before payment. They become `abandoned` when Yoco sends `checkout.expired`, or when "recheck with Yoco" on `/admin/payments` finds them expired (see [admin.md](admin.md#recheck-with-yoco)).

### Querying

In the Cloudflare dashboard, open the D1 database → Console:

```sql
SELECT status, count(*) FROM payment_attempts
WHERE tenant_id = 'greendegree' GROUP BY status;

SELECT attempted_at, amount_cents, status, error_code, error_message, checkout_id
FROM payment_attempts
WHERE tenant_id = 'greendegree' AND status = 'failed'
ORDER BY attempted_at DESC;
```

The same statements work from the repo:

```bash
npx wrangler d1 execute greendegree --remote --command "SELECT status, count(*) FROM payment_attempts WHERE tenant_id = 'greendegree' GROUP BY status"
```

## Migrations

| File | Adds | Needed by |
|---|---|---|
| `0001_create_payment_attempts.sql` | The `payment_attempts` table | Everything |
| `0002_add_refunded_cents.sql` | `payment_refunds` table, `refunded_cents` column | Refund webhooks, `/admin/payments` |
| `0003_add_donor_details.sql` | `donor_name`, `donor_contact` | Donor details, `/admin/payments` |
| `0004_add_payment_rechecks.sql` | `rechecked_at` column, `payment_recheck_runs` table | "Recheck with Yoco" |
| `0005_add_client_device.sql` | `client_device`, `client_apple_pay` | Device note in "copy for Yoco" |
| `0006_add_donation_references.sql` | `donation_references` table, `donation_reference` column | Donation references (GD-XXXX) on `/donate` |
| `0007_add_notified_at.sql` | `notified_at` (and marks donations already paid as notified) | New-donation email |

They run in order, `0001` to `0007`. Apply pending ones with:

```bash
npx wrangler d1 migrations apply greendegree --remote
```

Apply them to the live database **before** deploying code that needs them: `/admin/payments` reads the first three, its Yoco recheck stays off (the page says so) until `0004` runs, and the "copy for Yoco" text says "Donor device: not recorded" until `0005` runs, and no new-donation emails go out until `0007` runs. `/donate` keeps taking payments without them. `0002` to `0007` are additive only, so they are safe on a live table that already has rows.

## Donor details

On `/donate`, after the amount, the donor can add a name and an email or phone, or skip. The page calls `/api/charge` as before, then `/api/donor` with the returned `attemptId`. That endpoint cleans and caps the values (name 80, email 254, phone 32 characters) and writes them once, only within 15 minutes of the attempt. `charge.js` never sees them. Needs migration `0003`.

### Retention (automatic)

Donor names and contacts are erased automatically after **2 years** (`DONOR_RETENTION_YEARS` in `lib/donor-retention.js`; 730 days). Only `donor_name` and `donor_contact` are set to NULL. Amount, status, refunds, dates and ids stay, so totals don't change.

To change the period, edit that one constant. `/privacy` imports it, so the page wording follows on the next deploy (a test fails if the page hard-codes a number of years).

There is no cron in Pages Functions, so the cleanup runs when `/admin/payments` or its CSV export loads, and in the background after a donor saves details on `/donate`. It's one idempotent UPDATE, at most once a day per Worker isolate, and a failure never blocks the page or the donor. Nothing to deploy or schedule. Expired details are never shown or exported, because the admin page and export run the cleanup first. If nobody donates or opens the admin page for a while, rows past the cutoff wait in the database until the next visit.

### Erasing one donor

To erase one donor's details sooner (a POPIA request), in the D1 Console check the rows first, then clear them:

```sql
SELECT attempted_at, amount_cents, status, donor_name, donor_contact
FROM payment_attempts
WHERE tenant_id = 'greendegree' AND (donor_contact = 'their@email.com' OR donor_name = 'Their Name');

UPDATE payment_attempts SET donor_name = NULL, donor_contact = NULL
WHERE tenant_id = 'greendegree' AND (donor_contact = 'their@email.com' OR donor_name = 'Their Name');
```

Matching is exact (case and spaces count), so run the SELECT first and adjust until it shows only their rows.

## Device note

After `/api/charge`, the page calls `/api/device` with the `attemptId`. It stores a coarse summary from a fixed vocabulary, such as "iPhone, iOS 18, Safari" or "Android phone, Instagram in-app browser", plus whether Apple Pay was available. Never the raw user agent, never an IP address. It is written once, within 15 minutes of the attempt, and can never block or change a payment. It is used in the "copy for Yoco" text on `/admin/payments`. Code: `lib/client-device.js`. Needs migration `0005`.

## Donation email

When Yoco's `payment.succeeded` webhook marks a row paid, one plain-text email goes to `donations@greendegree.org` (a Google Group that accepts outside posts) from `donations@mail.greendegree.org` through Resend. Subject like `New donation: R150, 1 pencil case`; the body has the amount, the time (Cape Town), the donor's first name or "Anonymous", and a link to `/admin/payments`. Never their contact details. Yoco test-mode payments are marked `[test]`.

It is sent once per attempt: the webhook claims `notified_at` with a guarded UPDATE before sending, so redelivered events stay quiet. It runs in `waitUntil` after the ledger write, so a Resend problem never changes the webhook's answer to Yoco. If Resend still fails after one retry, that email is lost: the webhook has already answered Yoco with 200, so there is no redelivery. It is only logged as `donation_notify_failed`, and the donation still shows on `/admin/payments`. The time in the email is when the ledger recorded the payment (`updated_at`). Needs `RESEND_API_KEY` and migration `0007`; without either, payments record as normal and the log says `donation_notify_skipped`. Logs: `donation_notify_sent` / `donation_notify_failed` with the attempt id and a cause, never the name. Code: `lib/donation-notify.js`.

## Expiry

Checkouts are created with `expiresAt` one hour ahead (`CHECKOUT_EXPIRY_MS` in `functions/api/charge.js`), so an abandoned checkout stops being payable and Yoco sends `checkout.expired`. A payment already in progress at expiry can still finish up to 30 minutes later, so `payment.succeeded` can arrive after `checkout.expired`; the ledger lets `succeeded` replace any other status, and nothing replaces `succeeded`. Full detail in [yoco-behaviour.md](yoco-behaviour.md#expiry).

Until a checkout expires, a donor who closes the tab or goes back leaves the row on `created`. "Recheck with Yoco" ([admin.md](admin.md#recheck-with-yoco)) asks Yoco about those rows.
