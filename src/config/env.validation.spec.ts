import { collectEnvProblems, resolveAppEnv, validateEnv, looksLikePlaceholder } from './env.validation';

const STRONG = 'k9Qx7LmZ3vB8nT2pR6wY1sD4fG5hJ0aE';
const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_SECRET: STRONG,
  JWT_REFRESH_SECRET: STRONG.split('').reverse().join(''),
};
const hardened = {
  ...base,
  ENCRYPTION_KEY: 'Zx8Qm3Lk9Vb2Nt7Pr5Wy1Sd4Fg6Hj0Ae',
  WEBHOOK_SECRET: 'wh_8f3k2j5n7q1x9z4c',
};
const prodPay = {
  FLUTTERWAVE_SECRET_KEY: ['FLWSECK', '_TEST-', 'x'.repeat(20)].join(''),
  FLUTTERWAVE_PUBLIC_KEY: ['FLWPUBK', '_TEST-', 'y'.repeat(20)].join(''),
  FLUTTERWAVE_ENCRYPTION_KEY: ['FLWSECK', '_TEST', 'z'.repeat(12)].join(''),
  FLUTTERWAVE_TEST_MODE: 'true',
};

describe('resolveAppEnv', () => {
  it('derives from NODE_ENV', () => {
    expect(resolveAppEnv({ NODE_ENV: 'production' })).toBe('production');
    expect(resolveAppEnv({ NODE_ENV: 'test' })).toBe('test');
    expect(resolveAppEnv({ NODE_ENV: 'whatever' })).toBe('development');
    expect(resolveAppEnv({})).toBe('development');
  });
  it('APP_ENV wins (staging runs NODE_ENV=production)', () => {
    expect(resolveAppEnv({ NODE_ENV: 'production', APP_ENV: 'staging' })).toBe('staging');
  });
  it('returns null for an invalid APP_ENV', () => {
    expect(resolveAppEnv({ APP_ENV: 'prod' })).toBeNull();
  });
});

describe('collectEnvProblems', () => {
  it('accepts a minimal dev config and the CI test config', () => {
    expect(collectEnvProblems({ ...base, NODE_ENV: 'development' })).toEqual([]);
    expect(
      collectEnvProblems({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://mock:mock@localhost:5432/mock',
        JWT_SECRET: 'ci-test-secret',
        JWT_REFRESH_SECRET: 'ci-test-refresh-secret',
        FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-dummy',
      }),
    ).toEqual([]);
  });

  it('always requires DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET', () => {
    const p = collectEnvProblems({ NODE_ENV: 'development' });
    expect(p).toEqual([
      'DATABASE_URL is required',
      'JWT_SECRET is required',
      'JWT_REFRESH_SECRET is required',
    ]);
  });

  it('rejects an invalid APP_ENV', () => {
    expect(collectEnvProblems({ ...base, APP_ENV: 'prod' }).join()).toMatch(/APP_ENV must be one of/);
  });

  it.each(['staging', 'production'])('%s: short or placeholder JWT secrets fail', (appEnv) => {
    const p = collectEnvProblems({ ...hardened, APP_ENV: appEnv, JWT_SECRET: 'short', JWT_REFRESH_SECRET: 'ci-test-secret-ci-test-secret-ci-test' });
    expect(p).toContain('JWT_SECRET must be at least 32 characters');
    expect(p.join()).toMatch(/JWT_REFRESH_SECRET looks like a placeholder/);
  });

  it('staging requires ENCRYPTION_KEY (>=32) and WEBHOOK_SECRET (>=16)', () => {
    const p = collectEnvProblems({ ...base, APP_ENV: 'staging' });
    expect(p).toContain('ENCRYPTION_KEY is required');
    expect(p).toContain('WEBHOOK_SECRET is required');
    const q = collectEnvProblems({ ...base, APP_ENV: 'staging', ENCRYPTION_KEY: 'x'.repeat(8) + 'Qz', WEBHOOK_SECRET: 'abc' });
    expect(q).toContain('ENCRYPTION_KEY must be at least 32 characters');
    expect(q).toContain('WEBHOOK_SECRET must be at least 16 characters');
  });

  it('staging with strong secrets passes without Flutterwave keys (mock mode)', () => {
    expect(collectEnvProblems({ ...hardened, NODE_ENV: 'production', APP_ENV: 'staging' })).toEqual([]);
  });

  it('GAME_DAY_ENABLED is forbidden in production only', () => {
    const p = collectEnvProblems({ ...hardened, ...prodPay, APP_ENV: 'production', GAME_DAY_ENABLED: 'true' });
    expect(p.join()).toMatch(/GAME_DAY_ENABLED must not be enabled in production/);
    expect(collectEnvProblems({ ...hardened, ...prodPay, NODE_ENV: 'production', GAME_DAY_ENABLED: 'true' }).join()).toMatch(/GAME_DAY_ENABLED/);
    expect(collectEnvProblems({ ...hardened, APP_ENV: 'staging', GAME_DAY_ENABLED: 'true' })).toEqual([]);
    expect(collectEnvProblems({ ...hardened, ...prodPay, APP_ENV: 'production', GAME_DAY_ENABLED: 'false' })).toEqual([]);
  });
  it('OTP_DEV_LOG is forbidden in staging and production, allowed in dev/test', () => {
    for (const appEnv of ['staging', 'production']) {
      const p = collectEnvProblems({ ...hardened, ...prodPay, APP_ENV: appEnv, OTP_DEV_LOG: 'true' });
      expect(p.join()).toMatch(/OTP_DEV_LOG must not be enabled/);
    }
    expect(collectEnvProblems({ ...base, NODE_ENV: 'development', OTP_DEV_LOG: 'true' })).toEqual([]);
    expect(collectEnvProblems({ ...hardened, APP_ENV: 'staging', OTP_DEV_LOG: 'false' })).toEqual([]);
  });
  it('rejects identical JWT secrets in hardened envs', () => {
    expect(
      collectEnvProblems({ ...hardened, APP_ENV: 'staging', JWT_REFRESH_SECRET: STRONG }),
    ).toContain('JWT_REFRESH_SECRET must differ from JWT_SECRET');
  });

  it('ONLINE_PAYMENTS_ENABLED in production names missing provider variables, never values', () => {
    const p = collectEnvProblems({ ...hardened, APP_ENV: 'production', ONLINE_PAYMENTS_ENABLED: 'true' });
    expect(p.join('\n')).toMatch(/ONLINE_PAYMENTS_ENABLED=true in production requires FLUTTERWAVE_SECRET_KEY, FLUTTERWAVE_PUBLIC_KEY, FLUTTERWAVE_ENCRYPTION_KEY, FLUTTERWAVE_TEST_MODE/);
    expect(
      collectEnvProblems({ ...hardened, ...prodPay, APP_ENV: 'production', ONLINE_PAYMENTS_ENABLED: '1' }),
    ).toEqual([]);
    expect(collectEnvProblems({ ...hardened, APP_ENV: 'staging', ONLINE_PAYMENTS_ENABLED: 'true' })).toEqual([]);
  });

  it('production with the switch off (cash only) boots without any Flutterwave variable', () => {
    expect(collectEnvProblems({ ...hardened, NODE_ENV: 'production' })).toEqual([]);
    expect(collectEnvProblems({ ...hardened, APP_ENV: 'production', ONLINE_PAYMENTS_ENABLED: 'false' })).toEqual([]);
  });

  it('production with the switch on and missing keys refuses to boot, naming variables only', () => {
    const p = collectEnvProblems({ ...hardened, NODE_ENV: 'production', ONLINE_PAYMENTS_ENABLED: 'true' });
    expect(p.join('\n')).toMatch(/FLUTTERWAVE_SECRET_KEY is required in production/);
    expect(p.join('\n')).toMatch(/FLUTTERWAVE_PUBLIC_KEY is required in production/);
    expect(p.join('\n')).toMatch(/FLUTTERWAVE_TEST_MODE must be explicitly set/);
  });

  it('production with the switch on rejects placeholder Flutterwave keys', () => {
    const p = collectEnvProblems({
      ...hardened,
      APP_ENV: 'production',
      ...prodPay,
      ONLINE_PAYMENTS_ENABLED: 'true',
      FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-your-secret-key',
      FLUTTERWAVE_PUBLIC_KEY: 'FLWPUBK_TEST-dummy',
    });
    expect(p.join('\n')).toMatch(/FLUTTERWAVE_SECRET_KEY must be a real/);
    expect(p.join('\n')).toMatch(/FLUTTERWAVE_PUBLIC_KEY must be a real/);
  });

  it('production with the switch on and all keys present boots (test keys, and live keys with TEST_MODE=false)', () => {
    const on = { ...hardened, APP_ENV: 'production', ONLINE_PAYMENTS_ENABLED: 'true' };
    expect(collectEnvProblems({ ...on, ...prodPay })).toEqual([]);
    expect(
      collectEnvProblems({
        ...on,
        FLUTTERWAVE_SECRET_KEY: ['FLWSECK', '-', 'x'.repeat(20)].join(''),
        FLUTTERWAVE_PUBLIC_KEY: ['FLWPUBK', '-', 'y'.repeat(20)].join(''),
        FLUTTERWAVE_ENCRYPTION_KEY: '4f3a2b1c0d9e8f7a6b5c4d3e',
        FLUTTERWAVE_TEST_MODE: 'false',
      }),
    ).toEqual([]);
  });

  it('production rejects TEST_MODE mismatching key type', () => {
    expect(
      collectEnvProblems({ ...hardened, APP_ENV: 'production', ONLINE_PAYMENTS_ENABLED: 'true', ...prodPay, FLUTTERWAVE_TEST_MODE: 'false' }).join(),
    ).toMatch(/test keys/);
  });

  it('MTN and other parked providers are never required', () => {
    const p = collectEnvProblems({ ...hardened, APP_ENV: 'production', ...prodPay });
    expect(p.join()).not.toMatch(/MTN/i);
  });

  it('lists EVERY problem at once and never leaks values', () => {
    const secretish = 'my-very-private-value';
    const env = { APP_ENV: 'production', ONLINE_PAYMENTS_ENABLED: 'true', JWT_SECRET: secretish, ENCRYPTION_KEY: secretish };
    let msg = '';
    try {
      validateEnv(env);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/Invalid environment configuration \(\d+ problems\)/);
    for (const k of ['DATABASE_URL', 'JWT_SECRET', 'JWT_REFRESH_SECRET', 'ENCRYPTION_KEY', 'WEBHOOK_SECRET', 'FLUTTERWAVE_SECRET_KEY', 'FLUTTERWAVE_TEST_MODE']) {
      expect(msg).toContain(k);
    }
    expect(msg).not.toContain(secretish);
  });
});

describe('validateEnv', () => {
  it('returns config with APP_ENV resolved', () => {
    expect(validateEnv({ ...base, NODE_ENV: 'test' }).APP_ENV).toBe('test');
  });
});

describe('looksLikePlaceholder', () => {
  it.each(['changeme-please', 'your-secret', 'dummy', 'ci-test-x', 'secret', 'jwt-secret', 'replace-with-a-long-random-secret'])(
    'flags %s',
    (v) => expect(looksLikePlaceholder(v)).toBe(true),
  );
  it('passes random values', () => expect(looksLikePlaceholder(STRONG)).toBe(false));
});

describe('per-webhook secrets are optional but checked when set', () => {
  const base = {
    APP_ENV: 'staging',
    JWT_SECRET: 'Zk3pQ9vL2mX8cR5tY7wN1bH4jD6fG0aS',
    JWT_REFRESH_SECRET: 'Pq8Lm2Vx7Rt4Yc9Nb3Hd6Jf1Gs5Ka0We',
    ENCRYPTION_KEY: 'Wm4Xc8Rt2Yv6Nb9Hd3Jf7Gs1Ka5Lq0Ze',
    WEBHOOK_SECRET: 'Rt5Yc9Nb3Hd7Jf1Gs6Ka2Lq',
  } as Record<string, string>;
  it('not set: no problem', () => {
    expect(collectEnvProblems(base).filter((p) => p.includes('WEBHOOK_SECRET_'))).toEqual([]);
  });
  it('set but too short: reported', () => {
    const p = collectEnvProblems({ ...base, WEBHOOK_SECRET_HOSPITAL: 'short' });
    expect(p.some((x) => x.startsWith('WEBHOOK_SECRET_HOSPITAL'))).toBe(true);
  });
});
