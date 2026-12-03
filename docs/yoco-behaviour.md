# Yoco Checkout API: behaviour the ledger depends on

Read from developer.yoco.com on 2026-12-03. Every claim links its page. "Not documented" means the docs don't say,
not that we checked against live behaviour. Short names for the pages:

- [create]: https://developer.yoco.com/api-reference/checkout-api/checkout/create-checkout
- [get]: https://developer.yoco.com/api-reference/checkout-api/checkout/get-checkout
- [accept]: https://developer.yoco.com/guides/online-payments/accepting-a-payment
- [expiring]: https://developer.yoco.com/guides/online-payments/expiring-a-checkout
- [listen]: https://developer.yoco.com/guides/online-payments/webhooks/listen-for-events
- [webhooks]: https://developer.yoco.com/guides/online-payments/webhooks
- [verify]: https://developer.yoco.com/guides/online-payments/webhooks/verifying-the-events
- [register]: https://developer.yoco.com/api-reference/checkout-api/webhooks/register-webhook
- [payment-event]: https://developer.yoco.com/api-reference/checkout-api/webhook-events/payment-notification
- [expired-event]: https://developer.yoco.com/api-reference/checkout-api/webhook-events/checkout-expired-notification
- [refund-event]: https://developer.yoco.com/api-reference/checkout-api/webhook-events/refund-notification-success-full
- [refund-failed-event]: https://developer.yoco.com/api-reference/checkout-api/webhook-events/refund-notification-failure-full
- [refunding]: https://developer.yoco.com/guides/online-payments/refunding-a-payment
- [refund-api]: https://developer.yoco.com/api-reference/checkout-api/checkout/refund-checkout
- [idempotency]: https://developer.yoco.com/docs/checkout-api/idempotency
- [testing]: https://developer.yoco.com/docs/checkout-api/testing
- [reconcile]: https://developer.yoco.com/guides/online-payments/reconciliation/reconciling-checkout-api-payments-with-daily-payouts

## Checkouts

- Status is one of `created`, `started`, `processing`, `completed`, `expired`. There is no `cancelled` or `failed`
  checkout status. [get] The docs don't define each value. Only `completed` means paid: the docs call
  `paymentId` "the ID of a successful payment" [get], and `checkout.expired` says a late payment makes the status
  `completed` [expired-event].
- `paymentId` can exist before success: on `checkout.expired` it is "present only if the customer started a
  payment". [expired-event] So a payment id alone is not proof of payment.
- Fetch one: `GET https://payments.yoco.com/api/checkouts/{id}` returns `status`, `amount`, `currency`,
  `paymentId`, `metadata`, `externalId`, `processingMode`, `expiresAt`. [get]
- Don't treat the `successUrl` redirect as proof. Confirm with the webhook. [accept]
- `Idempotency-Key` on POST: a retry with the same key returns the first response. Keys last 24 hours. [idempotency]
- Payments under R2.00 aren't accepted. Test payments don't show in the Yoco dashboard or sales report. [testing]

## Expiry

- `expiresAt` is optional, 30 minutes to 70 days ahead. [create]
- "From January 21, 2027, a checkout created without `expiresAt` expires 24 hours after it's created." [expiring]
  The docs don't say what happens before that date, so `functions/api/charge.js` sets `expiresAt` 60 minutes after
  the request (`CHECKOUT_EXPIRY_MS`), 30 minutes clear of the floor. An out-of-range value is a `400` and the
  donation fails, so don't lower it towards 30 minutes. [create]
- After expiry the donor sees an expired page and is then sent to `cancelUrl`. [expiring] So a cancel return can
  really be an expiry.
- A payment already in progress at expiry can still finish up to 30 minutes later. Then `payment.succeeded` arrives
  after `checkout.expired` and the status becomes `completed`. "Treat `payment.succeeded` as final." [expiring]

## Cancel, back, closed tab

- `cancelUrl` is "the URL to redirect customers to when the checkout is cancelled". [create] No cancel status and
  no cancel event exist [get] [register], so we only learn about a cancel from the redirect.
- Not documented: what Back or a closed tab does. With no event and no cancel status, nothing reaches us. The
  checkout stays as it was until it expires, if it expires (see Expiry).

## Webhook events

- A webhook gets `payment.succeeded`, `refund.succeeded` and `refund.failed` by default. `checkout.expired` comes only
  if it's listed in the webhook's `events`. Allowed values are exactly those four. [register] [listen]
- `payment.failed` is listed on the payment event page [payment-event], but you can't subscribe to it [register].
  Expect never to receive it.
- No chargeback or dispute event is documented anywhere in the Checkout API docs.
- Every event has `id`, `type`, `createdDate` and `payload`. [payment-event]
- Payment payload: `id` is the payment id. It also has `amount` (cents), `currency` (ZAR only), `mode` (`live` or
  `test`), `status`, `metadata` and `paymentMethodDetails`. [payment-event]
- Refund payload: `id` is the refund id. It has `amount`, `currency`, `mode`, `status`, `metadata` and optional
  `refundableAmount` ("the amount that can be refunded"). Failed refunds add `failureReason`. [refund-event]
  [refund-failed-event] Partial and full refunds use the same event types and the same payload.
- Matching to our checkout: payment and refund events carry it in `payload.metadata.checkoutId`. `checkout.expired`
  carries it in `payload.id`. [listen]
- Not documented: whether the `metadata` we set on the checkout (our `attemptId`) is copied into payment or refund
  `payload.metadata`. Only `checkout.expired` says it includes "the metadata you set". [expired-event] The code
  must not depend on it.
- The endpoint receives events "for all payments processed through the system", so filter by checkout id. [listen]
- The same endpoint serves live and test. Each event shows its mode. [listen] Each webhook registration has one
  mode and one secret. [register]

## Delivery

- Asynchronous, with no guaranteed delivery time. Retries and outages can delay events. [webhooks]
- Anything other than 2xx is retried: immediately, then after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h and 10 h, then
  never again (about 28 h in total). If nothing succeeds for 5 days, the webhook is turned off. [listen]
- Reply within 15 seconds. [listen]
- Ordering: not documented. Because of retries [webhooks], assume events can arrive in any order.
- Duplicates: for `checkout.expired`, the event `id` "is the same on every delivery … use it to skip duplicates".
  [expired-event] For other events this isn't stated. Treat every event as possibly delivered more than once.
- Signature (Standard Webhooks): HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{raw body}`, keyed with the
  base64-decoded part of `whsec_…` after the prefix, then base64. `webhook-signature` holds a list of signatures
  separated by spaces, such as `v1,<sig>`. Compare in constant time. [verify]
- Timestamp: accept up to 3 minutes of difference. Each retry is signed again with a new timestamp. [verify]

## Refund event payload: what is and isn't stated

Checked again on 2026-12-03 against all four refund event pages ([refund-event], [refund-failed-event],
…/refund-notification-success-partial, …/refund-notification-failure-partial) and [refund-api].

- Stated: `payload.id` is "the unique identifier for the object in the payload", which is the refund. `payload.amount`
  is "The amount in cents". `payload.refundableAmount` (optional) is "The amount that can be refunded in cents".
  `payload.metadata` carries `checkoutId` [listen]. Full and partial refunds use the same event types and schema.
- **Not stated**: whether `payload.amount` is this refund's amount or the original payment total, and whether
  `refundableAmount` is measured before or after this refund. None of the refund event pages has an example payload.
- The refund API's only example shows `refundId: "rfd_abc123"` for a request of `amount: 10000` [refund-api]. That
  suggests refund ids start with `rfd_`. It's an example, not a format guarantee.
- What the ledger does: it treats `amount` as this refund's amount, keeps one row per refund id, and caps the total
  at the payment amount (`MIN(amount_cents, SUM(...))`). It stores `refundableAmount` beside each refund and logs
  both numbers (`payments_refund_recorded`), so the first real refund can be checked against the Yoco dashboard.

## Refunds and fees

- Refund: `POST /api/checkouts/{id}/refund`, with an optional `amount` for a partial refund. Live checkouts only.
  The API answers `202` or `pending`, and the outcome arrives as `refund.succeeded` or `refund.failed`.
  [refunding] [refund-api]
- Fees: not in any Checkout API response or webhook payload we found. Payout exports list each payment's checkout
  id under "Online Reference". The export includes payments that were paid out, and refunds that were subtracted.
  [reconcile]
