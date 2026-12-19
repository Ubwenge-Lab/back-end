import { JwtService } from '@nestjs/jwt';
import { extractIdentifier, normaliseIdentifier, resolveTracker } from './throttle-tracker';

describe('throttle tracker', () => {
  const OLD = process.env.JWT_SECRET;
  beforeAll(() => {
    process.env.JWT_SECRET = 'unit-test-secret-value-1234567890';
  });
  afterAll(() => {
    process.env.JWT_SECRET = OLD;
  });
  const token = (secret = process.env.JWT_SECRET!, exp = '5m') =>
    new JwtService({}).sign({ sub: 'u-1' }, { secret, expiresIn: exp as any });

  it('normalises emails and phone formats', () => {
    expect(normaliseIdentifier('  Bob@Example.COM ')).toBe('bob@example.com');
    expect(normaliseIdentifier('+250 788-123 456')).toBe('+250788123456');
    expect(normaliseIdentifier('')).toBeNull();
    expect(normaliseIdentifier(5)).toBeNull();
    expect(extractIdentifier({ phone: '(250) 788 123456' })).toBe('250788123456');
  });

  it('valid JWT -> user id; same user on two IPs shares one key', () => {
    const h = { authorization: `Bearer ${token()}` };
    expect(resolveTracker({ ip: '1.1.1.1', url: '/api/orders', headers: h })).toBe('user:u-1');
    expect(resolveTracker({ ip: '2.2.2.2', url: '/api/orders', headers: h })).toBe('user:u-1');
  });

  it('forged, expired or absent JWT -> IP', () => {
    const bad = { authorization: `Bearer ${token('another-secret-another-secret-12')}` };
    expect(resolveTracker({ ip: '1.1.1.1', url: '/x', headers: bad })).toBe('ip:1.1.1.1');
    const expired = { authorization: `Bearer ${token(undefined, '-10s')}` };
    expect(resolveTracker({ ip: '1.1.1.1', url: '/x', headers: expired })).toBe('ip:1.1.1.1');
    expect(resolveTracker({ ip: '3.3.3.3', url: '/x', headers: {} })).toBe('ip:3.3.3.3');
  });

  it('login/OTP: ip + normalised identifier; other accounts on the same IP are not affected', () => {
    const a = resolveTracker({ ip: '1.1.1.1', url: '/api/auth/login', body: { email: 'A@x.com' } });
    const a2 = resolveTracker({ ip: '1.1.1.1', url: '/api/auth/login', body: { email: ' a@X.com' } });
    const b = resolveTracker({ ip: '1.1.1.1', url: '/api/auth/login', body: { email: 'b@x.com' } });
    expect(a).toBe(a2);
    expect(a).not.toBe(b);
    expect(resolveTracker({ ip: '1.1.1.1', url: '/api/otp/send', body: { phone: '+250 788 000 111' } })).toBe(
      'cred:1.1.1.1|+250788000111',
    );
  });

  it('credential route without identifier falls back to the IP', () => {
    expect(resolveTracker({ ip: '1.1.1.1', url: '/api/auth/login', body: {} })).toBe('ip:1.1.1.1');
  });
});
