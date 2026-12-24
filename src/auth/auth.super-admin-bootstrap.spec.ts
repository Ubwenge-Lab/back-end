import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

async function build(storedPassword: string) {
  const hash = await bcrypt.hash(storedPassword, 4);
  const user = {
    id: 'sa',
    email: 'admin@x.rw',
    role: 'SUPER_ADMIN',
    isActive: true,
    isVerified: true,
    password: hash,
    firstName: null,
    lastName: null,
  };
  const svc: any = new AuthService(
    {} as any,
    {} as any,
    { get: jest.fn() } as any,
    { findByEmail: jest.fn().mockResolvedValue(user) } as any,
    {} as any,
    {} as any,
    {} as any,
    { log: jest.fn() } as any,
    {} as any,
  );
  svc.generateTokens = jest
    .fn()
    .mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
  svc.updateRefreshToken = jest.fn().mockResolvedValue(undefined);
  return svc as AuthService;
}

describe('super admin login: no built-in default password', () => {
  const saved = process.env.SUPER_ADMIN_PASSWORD;
  afterEach(() => {
    if (saved === undefined) delete process.env.SUPER_ADMIN_PASSWORD;
    else process.env.SUPER_ADMIN_PASSWORD = saved;
  });

  it('asks for a password change while the account still uses the provisioned bootstrap password', async () => {
    process.env.SUPER_ADMIN_PASSWORD = 'bootstrap-value-for-test';
    const svc = await build('bootstrap-value-for-test');
    const res: any = await svc.login({
      email: 'admin@x.rw',
      password: 'bootstrap-value-for-test',
    } as any);
    expect(res.user.requiresPasswordChange).toBe(true);
  });

  it('does not flag an account that has changed its password', async () => {
    process.env.SUPER_ADMIN_PASSWORD = 'bootstrap-value-for-test';
    const svc = await build('a-new-password-chosen-by-admin');
    const res: any = await svc.login({
      email: 'admin@x.rw',
      password: 'a-new-password-chosen-by-admin',
    } as any);
    expect(res.user.requiresPasswordChange).toBe(false);
  });

  it('without SUPER_ADMIN_PASSWORD nothing is treated as a default (the old public string no longer matches)', async () => {
    delete process.env.SUPER_ADMIN_PASSWORD;
    const svc = await build('SuperAdminPower@2025');
    const res: any = await svc.login({
      email: 'admin@x.rw',
      password: 'SuperAdminPower@2025',
    } as any);
    expect(res.user.requiresPasswordChange).toBe(false);
  });
});
