// Online-payment kill switch. Cash-only is the owner's decision: with
// ONLINE_PAYMENTS_ENABLED unset/false, nothing may START an online payment
// (mobile money, card, Flutterwave). Existing payments can still be settled by
// provider callbacks, so late webhooks are never lost.

import { HttpException, HttpStatus } from '@nestjs/common';

export const ONLINE_PAYMENT_METHODS = ['MTN_MOMO', 'AIRTEL_MONEY', 'CARD'];

/** Provider variables that must be present before the switch may be on in production (names only). */
export const ONLINE_PAYMENT_REQUIRED_ENV = [
  'FLUTTERWAVE_SECRET_KEY',
  'FLUTTERWAVE_PUBLIC_KEY',
  'FLUTTERWAVE_ENCRYPTION_KEY',
  'FLUTTERWAVE_TEST_MODE',
];

export function onlinePaymentsEnabled(
  env: Record<string, unknown> = process.env,
): boolean {
  const v = env.ONLINE_PAYMENTS_ENABLED;
  if (typeof v !== 'string') return false;
  const s = v.trim().toLowerCase();
  return s === 'true' || s === '1';
}

export function isOnlinePaymentMethod(method: unknown): boolean {
  return typeof method === 'string' && ONLINE_PAYMENT_METHODS.includes(method);
}

export class OnlinePaymentsDisabledException extends HttpException {
  constructor() {
    super(
      {
        statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
        code: 'ONLINE_PAYMENTS_DISABLED',
        message:
          'Online payment is not available right now. Please choose cash and pay in person at pickup or delivery.',
      },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** Throws ONLINE_PAYMENTS_DISABLED (422) when the method is online and the switch is off. */
export function assertOnlinePaymentAllowed(
  method: unknown,
  env: Record<string, unknown> = process.env,
): void {
  if (isOnlinePaymentMethod(method) && !onlinePaymentsEnabled(env)) {
    throw new OnlinePaymentsDisabledException();
  }
}
