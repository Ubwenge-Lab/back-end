import * as winston from 'winston';
import { Writable } from 'stream';
import { redactDeep, redactString, pathOnly, isSensitiveKey, REDACTED } from './redact';
import { redactFormat } from '../logger/logger.module';

describe('redactDeep', () => {
  it('redacts sensitive keys case-insensitively and nested', () => {
    const out = redactDeep({
      email: 'a@b.rw',
      Password: 'hunter2',
      user: { refresh_token: 'r', Access_Token: 'a', profile: { PHONE: '+250788000000', nationalId: '1199080000000000' } },
      list: [{ otp: '123456' }, { resetCode: '654321' }, { code: '111111' }],
      payment: { cardNumber: '4111111111111111', cvv: '123', amount: 5000 },
      headers: { Authorization: 'Bearer abc', Cookie: 'sid=1', 'x-request-id': 'req-1' },
    }) as any;
    expect(out.email).toBe('a@b.rw');
    expect(out.Password).toBe(REDACTED);
    expect(out.user.refresh_token).toBe(REDACTED);
    expect(out.user.Access_Token).toBe(REDACTED);
    expect(out.user.profile.PHONE).toBe(REDACTED);
    expect(out.user.profile.nationalId).toBe(REDACTED);
    expect(out.list[0].otp).toBe(REDACTED);
    expect(out.list[1].resetCode).toBe(REDACTED);
    expect(out.list[2].code).toBe(REDACTED);
    expect(out.payment.cardNumber).toBe(REDACTED);
    expect(out.payment.cvv).toBe(REDACTED);
    expect(out.payment.amount).toBe(5000);
    expect(out.headers.Authorization).toBe(REDACTED);
    expect(out.headers.Cookie).toBe(REDACTED);
    expect(out.headers['x-request-id']).toBe('req-1');
  });

  it('does not mutate the input and survives cycles', () => {
    const a: any = { password: 'p', name: 'n' };
    a.self = a;
    const out = redactDeep(a) as any;
    expect(a.password).toBe('p');
    expect(out.password).toBe(REDACTED);
    expect(out.self).toBe('[CIRCULAR]');
  });

  it('isSensitiveKey catches fragments', () => {
    expect(isSensitiveKey('webhookSecretValue')).toBe(true);
    expect(isSensitiveKey('x-api-key')).toBe(true);
    expect(isSensitiveKey('orderNumber')).toBe(false);
  });
});

describe('redactString / pathOnly', () => {
  it('scrubs bearer tokens and JWTs from free text', () => {
    const jwt = 'eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl';
    expect(redactString(`failed with Bearer ${jwt} ok`)).not.toContain('eyJ');
    expect(redactString(`token ${jwt}`)).not.toContain(jwt);
  });
  it('strips query strings from URLs', () => {
    expect(pathOnly('/api/patients?phone=%2B250788000000')).toBe('/api/patients');
  });
});

describe('winston redactFormat', () => {
  it('redacts object messages, metadata and bearer text in the final log line', () => {
    const lines: string[] = [];
    const logger = winston.createLogger({
      format: winston.format.combine(redactFormat(), winston.format.json()),
      transports: [
        new winston.transports.Stream({
          stream: new Writable({
            write(chunk, _enc, cb) {
              lines.push(String(chunk));
              cb();
            },
          }),
        }),
      ],
    });
    logger.info({ message: { body: { password: 'hunter2', Phone: '0788000000' } } } as any);
    logger.info('call with Bearer abc.def.ghi', { authorization: 'Bearer zzz', nested: { OTP: '123456' } });
    const all = lines.join('');
    for (const secret of ['hunter2', '0788000000', 'abc.def.ghi', 'zzz', '123456']) {
      expect(all).not.toContain(secret);
    }
    expect(all).toContain(REDACTED);
  });
});
