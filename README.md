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
├── functions/api/contact.js        # Contact form: spam checks, Turnstile, then FormSubmit
├── lib/contact.js                  # Contact validation, Turnstile verify, delivery
├── lib/yoco.js                     # Checkout API + webhook signature helpers
├── lib/payment-ledger.js           # D1 payment_attempts ledger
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

In the Yoco app, confirm `greendegree.org` is listed under Checkout → Verified Domains. Live keys stay locked until a domain is verified, and a live checkout has to be referred from that domain.

Register one webhook in the Yoco app (there is a limit of five) for `https://greendegree.org/api/yoco-webhook`, subscribed to `payment.succeeded`, `payment.failed`, and `checkout.expired`. Put the returned `whsec_…` value in `YOCO_WEBHOOK_SECRET`. The donor's return to `/donate` also updates the row, but the webhook is what records a payment when the browser never comes back. The thank-you screen is only the Yoco redirect, not the record.

### Contact form spam protection

The contact form posts to `/api/contact` (a Pages Function), not to FormSubmit directly. The function drops spam before anything reaches the inbox:

1. **Honeypot.** A hidden `website` field. If it is filled in, the function says "sent" and delivers nothing.
2. **Too fast.** A form filled in under 3 seconds is treated the same way.
3. **Field checks.** Required fields, length caps (name 100, email 254, message 5 000), a real-looking email, a known subject, no links in the name.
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
4. **Activate hello@ with FormSubmit (one time).** The first message sent through the new form makes FormSubmit email an "Activate form" link to `hello@greendegree.org`. Someone with access to that inbox must click it. Until then the visitor sees the "that didn't send" message with the email link, and the logs show `FormSubmit delivery failed: ... Activation`. Send a test message yourself right after deploying so this happens before a real visitor hits it.
5. **Check it.** Open `/contact`, send a test message, and confirm it arrives. In Pages → Functions → Real-time logs, a bad setup shows `Turnstile did not pass` or `FormSubmit delivery failed`.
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

---

## Deployment

Cloudflare Pages builds and deploys automatically when `main` is updated. Build command: `bun run build`. Output directory: `dist`.

The Yoco payment routes (`functions/api/charge.js`, `functions/api/confirm.js`, `functions/api/yoco-webhook.js`) and the contact route (`functions/api/contact.js`) run as Cloudflare Pages Functions and deploy with the site.

---

## Contributing

All work happens in git worktrees — never directly on `main` or in the main working directory. See `CLAUDE.md` for the full branching workflow.
