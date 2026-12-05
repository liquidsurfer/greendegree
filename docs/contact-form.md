# Contact form

The form on `/contact` posts to `/api/contact` (`functions/api/contact.js`, a Pages Function). Validation, Turnstile and delivery live in `lib/contact.js`. Sender and recipients are set in one file, `lib/contact-recipients.js`. Mail goes out through [Resend](https://resend.com).

## How a message is handled

The function drops spam before anything reaches the inbox:

1. **Honeypot.** A hidden `website` field. If it is filled in, the function says "sent" and delivers nothing.
2. **Too fast.** A form filled in under 3 seconds is treated the same way.
3. **Field checks.** Required fields, length caps (name 100, email 254, subject 120, message 5 000), a real-looking email, no links in the name. The subject is free text: line breaks, control characters, zero-width and bidi-override characters are stripped and spaces collapsed, so it is safe to use as the email subject line.
4. **Light rate limit.** 5 well-formed messages per IP per 10 minutes. This counter lives in one Worker instance's memory, so it is not shared between instances and resets often; treat it as a speed bump, not a limit. For a real limit, add a Cloudflare WAF rate limiting rule (Security → WAF → Rate limiting rules): request path equals `/api/contact`, method `POST`, counted per IP, action Block, with the lowest rate your plan allows.
5. **Cloudflare Turnstile.** An invisible check (it shows a click box only when Cloudflare is unsure). The function verifies the token with Cloudflare before sending, and rejects a token solved on a different hostname.
6. **Delivery.** A plain-text email through the Resend API:
   - From `greendegree website <contact@mail.greendegree.org>` (`CONTACT_FROM`)
   - To `hello@greendegree.org` (`CONTACT_TO`), no copies (`CONTACT_CC`)
   - Reply-to the visitor **and** `hello@greendegree.org`, so a plain Reply in the inbox answers the visitor and copies the group (Anne and Cheryl both see it). If the visitor wrote from hello@ itself, it is listed once.
   - The email's "Reply to <name>" button opens a reply to the visitor with hello@ in cc (fixed, from `CONTACT_TO`; nothing the visitor types can add or change a recipient), the subject `Re: …` and their message quoted.
   - Subject `[greendegree.org] ` plus the visitor's subject

   Each send carries a random `Idempotency-Key`. After a network error or a Resend 5xx it is retried once with the same key, so at most one email goes out. A timeout (8 s) is not retried.

The page's email fallback link and the privacy page read the same recipients file.

Without JavaScript the Turnstile check cannot run, so the page says so above the form and offers the email address. A no-JS post still reaches the function and comes back to `/contact` with the outcome shown.

If Turnstile or Resend cannot be reached, the visitor sees "that didn't send", keeps their typed message, and gets a link that opens their email app with the message already filled in, addressed to hello@greendegree.org. Nothing is silently lost.

Until `TURNSTILE_SECRET_KEY` is set, the function skips step 5 and logs `TURNSTILE_SECRET_KEY is not set` plus `message sent WITHOUT Turnstile verification` for each message, so the form keeps working while setup is half done. **Set both Turnstile keys together.** A site key without the secret does nothing; a secret without the site key blocks every message (visitors are shown the email fallback).

## Turnstile setup (one time)

1. **Create the widget.** Cloudflare dashboard → Turnstile → Add widget.
   - Name: `greendegree contact`
   - Hostnames: `greendegree.org` and `greendegree.pages.dev` (the second covers preview deployments; use the project's real `*.pages.dev` name if different)
   - Widget mode: **Managed**
   - Copy the **Site key** and the **Secret key**.
2. **Add the keys to Pages.** Workers & Pages → greendegree → Settings → Variables and Secrets. For **Production** and **Preview**:
   - `PUBLIC_TURNSTILE_SITE_KEY` = the site key, type **Text**
   - `TURNSTILE_SECRET_KEY` = the secret key, type **Secret** (Encrypt)
3. **Redeploy.** The site key is baked into the page at build time. Deployments → latest → Retry deployment (or merge the next change).

## Resend setup

- **Sending domain.** `mail.greendegree.org` is verified in Resend (region Ireland, open and click tracking off). It must stay verified, and `CONTACT_FROM` must stay on it, or Resend refuses with 403.
- **API key.** `RESEND_API_KEY` in Pages → Settings → Variables and Secrets, type **Secret**, for **Production** and **Preview**. Use a sending-only key. Never commit it.
- **Inbox.** `hello@greendegree.org` is a Google Group. It must allow posts from outside the organisation, or Resend's mail is bounced.
- **Old FormSubmit route.** The old form exposed `formsubmit.co/anne@greendegree.org`, and that link may still deliver to Anne (spam bots can post to it directly). The site no longer uses it. Anne should disable it in FormSubmit.

**Check it.** Open `/contact`, send a test message, and confirm it arrives at hello@.

**Changing the destination.** Edit `CONTACT_TO` (and `CONTACT_CC` to copy someone in) in `lib/contact-recipients.js`. Replies cc `CONTACT_TO` too, so it should stay a shared inbox. The site-wide email links in `src/config/brand.ts` (terms, privacy contact lines, footer) are separate and not changed by this.

## "Something went wrong on our side"

The page shows this whenever the answer is `unavailable`. Each time, the function logs one line, `Contact: unavailable`, with a `cause` saying which step failed. No secrets, email addresses or message text are logged.

To read the logs: Workers & Pages → greendegree → Functions → Real-time logs (Begin log stream), then send a message. A failed check by the visitor shows `Turnstile did not pass` instead.

| `cause` | What it means | Fix |
|---|---|---|
| `resend_no_key` | `RESEND_API_KEY` is not set for this environment | Add it ([Resend setup](#resend-setup)), redeploy |
| `resend_http_401`, `resend_http_403` | Key wrong or revoked, or the sending domain is not verified; `detail` has Resend's error name | Check the key and that `mail.greendegree.org` is verified in Resend |
| `resend_http_422` | Resend rejected a field; `detail` has its error name | Code fix, or a sender/recipient setting changed |
| `resend_http_429` | Resend's own rate limit or daily quota | Wait, or check the Resend plan |
| `resend_http_5xx`, `resend_network`, `resend_timeout` | Resend could not answer (already retried once, except timeouts) | Usually theirs; retry later |
| `turnstile_invalid-input-secret` | `TURNSTILE_SECRET_KEY` is wrong (another widget's secret, or the site key pasted in) | Re-copy the secret key ([setup](#turnstile-setup-one-time) step 2), redeploy |
| `turnstile_missing-input-secret` | The secret reached Cloudflare empty | Check the variable is set for this environment |
| `turnstile_internal-error`, `turnstile_http_<status>`, `turnstile_bad_json`, `turnstile_network`, `turnstile_timeout` | Cloudflare's check could not answer | Usually Cloudflare's side; retry later |
| `exception` | A bug or runtime fault in the function; `error` has the message | Code fix |

If the page shows the message but **no** `Contact:` line was logged, the function never ran or never answered: the visitor was offline, the request timed out, or `/api/contact` returned a non-JSON page (for example, Functions not deployed). The page logs `contact: unexpected response` or `contact: request failed` in the browser console in that case.

Not causes: a missing `TURNSTILE_SECRET_KEY` (the form still sends, logging a warning), a site key without its secret, or a failed check (both give "We couldn't confirm this came from a person", not this message).

## Local testing

`bun run dev` serves pages only, not functions. To try the whole form locally with Cloudflare's test keys (these never send real checks):

```bash
PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA bun run build
npx wrangler pages dev dist --binding TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
```

Use the secret `2x0000000000000000000000000000000AA` instead to see the "couldn't confirm" error. Without `RESEND_API_KEY` a local send ends at "that didn't send" (`resend_no_key`); with a real key it **does** email the hello@ inbox. To test without emailing anyone, fill the hidden honeypot field in the browser console: `document.querySelector('[name=website]').value = 'x'`.

`bun run test` covers the function without any network calls (`tests/contact.test.js`).
