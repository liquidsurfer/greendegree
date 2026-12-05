# green°

green° is a Cape Town non-profit that upcycles kites, denim, and parachutes into bags. 100% of profits fund stationery for three primary schools.

**Site:** [greendegree.org](https://greendegree.org)

---

## Tech stack

| Layer | Choice |
|---|---|
| Framework | [Astro](https://astro.build) 7 (static output) |
| Styling | Tailwind CSS v4 (via Vite plugin) + custom CSS properties |
| Package manager | Bun |
| Hosting | Cloudflare Pages (auto-deploy on `main`) |
| Server code | Cloudflare Pages Functions (`functions/`) |
| Database | Cloudflare D1 (`payment_attempts` ledger) |
| Payments | Yoco Checkout (ZAR donations) |
| Fonts | Fraunces (display) · Inter (UI), self-hosted, variable |

No JS framework. No UI component library. Styling is a custom CSS design system (CSS custom properties) with Tailwind available but used sparingly.

---

## Pages

| Route | File | Purpose |
|---|---|---|
| `/` | `index.astro` | Landing: hero, process, impact, "shop coming soon" teaser |
| `/our-story` | `our-story.astro` | Brand narrative and mission |
| `/impact` | `impact.astro` | Impact numbers |
| `/articles` | `articles.astro` | Content hub |
| `/donate` | `donate.astro` | Donation form (Yoco) |
| `/contact` | `contact.astro` | Contact form |
| `/privacy` | `privacy.astro` | Privacy policy |
| `/terms` | `terms.astro` | Terms of service |
| `*` | `404.astro` | Not found |
| `/admin/payments` | `functions/admin/payments/` | Payments admin, behind Cloudflare Access ([docs/admin.md](docs/admin.md)) |

---

## Project structure

```
greendegree/
├── functions/
│   ├── api/
│   │   ├── charge.js          # Create a Yoco checkout and record the attempt
│   │   ├── confirm.js         # Donor returned; verify the checkout and update the row
│   │   ├── reference.js       # Short donation reference (GD-7K4M) for the pay step, all payment methods
│   │   ├── yoco-webhook.js    # Signed Yoco webhook; authoritative payment outcome
│   │   ├── donor.js           # Optional donor name and contact for an attempt
│   │   ├── device.js          # Coarse device note for an attempt
│   │   └── contact.js         # Contact form: spam checks, Turnstile, then Resend
│   └── admin/payments/        # Admin page, CSV export, recheck (behind Cloudflare Access)
├── lib/                       # Shared server code (Yoco, ledger, references, admin, contact, retention)
├── migrations/                # D1 SQL (payment_attempts, donation_references), 0001–0007
├── tests/                     # node --test suites (no network calls)
├── docs/                      # Operations docs (see Docs below)
├── public/                    # Static assets (fonts, favicon, OG image, robots.txt)
├── src/
│   ├── assets/images/         # Page images
│   ├── components/            # Shared Astro components
│   ├── config/
│   │   ├── brand.ts           # Brand constants (name, emails, social)
│   │   └── routes.ts          # Route definitions
│   ├── layouts/Layout.astro   # Global wrapper: nav, header, footer
│   ├── pages/                 # File-based routing (one file = one route)
│   └── styles/global.css      # Design system (CSS custom properties)
├── wrangler.toml              # D1 binding (DB) only; not the Pages source of truth
├── astro.config.mjs
└── package.json
```

---

## Local development

```bash
bun install
bun run dev       # http://localhost:4321 (pages only, no functions)
bun run build     # static output → dist/
bun run preview   # preview the build locally
bun run test      # function and lib tests, no network calls
```

To run the functions locally, build and serve `dist` with `npx wrangler pages dev dist` (see [docs/contact-form.md](docs/contact-form.md#local-testing)).

---

## Deployment

Cloudflare Pages builds and deploys automatically when `main` is updated. Build command: `bun run build`. Output directory: `dist`. Everything in `functions/` deploys with the site as Pages Functions.

`wrangler.toml` deliberately has no `pages_build_output_dir`: adding it would make the file replace the dashboard settings, including the secrets. Database migrations are applied by hand, before deploying code that needs them ([docs/payments.md](docs/payments.md#migrations)).

---

## Environment variables

Set in Cloudflare Pages → greendegree → Settings → Variables and Secrets, for Production and Preview. Never commit them.

| Variable | Purpose | Details |
|---|---|---|
| `YOCO_SECRET_KEY` | Yoco secret key for creating and checking checkouts | [payments](docs/payments.md#setup) |
| `YOCO_WEBHOOK_SECRET` | Verifies Yoco webhook signatures | [payments](docs/payments.md#yoco-webhook) |
| `PAYMENTS_TENANT_ID` | Optional tenant id on ledger rows (default `greendegree`) | [payments](docs/payments.md#setup) |
| `PUBLIC_TURNSTILE_SITE_KEY` | Turnstile site key, read at build time | [contact form](docs/contact-form.md#turnstile-setup-one-time) |
| `TURNSTILE_SECRET_KEY` | Turnstile secret key | [contact form](docs/contact-form.md#turnstile-setup-one-time) |
| `RESEND_API_KEY` | Resend sending key for contact-form email (type Secret) | [contact form](docs/contact-form.md#resend-setup) |
| `ACCESS_TEAM_DOMAIN` | Cloudflare Access team name for `/admin/payments` | [admin](docs/admin.md#access-setup) |
| `ACCESS_AUD` | Access application audience tag for `/admin/payments` | [admin](docs/admin.md#access-setup) |
| `ADMIN_EMAIL_DOMAIN` | Email domain allowed into `/admin/payments` (default `greendegree.org`) | [admin](docs/admin.md#access-setup) |

Binding: D1 database `greendegree` as `DB` (Settings → Functions → D1 database bindings).

---

## Docs

- [docs/payments.md](docs/payments.md): donations, the `payment_attempts` ledger, migrations, donor details and retention, Yoco webhook, expiry
- [docs/admin.md](docs/admin.md): `/admin/payments`, Cloudflare Access, donate-button health, recheck with Yoco, copy for Yoco
- [docs/contact-form.md](docs/contact-form.md): contact form spam protection, Turnstile, Resend delivery, failure logs
- [docs/yoco-behaviour.md](docs/yoco-behaviour.md): what the Yoco Checkout API docs say, which the ledger depends on

---

## Contributing

All work happens in git worktrees, never directly on `main` or in the main working directory. See [CLAUDE.md](CLAUDE.md) for the full branching workflow.
