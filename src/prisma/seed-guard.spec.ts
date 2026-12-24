import {
  assertSeedAllowed,
  databaseHost,
  isProductionLikeHost,
  seedRefusalReason,
} from './seed-guard';

const LOCAL = 'postgresql://u:p@localhost:5433/db?schema=public';

describe('seed guard', () => {
  it('allows local development, test and docker-service databases', () => {
    expect(
      seedRefusalReason({
        NODE_ENV: 'development',
        DATABASE_URL: LOCAL,
      } as any),
    ).toBeNull();
    expect(
      seedRefusalReason({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
      } as any),
    ).toBeNull();
    expect(
      seedRefusalReason({
        DATABASE_URL: 'postgresql://u:p@postgres:5432/x',
      } as any),
    ).toBeNull();
    expect(() =>
      assertSeedAllowed({ DATABASE_URL: LOCAL } as any),
    ).not.toThrow();
  });

  it('refuses NODE_ENV=production and APP_ENV=production', () => {
    expect(
      seedRefusalReason({ NODE_ENV: 'production', DATABASE_URL: LOCAL } as any),
    ).toMatch(/NODE_ENV/);
    expect(
      seedRefusalReason({ APP_ENV: 'production', DATABASE_URL: LOCAL } as any),
    ).toMatch(/APP_ENV/);
    expect(() => assertSeedAllowed({ NODE_ENV: 'production' } as any)).toThrow(
      /Refusing to run the seed/,
    );
  });

  it('refuses a remote, production-looking database host', () => {
    const neon =
      'postgresql://u:p@ep-cool-123-pooler.us-east-1.aws.neon.tech/db';
    expect(
      seedRefusalReason({ NODE_ENV: 'development', DATABASE_URL: neon } as any),
    ).toMatch(/remote host/);
    expect(isProductionLikeHost(databaseHost(neon))).toBe(true);
    expect(isProductionLikeHost('localhost')).toBe(false);
  });

  it('only ALLOW_SEED_IN_PRODUCTION=true overrides', () => {
    const env = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://u:p@db.example.com/x',
    };
    expect(
      seedRefusalReason({ ...env, ALLOW_SEED_IN_PRODUCTION: 'yes' } as any),
    ).not.toBeNull();
    expect(
      seedRefusalReason({ ...env, ALLOW_SEED_IN_PRODUCTION: 'true' } as any),
    ).toBeNull();
  });
});
