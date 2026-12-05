# Payments admin (`/admin/payments`)

A summary of the `payment_attempts` ledger for Anne and Cheryl: donate-button health, totals by status, succeeded payments by month (SAST), the latest 200 attempts, and a CSV export at `/admin/payments/export`. Test-mode rows are left out of the totals and health.

Code: `functions/admin/payments/` (`_middleware.js` checks access; `index.js` the page; `export.js` the CSV; `recheck.js` the recheck button) and `lib/payment-admin.js`, `lib/payment-recheck.js`, `lib/cf-access.js`. For the ledger itself, see [payments.md](payments.md).

The page needs migrations `0001` to `0003`; recheck needs `0004`, and the device note in "copy for Yoco" needs `0005` ([payments.md](payments.md#migrations)). Loading the page or the export also runs the [donor details cleanup](payments.md#retention-automatic) first.

## Access setup

Every request must carry a Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`). The function checks its RS256 signature against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, plus `iss`, `aud` (= `ACCESS_AUD`), `exp` and `nbf`, then requires the token's email to be at `ADMIN_EMAIL_DOMAIN`. If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing, everyone gets a 403.

| Variable | Value |
|---|---|
| `ACCESS_TEAM_DOMAIN` | Cloudflare Access team name, e.g. `greendegree` or `greendegree.cloudflareaccess.com`. Plain variable, not a secret |
| `ACCESS_AUD` | Application Audience (AUD) tag of the Access app that covers `/admin/payments*`. Plain variable, not a secret |
| `ADMIN_EMAIL_DOMAIN` | Optional, defaults to `greendegree.org`. Only Access users with an email at exactly this domain can open the page |

1. Zero Trust → Access → Applications → add a **self-hosted** app with paths `greendegree.org/admin/payments` and `greendegree.pages.dev/admin/payments` (Access matches everything under a path). Add a policy: Allow, Emails ending in `@greendegree.org`.
2. Copy the app's **Application Audience (AUD) tag** into `ACCESS_AUD`, and the team name (Zero Trust → Settings → Custom Pages, the part before `.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`. Set both for Production and Preview in Pages → Settings → Variables and Secrets.

The page can't be viewed locally without a real Access token; `bun run test` covers the checks.

## Donate-button health

Rules run top to bottom; the first match wins. Test-mode rows are ignored. The same table is in `lib/payment-admin.js` (`HEALTH_RULES`) and on the page under "how this is decided".

| Verdict | Rule |
|---|---|
| check | The last 3 attempts all failed, however long ago |
| working | At least 1 donation succeeded in the last 24 hours |
| check | At least 1 attempt failed in the last 24 hours and none succeeded |
| check | At least 2 donors reached the card step in the last 24 hours (Yoco status `started` or `processing`) and none succeeded |
| quiet | Anything else: no attempts, or only open, cancelled or abandoned ones |

In the ledger, a row whose Yoco status is `started` or `processing` and that hasn't succeeded is marked "reached card entry".

## Recheck with Yoco

A donor who closes the tab sends nothing, and a missed webhook leaves the row on `created`. "Recheck with Yoco" asks Yoco directly (`GET /api/checkouts/{id}`, the same call confirm makes) about live rows that are still `created`, have a checkout id, and were opened more than 15 minutes ago. Only Yoco's API answer counts:

| Yoco says | Row becomes |
|---|---|
| `completed` (amount matches what we charged) | `succeeded` |
| `expired` | `abandoned` |
| `started` / `processing` | stays `created`; Yoco status recorded, so it shows "reached card entry" |
| `created`, 404, not our checkout, test mode, anything else | unchanged |

It never touches a row that has succeeded, never touches test rows, and only writes if the row hasn't changed since it was read, so a donor's return or a webhook arriving at the same moment always wins. Each change adds a history line such as `recheck created started`. "via" (`last_source`) is left as it was.

It runs two ways: the **recheck with yoco** button on the page, and automatically in the background when the page loads, at most once every 5 minutes. Each run asks about at most 20 rows (the ones never asked first), waits at most 5 seconds per answer, and stops early if Yoco stops answering. The page never waits for it and still loads if Yoco is down; the line under "ledger" says when it last ran and what it found. Needs migration `0004`. Code: `lib/payment-recheck.js`.

## Copy for Yoco

Each ledger row has a **copy** button (the "for yoco" column). It copies plain text to paste to Yoco support: our attempt id, Yoco checkout and payment ids, amount, both statuses, times (SAST and UTC), errors, when it was last rechecked, the donor's device (e.g. "iPhone, iOS 18, Safari", from migration `0005`; see [device note](payments.md#device-note)) and the newest history lines. The donor's name and contact are left out unless "include donor details" above the ledger is ticked.

It is the page's only script, allowed by its sha256 in the page's CSP (`PACK_SCRIPT` in `lib/payment-admin.js`); the tests fail and print the new hash if it changes.
