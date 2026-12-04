# green°

green° is a Cape Town non-profit that upcycles kites, denim, and parachutes into bags. 100% of profits fund stationery for three primary schools.

**Site:** [greendegree.org](https://greendegree.org)

---

## Tech stack

| Layer | Choice |
|---|---|
| Framework | [Astro](https://astro.build) 6 (static output) |
| Styling | Tailwind CSS v4 (via Vite plugin) + custom CSS properties |
| Package manager | Bun |
| Hosting | Cloudflare Pages (auto-deploy on `main`) |
| Payments | Yoco (ZAR donations via Cloudflare Workers function) |
| Image optimisation | Astro Image component (WebP, lazy loading) |
| Fonts | Fraunces (display) · Inter (UI) — self-hosted, variable |

No JS framework. No UI component library. Styling is a custom CSS design system (CSS custom properties) with Tailwind available but used sparingly.

---

## Pages

| Route | File | Purpose |
|---|---|---|
| `/` | `index.astro` | Landing — hero, process, impact, "shop coming soon" teaser |
| `/our-story` | `our-story.astro` | Brand narrative and mission |
| `/articles` | `articles.astro` | Content hub |
| `/donate` | `donate.astro` | Donation form (Yoco payment integration) |
| `/contact` | `contact.astro` | Contact form |
| `/privacy` | `privacy.astro` | Privacy policy |
| `/terms` | `terms.astro` | Terms of service |
| `*` | `404.astro` | Not found |

---

## Project structure

```
greendegree/
├── functions/api/charge.js         # Create a Yoco checkout and record the attempt
├── functions/api/confirm.js        # Donor returned; verify the checkout and update the row
├── functions/api/reference.js      # Short donation reference (GD-7K4M) for the pay step, all payment methods
├── functions/api/yoco-webhook.js   # Signed Yoco webhook; authoritative payment outcome
├── functions/api/contact.js        # Contact form: spam checks, Turnstile, then FormSubmit
├── lib/contact.js                  # Contact validation, Turnstile verify, delivery
├── functions/admin/payments/       # Payments summary, CSV and "recheck with Yoco" (behind Cloudflare Access)
├── lib/yoco.js                     # Checkout API + webhook signature helpers
├── lib/payment-ledger.js           # D1 payment_attempts ledger
├── lib/donation-reference.js       # Donation references (not donations): make, link to a card attempt, list
├── lib/payment-admin.js            # Queries, access check and HTML for /admin/payments
├── lib/donor-retention.js          # Retention period + automatic donor-details cleanup
├── migrations/                     # D1 SQL for payment_attempts
├── wrangler.toml                   # D1 binding name (DB); not the Pages source of truth
├── public/                   # Static assets (fonts, favicon, OG image, robots.txt)
├── src/
│   ├── assets/images/        # Page images
│   ├── config/
│   │   ├── brand.ts          # Brand constants (name, emails, social)
│   │   └── routes.ts         # Route definitions
│   ├── layouts/
│   │   └── Layout.astro      # Global wrapper — nav, header, footer
│   ├── pages/                # File-based routing (one file = one route)
│   └── styles/
│       └── global.css        # Full design system (~3,500 lines, CSS custom properties)
├── astro.config.mjs
└── package.json
```

---

## Local development

```bash
bun install
bun run dev       # http://localhost:4321
bun run build     # static output → dist/
bun run preview   # preview the build locally
```

---

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `YOCO_SECRET_KEY` | Yes (donate page) | Yoco **secret** key (`sk_live_…` in production). Not the public `pk_` key. |
| `YOCO_WEBHOOK_SECRET` | To record payments when the donor never returns | `whsec_…` returned once when the webhook is registered |
| `PAYMENTS_TENANT_ID` | No (defaults to `greendegree`) | Merchant id stored on every attempt, so later clients can share the table |
| `PUBLIC_TURNSTILE_SITE_KEY` | Yes (contact page) | Turnstile **site** key (public). Read at **build** time, so redeploy after changing it |
| `TURNSTILE_SECRET_KEY` | Yes (contact page) | Turnstile **secret** key. Encrypt it in the dashboard |
| `FORMSUBMIT_TARGET` | No (defaults to `CONTACT_TO` in `lib/contact-recipients.js`) | The random FormSubmit alias, so the inbox address is not the delivery key |
| `ACCESS_TEAM_DOMAIN` | Yes for `/admin/payments` | Cloudflare Access team name, e.g. `greendegree` or `greendegree.cloudflareaccess.com`. Plain variable, not a secret |
| `ACCESS_AUD` | Yes for `/admin/payments` | Application Audience (AUD) tag of the Access app that covers `/admin/payments*`. Plain variable, not a secret |
| `ADMIN_EMAIL_DOMAIN` | No (defaults to `greendegree.org`) | Only Access users with an email at exactly this domain can open `/admin/payments` |

Set these in the Cloudflare Pages dashboard under Settings → Environment Variables — never commit them. The Pages Functions read them at request time. `YOCO_SECRET_KEY` must be the live secret key on production; a test key creates checkouts that reject real cards. Payment attempts are stored in Cloudflare D1 through the `DB` binding. If that binding is missing, donations still check out and nothing is written.

### Payment attempts

1. From this repo, create the database: `npx wrangler d1 create greendegree`.
2. Paste the printed database id into `database_id` in `wrangler.toml` (it currently says `REPLACE_AFTER_WRANGLER_D1_CREATE`).
3. In Cloudflare Pages → the greendegree project → Settings → Functions → D1 database bindings, add a binding named `DB` that points at that database. Do this for **Production** and for **Preview**.
4. Apply the table: `npx wrangler d1 migrations apply greendegree --remote`.
5. In the same Pages project → Settings → Environment variables, for Production and Preview, set `YOCO_SECRET_KEY` to the live secret (`sk_live_…`, no quotes or spaces, not the public `pk_` key). Add `YOCO_WEBHOOK_SECRET` after the webhook step below. `PAYMENTS_TENANT_ID` is optional.

`wrangler.toml` deliberately has no `pages_build_output_dir`. Adding that key would make the file replace the dashboard settings, including the Yoco secrets. Leave the secrets in the dashboard and bind D1 there as well.

Each donate click that reaches Yoco is one row in `payment_attempts`. `tenant_id` is `greendegree` unless `PAYMENTS_TENANT_ID` is set. `status` is `created`, `succeeded`, `failed`, `cancelled`, or `abandoned`. Only the Pages Functions can read the table, through the `DB` binding.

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

Rows stuck on `created` were left before payment. They become `abandoned` when Yoco sends `checkout.expired`, or when "recheck with Yoco" on `/admin/payments` finds them expired (see below).

`donor_name` and `donor_contact` (migration 0003) are optional and usually NULL. On `/donate`, after the amount, the donor can add a name and an email or phone, or skip. The page calls `/api/charge` as before, then `/api/donor` with the returned `attemptId`. That endpoint cleans and caps the values and writes them once, only within 15 minutes of the attempt. `charge.js` never sees them.

#### Donor details retention (automatic)

Donor names and contacts are erased automatically after **2 years** (`DONOR_RETENTION_YEARS` in `lib/donor-retention.js`; 730 days). Only `donor_name` and `donor_contact` are set to NULL. Amount, status, refunds, dates and ids stay, so totals don't change. Yoco remains the authoritative record of amounts; this table is an operational view.

To change the period, edit that one constant. `/privacy` imports it, so the page wording follows on the next deploy (a test fails if the page hard-codes a number of years).

There is no cron in Pages Functions, so the cleanup runs when `/admin/payments` or its CSV export loads, and in the background after a donor saves details on `/donate`. It's one idempotent UPDATE, at most once a day per Worker isolate, and a failure never blocks the page or the donor. Nothing to deploy or schedule. Expired details are never shown or exported, because the admin page and export run the cleanup first. If nobody donates or opens the admin page for a while, rows past the cutoff wait in the database until the next visit.

To erase one donor's details sooner (a POPIA request), in the D1 Console check the rows first, then clear them:

```sql
SELECT attempted_at, amount_cents, status, donor_name, donor_contact
FROM payment_attempts
WHERE tenant_id = 'greendegree' AND (donor_contact = 'their@email.com' OR donor_name = 'Their Name');

UPDATE payment_attempts SET donor_name = NULL, donor_contact = NULL
WHERE tenant_id = 'greendegree' AND (donor_contact = 'their@email.com' OR donor_name = 'Their Name');
```

Matching is exact (case and spaces count), so run the SELECT first and adjust until it shows only their rows.

Migrations run in order: `0001`, then `0002` (refunds), then `0003` (donor details), then `0004` (Yoco recheck), then `0005` (donor device note). Apply them to the live database **before** deploying code that needs them: `/admin/payments` reads the first three, its Yoco recheck stays off (the page says so) until `0004` runs, and the "copy for Yoco" text says "Donor device: not recorded" until `0005` runs. `/donate` keeps taking payments without them.

In the Yoco app, confirm `greendegree.org` is listed under Checkout → Verified Domains. Live keys stay locked until a domain is verified, and a live checkout has to be referred from that domain.

Register one webhook in the Yoco app (there is a limit of five) for `https://greendegree.org/api/yoco-webhook`, subscribed to `payment.succeeded`, `payment.failed`, and `checkout.expired`. Put the returned `whsec_…` value in `YOCO_WEBHOOK_SECRET`. The donor's return to `/donate` also updates the row, but the webhook is what records a payment when the browser never comes back. The thank-you screen is only the Yoco redirect, not the record.

### Contact form spam protection

The contact form posts to `/api/contact` (a Pages Function), not to FormSubmit directly. The function drops spam before anything reaches the inbox:

1. **Honeypot.** A hidden `website` field. If it is filled in, the function says "sent" and delivers nothing.
2. **Too fast.** A form filled in under 3 seconds is treated the same way.
3. **Field checks.** Required fields, length caps (name 100, email 254, subject 120, message 5 000), a real-looking email, no links in the name. The subject is free text: line breaks, control characters, zero-width and bidi-override characters are stripped and spaces collapsed, so it is safe to use as the email subject line.
4. **Light rate limit.** 5 well-formed messages per IP per 10 minutes. This counter lives in one Worker instance's memory, so it is not shared between instances and resets often; treat it as a speed bump, not a limit. For a real limit, add a Cloudflare WAF rate limiting rule (Security → WAF → Rate limiting rules): request path equals `/api/contact`, method `POST`, counted per IP, action Block, with the lowest rate your plan allows.
5. **Cloudflare Turnstile.** An invisible check (it shows a click box only when Cloudflare is unsure). The function verifies the token with Cloudflare before sending, and rejects a token solved on a different hostname.
6. **Delivery.** The function forwards the message to FormSubmit, reply-to set to the sender. Recipients are set in one file, `lib/contact-recipients.js` (now: `hello@greendegree.org`, no copies). The page's email fallback link and the privacy page read the same file.

Without JavaScript the Turnstile check cannot run, so the page says so above the form and offers the email address. A no-JS post still reaches the function and comes back to `/contact` with the outcome shown.

If Turnstile or FormSubmit cannot be reached, the visitor sees "that didn't send", keeps their typed message, and gets a link that opens their email app with the message already filled in, addressed to hello@greendegree.org. Nothing is silently lost.

Until `TURNSTILE_SECRET_KEY` is set, the function skips step 5 and logs `TURNSTILE_SECRET_KEY is not set` plus `message sent WITHOUT Turnstile verification` for each message, so the form keeps working while setup is half done. **Set both Turnstile keys together.** A site key without the secret does nothing; a secret without the site key blocks every message (visitors are shown the email fallback).

#### Setup (one time)

1. **Create the widget.** Cloudflare dashboard → Turnstile → Add widget.
   - Name: `greendegree contact`
   - Hostnames: `greendegree.org` and `greendegree.pages.dev` (the second covers preview deployments; use the project's real `*.pages.dev` name if different)
   - Widget mode: **Managed**
   - Copy the **Site key** and the **Secret key**.
2. **Add the keys to Pages.** Workers & Pages → greendegree → Settings → Variables and Secrets. For **Production** and **Preview**:
   - `PUBLIC_TURNSTILE_SITE_KEY` = the site key, type **Text**
   - `TURNSTILE_SECRET_KEY` = the secret key, type **Secret** (Encrypt)
3. **Redeploy.** The site key is baked into the page at build time. Deployments → latest → Retry deployment (or merge the next change).
4. **Activate hello@ with FormSubmit (one time).** The first message sent through the new form makes FormSubmit email an "Activate form" link to `hello@greendegree.org`. Someone with access to that inbox must click it. Until then the visitor sees the "that didn't send" message with the email link, and the logs show `Contact: unavailable` with `cause: 'formsubmit_not_activated'`. Send a test message yourself right after deploying so this happens before a real visitor hits it.
5. **Check it.** Open `/contact`, send a test message, and confirm it arrives. In Pages → Functions → Real-time logs, a bad setup shows `Contact: unavailable` with a `cause` (table below), or `Turnstile did not pass` when the check itself rejected the visitor.

#### "Something went wrong on our side"

The page shows this whenever the answer is `unavailable`. Each time, the function logs one line, `Contact: unavailable`, with a `cause` saying which step failed. No secrets, email addresses or message text are logged.

| `cause` | What it means | Fix |
|---|---|---|
| `formsubmit_not_activated` | FormSubmit has not been activated for hello@ yet | Click the "Activate Form" link FormSubmit emailed to hello@ (setup step 4) |
| `formsubmit_refused` | FormSubmit said no for another reason; `detail` has its message | Read `detail`. A wrong `FORMSUBMIT_TARGET` alias shows up here |
| `formsubmit_non_json` | FormSubmit sent back an HTML page (outage, block, error page); `detail` has the HTTP status | Usually theirs; retry later |
| `formsubmit_network` / `formsubmit_timeout` | FormSubmit could not be reached within 8 s | Usually theirs; retry later |
| `turnstile_invalid-input-secret` | `TURNSTILE_SECRET_KEY` is wrong (another widget's secret, or the site key pasted in) | Re-copy the secret key (setup step 2), redeploy |
| `turnstile_missing-input-secret` | The secret reached Cloudflare empty | Check the variable is set for this environment |
| `turnstile_internal-error`, `turnstile_http_<status>`, `turnstile_bad_json`, `turnstile_network`, `turnstile_timeout` | Cloudflare's check could not answer | Usually Cloudflare's side; retry later |
| `exception` | A bug or runtime fault in the function; `error` has the message | Code fix |

If the page shows the message but **no** `Contact:` line was logged, the function never ran or never answered: the visitor was offline, the request timed out, or `/api/contact` returned a non-JSON page (for example, Functions not deployed). The page logs `contact: unexpected response` or `contact: request failed` in the browser console in that case.

Not causes: a missing `TURNSTILE_SECRET_KEY` (the form still sends, logging a warning), a missing `FORMSUBMIT_TARGET` (messages go straight to hello@), and a site key without its secret, or a failed check (both give "We couldn't confirm this came from a person", not this message).
6. **Optional, recommended: use FormSubmit's alias.** The old form exposed `formsubmit.co/anne@greendegree.org` in the page source, so spam bots can post to FormSubmit directly and skip this site (that old route still delivers to Anne). The new address, hello@, is never put in a form action. In the FormSubmit activation email for hello@ (or by asking FormSubmit for it), find the random alias string. Set it as `FORMSUBMIT_TARGET` (type **Secret**) for Production and Preview. If spam keeps arriving after the keys are set, it is coming through that direct route; the next step is a different delivery service.

**Changing the destination later.** Edit `CONTACT_TO` (and `CONTACT_CC` to copy someone in) in `lib/contact-recipients.js`, then repeat step 4 for the new address. If `FORMSUBMIT_TARGET` is set, replace it with the new address's alias; an old alias keeps sending to the old address. The site-wide email links in `src/config/brand.ts` (terms, privacy contact lines, footer) are separate and not changed by this.

#### Local testing

`bun run dev` serves pages only, not functions. To try the whole form locally with Cloudflare's test keys (these never send real checks):

```bash
PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA bun run build
npx wrangler pages dev dist --binding TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
```

Use the secret `2x0000000000000000000000000000000AA` instead to see the "couldn't confirm" error. A successful local send **does** go to FormSubmit and the hello@ inbox. To test without emailing anyone, fill the hidden honeypot field in the browser console: `document.querySelector('[name=website]').value = 'x'`.

`bun run test` covers the function without any network calls.

### Payments admin (`/admin/payments`)

Summary of `payment_attempts` for Anne and Cheryl: donate-button health, totals by status, succeeded payments by month (SAST), the latest 200 attempts, and a CSV export at `/admin/payments/export`. Test-mode rows are left out of the totals and health.

#### Donate-button health

Rules run top to bottom; the first match wins. Test-mode rows are ignored. The same table is in `lib/payment-admin.js` (above `HEALTH_WINDOW_HOURS`) and on the page under "how this is decided".

| Verdict | Rule |
|---|---|
| check | The last 3 attempts all failed, however long ago |
| working | At least 1 donation succeeded in the last 24 hours |
| check | At least 1 attempt failed in the last 24 hours and none succeeded |
| check | At least 2 donors reached the card step in the last 24 hours (Yoco status `started` or `processing`) and none succeeded |
| quiet | Anything else: no attempts, or only open, cancelled or abandoned ones |

In the ledger, a row whose Yoco status is `started` or `processing` and that hasn't succeeded is marked "reached card entry".

#### Recheck with Yoco

A donor who closes the tab sends nothing, and a missed webhook leaves the row on `created`. "Recheck with Yoco" asks Yoco directly (`GET /api/checkouts/{id}`, the same call confirm makes) about live rows that are still `created`, have a checkout id, and were opened more than 15 minutes ago. Only Yoco's API answer counts:

| Yoco says | Row becomes |
|---|---|
| `completed` (amount matches what we charged) | `succeeded` |
| `expired` | `abandoned` |
| `started` / `processing` | stays `created`; Yoco status recorded, so it shows "reached card entry" |
| `created`, 404, not our checkout, test mode, anything else | unchanged |

It never touches a row that has succeeded, never touches test rows, and only writes if the row hasn't changed since it was read, so a donor's return or a webhook arriving at the same moment always wins. Each change adds a history line such as `recheck created started`. "via" (`last_source`) is left as it was.

It runs two ways: the **recheck with yoco** button on the page, and automatically in the background when the page loads, at most once every 5 minutes. Each run asks about at most 20 rows (the ones never asked first), waits at most 5 seconds per answer, and stops early if Yoco stops answering. The page never waits for it and still loads if Yoco is down; the line under "ledger" says when it last ran and what it found. Needs migration `0004`. Code: `lib/payment-recheck.js`.

#### Copy for Yoco

Each ledger row has a **copy** button (the "for yoco" column). It copies plain text to paste to Yoco support: our attempt id, Yoco checkout and payment ids, amount, both statuses, times (SAST and UTC), errors, when it was last rechecked, the donor's device (e.g. "iPhone, iOS 18, Safari", from migration `0005`) and the newest history lines. The donor's name and contact are left out unless "include donor details" above the ledger is ticked. It is the page's only script, allowed by its sha256 in the page's CSP (`PACK_SCRIPT` in `lib/payment-admin.js`); the tests fail and print the new hash if it changes.

Every request must carry a Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`). The function checks its RS256 signature against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, plus `iss`, `aud` (= `ACCESS_AUD`), `exp` and `nbf`, then requires the token's email to be at `ADMIN_EMAIL_DOMAIN`. If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing, everyone gets a 403.

1. Zero Trust → Access → Applications → add a **self-hosted** app with paths `greendegree.org/admin/payments` and `greendegree.pages.dev/admin/payments` (Access matches everything under a path). Add a policy: Allow, Emails ending in `@greendegree.org`.
2. Copy the app's **Application Audience (AUD) tag** into `ACCESS_AUD`, and the team name (Zero Trust → Settings → Custom Pages, the part before `.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`. Set both for Production and Preview.

The page can't be viewed locally without a real Access token; `bun run test` covers the checks.

---

## Deployment

Cloudflare Pages builds and deploys automatically when `main` is updated. Build command: `bun run build`. Output directory: `dist`.

The Yoco payment routes (`functions/api/charge.js`, `functions/api/confirm.js`, `functions/api/yoco-webhook.js`) and the contact route (`functions/api/contact.js`) run as Cloudflare Pages Functions and deploy with the site.

---

## Contributing

All work happens in git worktrees — never directly on `main` or in the main working directory. See `CLAUDE.md` for the full branching workflow.
