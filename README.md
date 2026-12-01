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
| Product data | Airtable — fetched at build time, baked into static output |
| Image optimisation | Astro Image component (WebP, lazy loading) |
| Fonts | Fraunces (display) · Inter (UI) — self-hosted, variable |

No JS framework. No UI component library. Styling is a custom CSS design system (CSS custom properties) with Tailwind available but used sparingly.

---

## Pages

| Route | File | Purpose |
|---|---|---|
| `/` | `index.astro` | Landing — hero, product showcase, impact counters |
| `/our-story` | `our-story.astro` | Brand narrative and mission |
| `/articles` | `articles.astro` | Content hub |
| `/donate` | `donate.astro` | Donation form (Yoco payment integration) |
| `/shop` | `shop.astro` | Product listing (Airtable) |
| `/shop/[slug]` | `shop/[slug].astro` | Product detail (statically generated at build) |
| `/contact` | `contact.astro` | Contact form |
| `/coming-soon` | `coming-soon.astro` | Shop placeholder |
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
├── lib/yoco.js                     # Checkout API + webhook signature helpers
├── lib/payment-ledger.js           # Supabase payment_attempts ledger
├── supabase/migrations/            # SQL for the payment_attempts table
├── public/                   # Static assets (fonts, favicon, OG image, robots.txt)
├── src/
│   ├── assets/images/        # Product and page images
│   ├── config/
│   │   ├── brand.ts          # Brand constants (name, emails, social)
│   │   └── routes.ts         # Route definitions
│   ├── components/
│   │   └── ProductCard.astro # Reusable product tile
│   ├── layouts/
│   │   └── Layout.astro      # Global wrapper — nav, header, footer
│   ├── lib/
│   │   └── products.ts       # Airtable product fetching + mock fallback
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
| `SUPABASE_URL` | To record payment attempts | Project URL, `https://<ref>.supabase.co`. Server-side only |
| `SUPABASE_SERVICE_ROLE_KEY` | To record payment attempts | Service role key. Server-side only — never the anon or publishable key, and never in the browser |
| `PAYMENTS_TENANT_ID` | No (defaults to `greendegree`) | Merchant id stored on every attempt, so later clients can share the table |
| `AIRTABLE_API_KEY` | No (products fall back to mock data) | Airtable read token for the product catalogue |
| `AIRTABLE_BASE_ID` | No | Airtable base ID |
| `AIRTABLE_TABLE_NAME` | No (defaults to `Products`) | Airtable products table |

Set these in the Cloudflare Pages dashboard under Settings → Environment Variables — never commit them. The Pages Functions read them at request time. `YOCO_SECRET_KEY` must be the live secret key on production; a test key creates checkouts that reject real cards. If the Supabase variables are missing, donations still check out and nothing is written.

### Payment attempts

1. Create a project at [supabase.com](https://supabase.com).
2. In that project's SQL editor, run `supabase/migrations/20261201100000_create_payment_attempts.sql`.
3. Under Project Settings → API, copy the Project URL and the `service_role` secret. The anon key is not used.
4. In Cloudflare Pages → Settings → Environment variables, for Production (and Preview, if donations are tested there), set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Keep `YOCO_SECRET_KEY` as the live secret (`sk_live_…`). Add `YOCO_WEBHOOK_SECRET` after step 5. Leave the service role key out of the repo and out of any `PUBLIC_` variable.

Each donate click that reaches Yoco is one row in `payment_attempts`. `tenant_id` is `greendegree` unless `PAYMENTS_TENANT_ID` is set. `status` is `created`, `succeeded`, `failed`, `cancelled`, or `abandoned`. Row level security is on and there are no anon policies, so only the service role can read or write the table.

In the Supabase Table Editor, filter `status`. Or in the SQL editor:

```sql
select status, count(*) from payment_attempts
where tenant_id = 'greendegree' group by status;

select attempted_at, amount_cents, status, error_code, error_message, checkout_id
from payment_attempts
where tenant_id = 'greendegree' and status = 'failed'
order by attempted_at desc;
```

Rows stuck on `created` were left before payment. They become `abandoned` when Yoco sends `checkout.expired`.

Register one webhook in the Yoco app (there is a limit of five) for `https://greendegree.org/api/yoco-webhook`, subscribed to `payment.succeeded`, `payment.failed`, and `checkout.expired`. Put the returned `whsec_…` value in `YOCO_WEBHOOK_SECRET`. The donor's return to `/donate` also updates the row, but the webhook is what records a payment when the browser never comes back. The thank-you screen is only the Yoco redirect, not the record.

---

## Deployment

Cloudflare Pages builds and deploys automatically when `main` is updated. Build command: `bun run build`. Output directory: `dist`.

The Yoco payment routes (`functions/api/charge.js`, `functions/api/confirm.js`, `functions/api/yoco-webhook.js`) run as Cloudflare Pages Functions and deploy with the site.

---

## Contributing

All work happens in git worktrees — never directly on `main` or in the main working directory. See `CLAUDE.md` for the full branching workflow.
