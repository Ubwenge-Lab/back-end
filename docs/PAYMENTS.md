# Payments: online-payment kill switch

The owner decided the pilot is **cash only**. The back-end now has one switch for online payments.

## The switch

| Variable | Default | Effect |
|---|---|---|
| `ONLINE_PAYMENTS_ENABLED` | `false` | `true` or `1` allows starting online payments (MTN MoMo, Airtel Money, card via Flutterwave). Anything else, or unset, means cash only. |

Read at request time. Changing it needs a restart/redeploy like any env var.

## When it is off

These refuse with **HTTP 422**, `code: "ONLINE_PAYMENTS_DISABLED"`, a plain-English message and the usual `correlationId` in the body (global exception filter). No payment row is created and no provider is called:

- `POST /payments/initiate` when the order's method is `MTN_MOMO`, `AIRTEL_MONEY` or `CARD`.
- `POST /payments/checkout` with an online method (checked first, so no order is created either).
- `POST /payments/checkout-session` (hospital invoice) with an online method.

Unchanged: cash and insurance orders and appointments, `POST /payments/record` (counter payments), receipts, status reads.

**Webhooks still verify and acknowledge** (`/payments/webhook/mtn`, `/webhook/hospital`, `/webhook/mock-callback`). They only settle a payment that already exists, so a late callback for an earlier payment is not lost, and they never create a payment.

Not gated on purpose: order creation with an online method (it only records the choice; the payment cannot then be started), and `processRefund` (dead code, no caller; refunds of earlier payments are not initiations).

## Visibility

`GET /system-admin/setup-check` returns `flags.onlinePaymentsEnabled`. There is no public config endpoint today, so the web and mobile apps keep their own flag (`NEXT_PUBLIC_ENABLE_ONLINE_PAYMENTS` on web) and should treat a 422 `ONLINE_PAYMENTS_DISABLED` as "online payment unavailable, use cash".

## Boot guard

The four Flutterwave variables (`FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_PUBLIC_KEY`, `FLUTTERWAVE_ENCRYPTION_KEY`, `FLUTTERWAVE_TEST_MODE`) are required in production **only** when `ONLINE_PAYMENTS_ENABLED=true`. With the switch off (cash only) they are optional and may be absent: the app boots, the provider adapter logs nothing about missing keys, and no online method can reach it (initiation answers 422). With the switch on in production the app refuses to boot unless all four are set and valid (real-looking keys, explicit `FLUTTERWAVE_TEST_MODE`, mode matching key type). Messages name variables, never values.
