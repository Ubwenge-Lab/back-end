import { Test, TestingModule } from '@nestjs/testing';
import { WebhookAuthGuard } from './webhook-auth.guard';
import { ConfigService } from '@nestjs/config';
import { UnauthorizedException, ExecutionContext } from '@nestjs/common';
import * as crypto from 'crypto';

describe('WebhookAuthGuard', () => {
  let guard: WebhookAuthGuard;
  let configServiceMock: jest.Mocked<ConfigService>;

  const SECRET = 'test-webhook-secret-key';

  const mockExecutionContext = (
    headers: Record<string, string>,
    body: Record<string, string> = {},
    rawBody = Buffer.from(JSON.stringify(body)),
  ): ExecutionContext => {
    return {
      switchToHttp: () => ({
        getRequest: () => ({
          headers,
          body,
          rawBody,
        }),
      }),
    } as unknown as ExecutionContext;
  };

  beforeEach(async () => {
    configServiceMock = {
      get: jest.fn().mockReturnValue(SECRET),
    } as unknown as jest.Mocked<ConfigService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookAuthGuard,
        { provide: ConfigService, useValue: configServiceMock },
      ],
    }).compile();

    guard = module.get<WebhookAuthGuard>(WebhookAuthGuard);
  });

  it('should grant access when valid x-webhook-secret header is provided', () => {
    const context = mockExecutionContext({ 'x-webhook-secret': SECRET });
    expect(guard.canActivate(context)).toBe(true);
  });

  it('should grant access when valid HMAC x-signature header is provided', () => {
    const body = { prescriptionId: 'p-1', status: 'FULFILLED' };
    const signature = crypto
      .createHmac('sha256', SECRET)
      .update(JSON.stringify(body))
      .digest('hex');

    const context = mockExecutionContext({ 'x-signature': signature }, body);
    expect(guard.canActivate(context)).toBe(true);
  });

  it('should throw UnauthorizedException when secret is missing or incorrect', () => {
    const context = mockExecutionContext({
      'x-webhook-secret': 'invalid-secret',
    });
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('should reject malformed HMAC signatures instead of throwing RangeError', () => {
    const context = mockExecutionContext({ 'x-signature': 'bad' });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('should verify the exact raw request body', () => {
    const body = { prescriptionId: 'p-1', status: 'FULFILLED' };
    const differentlyFormattedBody = Buffer.from(
      '{\n  "prescriptionId": "p-1",\n  "status": "FULFILLED"\n}',
    );
    const signature = crypto
      .createHmac('sha256', SECRET)
      .update(differentlyFormattedBody)
      .digest('hex');
    const context = mockExecutionContext(
      { 'x-signature': signature },
      body,
      differentlyFormattedBody,
    );

    expect(guard.canActivate(context)).toBe(true);
  });

  it('should throw UnauthorizedException when WEBHOOK_SECRET config is not set', () => {
    configServiceMock.get.mockReturnValue(undefined);
    const context = mockExecutionContext({ 'x-webhook-secret': SECRET });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });
});

describe('WebhookAuthGuard per-provider secrets and replay window', () => {
  // Random per run: nothing here is a real credential.
  const rnd = () => crypto.randomBytes(12).toString('hex');
  const HOSP = rnd();
  const MTNS = rnd();
  const SHARED = rnd();

  const ctx = (
    headers: Record<string, string>,
    rawBody = Buffer.from('{"a":1}'),
  ) =>
    ({
      getHandler: () => 'h',
      getClass: () => 'c',
      switchToHttp: () => ({ getRequest: () => ({ headers, rawBody }) }),
    }) as unknown as ExecutionContext;

  const make = (env: Record<string, string>, provider?: string) => {
    const cfg = { get: (k: string) => env[k] } as unknown as ConfigService;
    const reflector = { getAllAndOverride: () => provider } as any;
    return new WebhookAuthGuard(cfg, reflector);
  };
  const sign = (secret: string, payload: Buffer) =>
    crypto.createHmac('sha256', secret).update(payload).digest('hex');

  it("a provider's own secret opens its webhook and the other provider's does not", () => {
    const env = {
      WEBHOOK_SECRET_HOSPITAL: HOSP,
      WEBHOOK_SECRET_MTN: MTNS,
    };
    const guard = make(env, 'HOSPITAL');
    expect(
      guard.canActivate(
        ctx({ 'x-webhook-secret': env.WEBHOOK_SECRET_HOSPITAL }),
      ),
    ).toBe(true);
    expect(() =>
      guard.canActivate(ctx({ 'x-webhook-secret': env.WEBHOOK_SECRET_MTN })),
    ).toThrow(UnauthorizedException);
  });

  it('the shared secret still works as a fallback, and not when fallback is switched off', () => {
    const shared = { WEBHOOK_SECRET: SHARED };
    expect(
      make(shared, 'MTN').canActivate(
        ctx({ 'x-webhook-secret': shared.WEBHOOK_SECRET }),
      ),
    ).toBe(true);
    const off = { ...shared, WEBHOOK_ALLOW_SHARED_SECRET: 'false' };
    expect(() =>
      make(off, 'MTN').canActivate(
        ctx({ 'x-webhook-secret': shared.WEBHOOK_SECRET }),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('a per-provider secret set means the shared one no longer opens that webhook', () => {
    const env = {
      WEBHOOK_SECRET: SHARED,
      WEBHOOK_SECRET_MTN: MTNS,
    };
    expect(() =>
      make(env, 'MTN').canActivate(
        ctx({ 'x-webhook-secret': env.WEBHOOK_SECRET }),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('no secret configured at all fails closed', () => {
    expect(() =>
      make({}, 'MTN').canActivate(ctx({ 'x-webhook-secret': 'x' })),
    ).toThrow(UnauthorizedException);
  });

  it('timestamped HMAC: fresh passes, stale and tampered fail, timestamp is covered by the signature', () => {
    const secret = HOSP;
    const guard = make({ WEBHOOK_SECRET_HOSPITAL: secret }, 'HOSPITAL');
    const body = Buffer.from('{"a":1}');
    const now = String(Math.floor(Date.now() / 1000));
    const good = sign(secret, Buffer.concat([Buffer.from(`${now}.`), body]));
    expect(
      guard.canActivate(
        ctx({ 'x-webhook-timestamp': now, 'x-signature': good }, body),
      ),
    ).toBe(true);

    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const oldSig = sign(secret, Buffer.concat([Buffer.from(`${old}.`), body]));
    expect(() =>
      guard.canActivate(
        ctx({ 'x-webhook-timestamp': old, 'x-signature': oldSig }, body),
      ),
    ).toThrow(UnauthorizedException);

    // A signature made for another timestamp does not verify.
    const other = String(Number(now) + 1);
    expect(() =>
      guard.canActivate(
        ctx({ 'x-webhook-timestamp': other, 'x-signature': good }, body),
      ),
    ).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(
        ctx({ 'x-webhook-timestamp': 'abc', 'x-signature': good }, body),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('a stale timestamp also blocks the direct-secret mode', () => {
    const secret = HOSP;
    const guard = make({ WEBHOOK_SECRET_HOSPITAL: secret }, 'HOSPITAL');
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    expect(() =>
      guard.canActivate(
        ctx({ 'x-webhook-secret': secret, 'x-webhook-timestamp': old }),
      ),
    ).toThrow(UnauthorizedException);
  });
});
