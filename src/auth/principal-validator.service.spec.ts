import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrincipalValidator } from './principal-validator.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { JwtRefreshStrategy } from './strategies/jwt-refresh.strategy';

/**
 * Daybreak H: disabled-account JWT persistence. A tiny in-memory user store
 * stands in for the DB, so state transitions (deactivate, reactivate, bump)
 * are exercised end to end through the real validator and both strategies.
 */
describe('principal validation (Daybreak H)', () => {
  let user: any;
  let prisma: any;
  let validator: PrincipalValidator;

  const baseUser = () => ({
    id: 'u1',
    email: 'u@x.rw',
    role: 'PATIENT',
    isActive: true,
    tokenVersion: 0,
    refreshToken: 'hash',
    staff: null,
    hospitalStaff: null,
  });

  beforeEach(() => {
    user = baseUser();
    prisma = {
      user: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === user?.id ? structuredClone(user) : null,
        ),
      },
    };
    validator = new PrincipalValidator(prisma);
  });

  describe('PrincipalValidator', () => {
    it('accepts an active user with a matching version', async () => {
      await expect(validator.validate('u1', 0)).resolves.toMatchObject({
        id: 'u1',
      });
    });

    it('treats a token without a tv claim as version 0 (existing sessions survive the rollout)', async () => {
      await expect(validator.validate('u1', undefined)).resolves.toBeDefined();
    });

    it.each([
      ['unknown user', () => (user = null)],
      ['deactivated user', () => (user.isActive = false)],
      ['bumped tokenVersion', () => (user.tokenVersion = 1)],
      [
        'inactive branch staff',
        () =>
          (user.staff = { status: 'INACTIVE', branch: { branchStatus: 'APPROVED' } }),
      ],
      [
        'staff on a REJECTED branch',
        () =>
          (user.staff = { status: 'ACTIVE', branch: { branchStatus: 'REJECTED' } }),
      ],
      [
        'inactive hospital staff',
        () => (user.hospitalStaff = { status: 'INACTIVE' }),
      ],
    ])('rejects: %s', async (_n, mutate) => {
      mutate();
      await expect(validator.validate('u1', 0)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('accepts active staff on an approved branch and active hospital staff', async () => {
      user.staff = { status: 'ACTIVE', branch: { branchStatus: 'APPROVED' } };
      await expect(validator.validate('u1', 0)).resolves.toBeDefined();
      user.staff = null;
      user.hospitalStaff = { status: 'ACTIVE' };
      await expect(validator.validate('u1', 0)).resolves.toBeDefined();
    });

    it.each(['PENDING', 'INVITED', 'APPROVED'])(
      'live staff sessions survive a branch in %s (only REJECTED ends them)',
      async (branchStatus) => {
        user.staff = { status: 'ACTIVE', branch: { branchStatus } };
        await expect(validator.validate('u1', 0)).resolves.toBeDefined();
      },
    );

    it('rejects a missing user id', async () => {
      await expect(validator.validate(undefined, 0)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('checkVersion:false skips only the version check, not account state', async () => {
      user.tokenVersion = 5;
      await expect(
        validator.validate('u1', 0, { checkVersion: false }),
      ).resolves.toBeDefined();
      user.isActive = false;
      await expect(
        validator.validate('u1', 0, { checkVersion: false }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('strategies', () => {
    const config = {
      get: (k: string) => (k === 'JWT_SECRET' ? 's1' : 's2'),
    } as unknown as ConfigService;
    const access = () => new JwtStrategy(config, validator);
    const refresh = () => new JwtRefreshStrategy(config, validator);
    const req = {
      get: () => 'Bearer tok',
      headers: { authorization: 'Bearer tok' },
    } as any;

    it('access token: valid while active, rejected after deactivation', async () => {
      await expect(access().validate({ sub: 'u1', tv: 0 })).resolves.toMatchObject(
        { sub: 'u1', role: 'PATIENT' },
      );
      user.isActive = false;
      await expect(access().validate({ sub: 'u1', tv: 0 })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('refresh token: valid while active, rejected after deactivation', async () => {
      await expect(
        refresh().validate(req, { sub: 'u1', tv: 0 }),
      ).resolves.toMatchObject({ sub: 'u1' });
      user.isActive = false;
      await expect(
        refresh().validate(req, { sub: 'u1', tv: 0 }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('old access AND refresh tokens stay dead after deactivate -> reactivate (version bump)', async () => {
      const issuedAccess = { sub: 'u1', tv: 0 };
      const issuedRefresh = { sub: 'u1', tv: 0 };

      // deactivate: flag off + version bump + refresh hash cleared
      user.isActive = false;
      user.tokenVersion += 1;
      user.refreshToken = null;
      await expect(access().validate(issuedAccess)).rejects.toThrow();
      await expect(refresh().validate(req, issuedRefresh)).rejects.toThrow();

      // reactivate: the pre-deactivation tokens must NOT come back to life
      user.isActive = true;
      await expect(access().validate(issuedAccess)).rejects.toThrow();
      await expect(refresh().validate(req, issuedRefresh)).rejects.toThrow();

      // a freshly issued token (new version) works
      await expect(access().validate({ sub: 'u1', tv: 1 })).resolves.toBeDefined();
    });

    it('refresh strategy still requires a stored refresh token hash', async () => {
      user.refreshToken = null;
      await expect(
        refresh().validate(req, { sub: 'u1', tv: 0 }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it.each([
      ['staff deactivated', () => (user.staff = { status: 'INACTIVE', branch: { branchStatus: 'APPROVED' } })],
      ['branch rejected', () => (user.staff = { status: 'ACTIVE', branch: { branchStatus: 'REJECTED' } })],
      ['hospital staff deactivated', () => (user.hospitalStaff = { status: 'INACTIVE' })],
    ])('both tokens fail after a status transition: %s', async (_n, mutate) => {
      mutate();
      await expect(access().validate({ sub: 'u1', tv: 0 })).rejects.toThrow();
      await expect(refresh().validate(req, { sub: 'u1', tv: 0 })).rejects.toThrow();
    });
  });
});
