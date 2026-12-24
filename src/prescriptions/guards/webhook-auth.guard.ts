import {
  Injectable,
  Optional,
  CanActivate,
  ExecutionContext,
  Logger,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import * as crypto from 'crypto';
import type { Request } from 'express';

type WebhookRequest = Request & { rawBody?: Buffer };

export const WEBHOOK_PROVIDER_KEY = 'webhookProvider';

/**
 * Names the inbound webhook a route serves. The guard then checks the secret
 * `WEBHOOK_SECRET_<NAME>` for that route only, so a leaked secret opens one
 * webhook, not all of them. Names in use: MTN, HOSPITAL, MOCK, PHARMACY_FULFILLMENT.
 */
export const WebhookProvider = (name: string) =>
  SetMetadata(
    WEBHOOK_PROVIDER_KEY,
    name.toUpperCase().replace(/[^A-Z0-9]/g, '_'),
  );

/** Default replay window; override with WEBHOOK_REPLAY_WINDOW_SEC. */
const DEFAULT_REPLAY_WINDOW_SEC = 300;

@Injectable()
export class WebhookAuthGuard implements CanActivate {
  private readonly logger = new Logger(WebhookAuthGuard.name);
  private warnedShared = new Set<string>();

  constructor(
    private configService: ConfigService,
    @Optional() private reflector?: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<WebhookRequest>();
    const webhookSecret = this.resolveSecret(context);

    if (!webhookSecret) {
      throw new UnauthorizedException(
        'Webhook verification secret is not configured',
      );
    }

    // A timestamp header (when the sender provides one) bounds replays: it must
    // be recent, and in HMAC mode it is covered by the signature.
    const rawTimestamp = this.getSingleHeader(
      request.headers['x-webhook-timestamp'],
    );
    if (rawTimestamp !== undefined && !this.isFresh(rawTimestamp)) {
      throw new UnauthorizedException(
        'Invalid or missing webhook authorization credentials',
      );
    }

    // 1. Direct Secret Verification (Header: X-Webhook-Secret)
    const clientSecret = this.getSingleHeader(
      request.headers['x-webhook-secret'],
    );
    if (clientSecret && this.securelyMatches(clientSecret, webhookSecret)) {
      return true;
    }

    // 2. HMAC Signature Verification (Header: X-Signature), over the raw body,
    //    or over "<timestamp>.<raw body>" when X-Webhook-Timestamp is sent.
    const signature = this.getSingleHeader(request.headers['x-signature']);
    if (signature && request.rawBody && /^[a-f\d]{64}$/i.test(signature)) {
      const signed =
        rawTimestamp !== undefined
          ? Buffer.concat([Buffer.from(`${rawTimestamp}.`), request.rawBody])
          : request.rawBody;
      const computedSignature = crypto
        .createHmac('sha256', webhookSecret)
        .update(signed)
        .digest();
      const providedSignature = Buffer.from(signature, 'hex');

      if (
        providedSignature.length === computedSignature.length &&
        crypto.timingSafeEqual(providedSignature, computedSignature)
      ) {
        return true;
      }
    }

    throw new UnauthorizedException(
      'Invalid or missing webhook authorization credentials',
    );
  }

  /** Per-webhook secret first; the shared WEBHOOK_SECRET only as a fallback. */
  private resolveSecret(context: ExecutionContext): string | undefined {
    const name =
      typeof context.getHandler === 'function'
        ? this.reflector?.getAllAndOverride<string | undefined>(
            WEBHOOK_PROVIDER_KEY,
            [context.getHandler(), context.getClass()],
          )
        : undefined;
    if (name) {
      const own = this.configService.get<string>(`WEBHOOK_SECRET_${name}`);
      if (own) return own;
      const sharedAllowed =
        String(
          this.configService.get<string>('WEBHOOK_ALLOW_SHARED_SECRET') ??
            'true',
        ).toLowerCase() !== 'false';
      if (!sharedAllowed) return undefined;
      if (!this.warnedShared.has(name)) {
        this.warnedShared.add(name);
        this.logger.warn(
          `WEBHOOK_SECRET_${name} is not set; falling back to the shared WEBHOOK_SECRET`,
        );
      }
    }
    return this.configService.get<string>('WEBHOOK_SECRET') || undefined;
  }

  private isFresh(raw: string): boolean {
    if (!/^\d{9,13}$/.test(raw)) return false;
    const n = Number(raw);
    // Seconds (10 digits) or milliseconds (13 digits).
    const ms = raw.length >= 13 ? n : n * 1000;
    const windowSec =
      Number(this.configService.get<string>('WEBHOOK_REPLAY_WINDOW_SEC')) ||
      DEFAULT_REPLAY_WINDOW_SEC;
    return Math.abs(Date.now() - ms) <= windowSec * 1000;
  }

  private getSingleHeader(
    header: string | string[] | undefined,
  ): string | undefined {
    return typeof header === 'string' ? header : undefined;
  }

  private securelyMatches(value: string, expected: string): boolean {
    const valueBuffer = Buffer.from(value);
    const expectedBuffer = Buffer.from(expected);

    return (
      valueBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(valueBuffer, expectedBuffer)
    );
  }
}
