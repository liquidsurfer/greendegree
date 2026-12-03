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
├── functions/api/yoco-webhook.js   # Signed Yoco webhook; authoritative payment outcome
├── functions/admin/payments/       # Read-only payments summary + CSV (behind Cloudflare Access)
├── lib/yoco.js                     # Checkout API + webhook signature helpers
├── lib/payment-ledger.js           # D1 payment_attempts ledger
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

Rows stuck on `created` were left before payment. They become `abandoned` when Yoco sends `checkout.expired`.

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

Migrations run in order: `0001`, then `0002` (refunds), then `0003` (donor details). Apply them to the live database **before** deploying code that needs them: `/admin/payments` reads all three. `/donate` keeps taking payments without them.

In the Yoco app, confirm `greendegree.org` is listed under Checkout → Verified Domains. Live keys stay locked until a domain is verified, and a live checkout has to be referred from that domain.

Register one webhook in the Yoco app (there is a limit of five) for `https://greendegree.org/api/yoco-webhook`, subscribed to `payment.succeeded`, `payment.failed`, and `checkout.expired`. Put the returned `whsec_…` value in `YOCO_WEBHOOK_SECRET`. The donor's return to `/donate` also updates the row, but the webhook is what records a payment when the browser never comes back. The thank-you screen is only the Yoco redirect, not the record.

### Payments admin (`/admin/payments`)

Read-only summary of `payment_attempts` for Anne and Cheryl: totals by status, succeeded payments by month (SAST), the latest 50 attempts, and a CSV export at `/admin/payments/export`. Test-mode rows are left out of the totals.

Every request must carry a Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`). The function checks its RS256 signature against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, plus `iss`, `aud` (= `ACCESS_AUD`), `exp` and `nbf`, then requires the token's email to be at `ADMIN_EMAIL_DOMAIN`. If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing, everyone gets a 403.

1. Zero Trust → Access → Applications → add a **self-hosted** app with paths `greendegree.org/admin/payments` and `greendegree.pages.dev/admin/payments` (Access matches everything under a path). Add a policy: Allow, Emails ending in `@greendegree.org`.
2. Copy the app's **Application Audience (AUD) tag** into `ACCESS_AUD`, and the team name (Zero Trust → Settings → Custom Pages, the part before `.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`. Set both for Production and Preview.

The page can't be viewed locally without a real Access token; `bun run test` covers the checks.

---

## Deployment

Cloudflare Pages builds and deploys automatically when `main` is updated. Build command: `bun run build`. Output directory: `dist`.

The Yoco payment routes (`functions/api/charge.js`, `functions/api/confirm.js`, `functions/api/yoco-webhook.js`) run as Cloudflare Pages Functions and deploy with the site.

---

## Contributing

All work happens in git worktrees — never directly on `main` or in the main working directory. See `CLAUDE.md` for the full branching workflow.
