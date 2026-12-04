# Contact form

> **Delivery is being replaced.** Messages are currently delivered through FormSubmit, which is rejecting our server with HTTP 429 (see [Known problem](#known-problem-formsubmit-429)). It will be replaced by Resend. The spam protection and Turnstile parts below stay; the [FormSubmit](#formsubmit-being-replaced) sections will go when the switch is made.

The form on `/contact` posts to `/api/contact` (`functions/api/contact.js`, a Pages Function), not to FormSubmit directly. Validation, Turnstile and delivery live in `lib/contact.js`. Recipients are set in one file, `lib/contact-recipients.js`.

## Spam protection

The function drops spam before anything reaches the inbox:

1. **Honeypot.** A hidden `website` field. If it is filled in, the function says "sent" and delivers nothing.
2. **Too fast.** A form filled in under 3 seconds is treated the same way.
3. **Field checks.** Required fields, length caps (name 100, email 254, subject 120, message 5 000), a real-looking email, no links in the name. The subject is free text: line breaks, control characters, zero-width and bidi-override characters are stripped and spaces collapsed, so it is safe to use as the email subject line.
4. **Light rate limit.** 5 well-formed messages per IP per 10 minutes (the visitor gets HTTP 429). This counter lives in one Worker instance's memory, so it is not shared between instances and resets often; treat it as a speed bump, not a limit. For a real limit, add a Cloudflare WAF rate limiting rule (Security → WAF → Rate limiting rules): request path equals `/api/contact`, method `POST`, counted per IP, action Block, with the lowest rate your plan allows.
5. **Cloudflare Turnstile.** An invisible check (it shows a click box only when Cloudflare is unsure). The function verifies the token with Cloudflare before sending, and rejects a token solved on a different hostname.
6. **Delivery.** The function forwards the message to FormSubmit, reply-to set to the sender. Recipients come from `lib/contact-recipients.js` (now: `hello@greendegree.org`, no copies). The page's email fallback link and the privacy page read the same file.

Without JavaScript the Turnstile check cannot run, so the page says so above the form and offers the email address. A no-JS post still reaches the function and comes back to `/contact` with the outcome shown.

If Turnstile or FormSubmit cannot be reached, the visitor sees "that didn't send", keeps their typed message, and gets a link that opens their email app with the message already filled in, addressed to hello@greendegree.org. Nothing is silently lost.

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
4. **Check it.** Open `/contact`, send a test message, and confirm it arrives. In Pages → Functions → Real-time logs, a bad setup shows `Contact: unavailable` with a `cause` (see [the table](#something-went-wrong-on-our-side)), or `Turnstile did not pass` when the check itself rejected the visitor.

## "Something went wrong on our side"

The page shows this whenever the answer is `unavailable`. Each time, the function logs one line, `Contact: unavailable`, with a `cause` saying which step failed. No secrets, email addresses or message text are logged.

| `cause` | What it means | Fix |
|---|---|---|
| `formsubmit_not_activated` | FormSubmit has not been activated for hello@ yet | Click the "Activate Form" link FormSubmit emailed to hello@ (see [Activation](#activation)) |
| `formsubmit_refused` | FormSubmit said no for another reason; `detail` has its HTTP status and message | Read `detail`. A wrong `FORMSUBMIT_TARGET` alias shows up here |
| `formsubmit_non_json` | FormSubmit sent back an HTML page (outage, block, rate limit, error page); `detail` has the HTTP status | Usually theirs; retry later. `http_429` is the [known problem](#known-problem-formsubmit-429) |
| `formsubmit_network` / `formsubmit_timeout` | FormSubmit could not be reached within 8 s | Usually theirs; retry later |
| `turnstile_invalid-input-secret` | `TURNSTILE_SECRET_KEY` is wrong (another widget's secret, or the site key pasted in) | Re-copy the secret key (setup step 2), redeploy |
| `turnstile_missing-input-secret` | The secret reached Cloudflare empty | Check the variable is set for this environment |
| `turnstile_internal-error`, `turnstile_http_<status>`, `turnstile_bad_json`, `turnstile_network`, `turnstile_timeout` | Cloudflare's check could not answer | Usually Cloudflare's side; retry later |
| `exception` | A bug or runtime fault in the function; `error` has the message | Code fix |

If the page shows the message but **no** `Contact:` line was logged, the function never ran or never answered: the visitor was offline, the request timed out, or `/api/contact` returned a non-JSON page (for example, Functions not deployed). The page logs `contact: unexpected response` or `contact: request failed` in the browser console in that case.

Not causes: a missing `TURNSTILE_SECRET_KEY` (the form still sends, logging a warning), a missing `FORMSUBMIT_TARGET` (messages go straight to hello@), and a site key without its secret, or a failed check (both give "We couldn't confirm this came from a person", not this message).

## FormSubmit (being replaced)

### Known problem: FormSubmit 429

FormSubmit answers our Cloudflare Worker with HTTP 429 (rate limited), so messages are not delivered. Visitors see "something went wrong" with the email fallback link, so nothing is lost, but the form itself does not deliver. In the logs this is `Contact: unavailable` with `detail` starting `http_429` (cause `formsubmit_non_json`, or `formsubmit_refused` if FormSubmit answers in JSON). This is FormSubmit limiting requests from Cloudflare Worker IPs, not our own rate limit (step 4 above). The planned fix is moving delivery to Resend.

### Activation

The first message sent to a new address makes FormSubmit email an "Activate form" link to that address (now `hello@greendegree.org`). Someone with access to that inbox must click it. Until then the visitor sees the "that didn't send" message with the email link, and the logs show `Contact: unavailable` with `cause: 'formsubmit_not_activated'`. Send a test message yourself right after deploying so this happens before a real visitor hits it.

### Alias (`FORMSUBMIT_TARGET`)

Optional. The old form exposed `formsubmit.co/anne@greendegree.org` in the page source, so spam bots can post to FormSubmit directly and skip this site (that old route still delivers to Anne). The current address, hello@, is never put in a form action. In the FormSubmit activation email for hello@ (or by asking FormSubmit for it), find the random alias string. Set it as `FORMSUBMIT_TARGET` (type **Secret**) for Production and Preview. If it is not set, or not a plain alias, messages go to `CONTACT_TO`. If spam keeps arriving after the Turnstile keys are set, it is coming through that direct route.

### Changing the destination

Edit `CONTACT_TO` (and `CONTACT_CC` to copy someone in) in `lib/contact-recipients.js`, then repeat [Activation](#activation) for the new address. If `FORMSUBMIT_TARGET` is set, replace it with the new address's alias; an old alias keeps sending to the old address. The site-wide email links in `src/config/brand.ts` (terms, privacy contact lines, footer) are separate and not changed by this.

## Local testing

`bun run dev` serves pages only, not functions. To try the whole form locally with Cloudflare's test keys (these never send real checks):

```bash
PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA bun run build
npx wrangler pages dev dist --binding TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
```

Use the secret `2x0000000000000000000000000000000AA` instead to see the "couldn't confirm" error. A successful local send **does** go to FormSubmit and the hello@ inbox. To test without emailing anyone, fill the hidden honeypot field in the browser console: `document.querySelector('[name=website]').value = 'x'`.

`bun run test` covers the function without any network calls (`tests/contact.test.js`).
