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
| Product data | D1 (`products`, `product_images`, `orders`) — live, not baked at build |
| Product photos | Cloudflare R2 (`PRODUCT_IMAGES`) |
| Shop admin | Pages Functions, owner and maker roles |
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
| `/shop` | `shop.astro` | Live catalogue (available pieces, sold pieces for 14 days) |
| `/shop/:slug` | `shop/view.astro` + `functions/shop/[slug].js` | Piece, gallery, delivery, Yoco checkout |
| `/admin` | `admin.astro` | Owner and maker shop admin |
| `/contact` | `contact.astro` | Contact form |
| `/coming-soon` | `coming-soon.astro` | Shop placeholder |
| `/privacy` | `privacy.astro` | Privacy policy |
| `/terms` | `terms.astro` | Terms of service |
| `*` | `404.astro` | Not found |

---

## Project structure

```
greendegree/
├── functions/api/charge.js         # Donation checkout
├── functions/api/confirm.js        # Donor returned; verify the checkout
├── functions/api/yoco-webhook.js   # Signed Yoco webhook; also marks a shop piece sold
├── functions/api/shop/             # Catalogue, checkout, photos
├── functions/api/admin/            # Owner and maker admin, checked on every route
├── lib/delivery.js                 # Suburbs, zones, and fees
├── lib/shop.js                     # Reservation, sold window, payment rules
├── lib/permissions.js              # Owner and maker capabilities
├── migrations/                     # 0001 payment_attempts, 0002 shop
├── wrangler.toml                   # DB and PRODUCT_IMAGES bindings. No pages_build_output_dir.
├── public/                   # Static assets (fonts, favicon, OG image, robots.txt)
├── src/
│   ├── assets/images/        # Product and page images
│   ├── config/
│   │   ├── brand.ts          # Brand constants (name, emails, social)
│   │   └── routes.ts         # Route definitions
│   ├── components/
│   │   └── Rail.astro        # Shared content rail
│   ├── layouts/
│   │   └── Layout.astro      # Nav, footer, shared rail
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
| `YOCO_SECRET_KEY` | Yes (donate and shop) | Yoco **secret** key (`sk_live_…` in production). Not the public `pk_` key. |
| `YOCO_WEBHOOK_SECRET` | Yes | `whsec_…` for `POST /api/yoco-webhook` |
| `PAYMENTS_TENANT_ID` | No (defaults to `greendegree`) | Merchant id on payments, products, and orders |
| `ADMIN_PASSWORD` | Yes, for the owner | Full shop admin. At least 16 characters. |
| `MAKER_PASSWORD` | Yes, for the maker | This Friday's bike deliveries and collections only. At least 16 characters. Must differ from `ADMIN_PASSWORD`. The display name defaults to Maker unless `MAKER_NAME` is set. |
| `SESSION_SECRET` | Yes, for admin | Signs the admin cookie. At least 16 characters. Required. The owner password is not the signing key. |
| `SESSION_VERSION` | No | Defaults to `1`. Bump it (for example to `2`) to sign every admin out. |
| `SHOP_FROM_EMAIL` | No | From address once Email Sending is on. Defaults to `anne@greendegree.org`. |
| `SHOP_OWNER_EMAIL` | No | Paid-order notification. Defaults to `anne@greendegree.org`. |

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

---

## Deployment

Cloudflare Pages builds and deploys automatically when `main` is updated. Build command: `bun run build`. Output directory: `dist`.

The Yoco payment routes and the shop routes run as Cloudflare Pages Functions and deploy with the site.

---

## Shop setup

Do this for Production, and again for Preview if the preview shop should take payments.

1. **Migration.** `0001` is already applied. Apply the shop tables, then the review follow-up (refund flag, 30-day customer-detail cleanup, login and checkout rate limits):

   ```bash
   npx wrangler d1 execute greendegree --remote --file=migrations/0002_shop.sql
   npx wrangler d1 execute greendegree --remote --file=migrations/0003_shop_review.sql
   ```

   If `0002` from an earlier preview of this branch was already applied, skip that file and run `0003` only. `0003` rebuilds `orders` so a payment that arrives after the hold can be marked `refund_due`.

2. **Photos.** Create an R2 bucket named `greendegree-product-images`. In the Pages project → Settings → Bindings, add an R2 binding with variable name `PRODUCT_IMAGES`. The binding is also in `wrangler.toml`. Do not add `pages_build_output_dir` to that file.

3. **Passwords.** Set `SESSION_SECRET` (at least 16 characters; this signs the cookie), `ADMIN_PASSWORD` (owner: products, prices, payments, dispatch) and `MAKER_PASSWORD` (maker: this Friday's bike deliveries and Kalk Bay collections, plus mark delivered or collected). Both passwords are at least 16 characters, and they must not match. On `/admin`, leave the name blank for these two. Login locks for 15 minutes after 8 failures. To sign everyone out, set `SESSION_VERSION` to a new value such as `2`.

   Extra people can have a row in `admin_users`. The password is read from stdin so it is not stored in shell history, then stored as a PBKDF2 hash:

   ```bash
   printf '%s' 'a long password here' | node scripts/hash-admin-password.mjs 'Maker' maker
   ```

   Run the printed `INSERT` with `wrangler d1 execute`. Sign in with that name and password.

4. **Cloudflare Access.** Required, in front of the password. Create a self-hosted Access application for `greendegree.org/admin` and `greendegree.org/api/admin` (the paths `/admin*` and `/api/admin/*`), and allow the owner and the maker. The role check still runs on every admin API, so the maker password cannot open prices, payments, or product editing.

5. **Email.** Checkout does not wait on email. To send the customer confirmation, the owner notification, and the dispatched note, onboard `greendegree.org` on Cloudflare Email Sending and add a `send_email` binding named `EMAIL`. Set `SHOP_FROM_EMAIL` to an address on that domain. Until then the worker logs `email_not_configured` and the order still completes.

6. **Fees.** Edit `lib/delivery.js` to change suburbs or prices (collection in Kalk Bay is free, bike zones are R100 / R150 / R200, courier defaults to R150). The fee is recalculated on the server. A price sent by the browser is ignored.

7. **Yoco.** The shop uses the same webhook as donations (`https://greendegree.org/api/yoco-webhook`). A succeeded payment marks the piece sold once. A repeated webhook does not sell it again or send a second confirmation. Yoco's `expiresAt` cannot match the 15-minute hold: the API only accepts an expiry from 30 minutes to 70 days out, so checkout does not send one. If a card payment arrives after the hold and someone else has the piece, the order is marked `refund_due` and Anne is emailed when email is configured. A failed or cancelled payment releases the hold. Checkout allows 10 starts per address each 15 minutes.

Pending and cancelled orders drop the customer's name, email, phone, address, and note after 30 days. That cleanup runs when an order is started, when the orders list is opened, and from `POST /api/admin/retention`. Paid orders are kept.

`orders.kind = 'custom'` and the maker capabilities `custom.read` and `custom.update_status` are reserved for a later custom-bag request (fabrics, style, notes, photos, production status). That flow is not built. Quotes and payments stay off the maker role.

---

## Contributing

All work happens in git worktrees — never directly on `main` or in the main working directory. See `CLAUDE.md` for the full branching workflow.
