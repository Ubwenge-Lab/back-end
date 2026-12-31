import * as bcrypt from 'bcrypt';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { StaffService } from '../staff/staff.service';

describe('session revocation wiring (Daybreak H)', () => {
  describe('AuthService', () => {
    let validator: { validate: jest.Mock };
    let usersService: { findById: jest.Mock };
    let jwt: { signAsync: jest.Mock; decode: jest.Mock };
    let prisma: any;
    let service: AuthService;

    beforeEach(() => {
      validator = { validate: jest.fn().mockResolvedValue({}) };
      usersService = { findById: jest.fn() };
      jwt = {
        signAsync: jest.fn().mockResolvedValue('signed'),
        decode: jest.fn().mockReturnValue(null),
      };
      prisma = {
        user: {
          findUnique: jest.fn().mockResolvedValue({ tokenVersion: 3 }),
        },
      };
      service = new AuthService(
        prisma,
        jwt as any,
        { get: jest.fn() } as any,
        usersService as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        validator as any,
      );
    });

    it('refreshTokens refuses a deactivated principal and mints nothing', async () => {
      validator.validate.mockRejectedValue(new UnauthorizedException());
      await expect(service.refreshTokens('u1', 'rt')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(usersService.findById).not.toHaveBeenCalled();
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('refreshTokens validates the principal without re-checking the version the strategy already checked', async () => {
      usersService.findById.mockResolvedValue(null);
      await expect(service.refreshTokens('u1', 'rt')).rejects.toThrow();
      expect(validator.validate).toHaveBeenCalledWith('u1', undefined, {
        checkVersion: false,
      });
    });

    it('issued access AND refresh tokens carry the current tokenVersion', async () => {
      await (service as any).generateTokens('u1', 'u@x.rw', 'PATIENT');
      const payloads = jwt.signAsync.mock.calls.map((c) => c[0]);
      expect(payloads).toHaveLength(2);
      for (const p of payloads) expect(p.tv).toBe(3);
    });
  });

  describe('StaffService.updateStaff', () => {
    let tx: any;
    let service: StaffService;

    beforeEach(() => {
      tx = {
        staffPermissions: { upsert: jest.fn() },
        staff: { update: jest.fn().mockResolvedValue({ id: 's1' }) },
        user: { update: jest.fn() },
      };
      const prisma: any = {
        branch: { findFirst: jest.fn().mockResolvedValue({ id: 'b1' }) },
        staff: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: 's1', userId: 'u-staff', branchId: 'b1' }),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };
      service = new StaffService(prisma, {} as any);
    });

    it('deactivating staff clears the refresh token and bumps tokenVersion', async () => {
      await service.updateStaff('mgr', 's1', { status: 'INACTIVE' } as any);
      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: 'u-staff' },
        data: { refreshToken: null, tokenVersion: { increment: 1 } },
      });
    });

    it('an unrelated edit or (re)activation does not revoke sessions', async () => {
      await service.updateStaff('mgr', 's1', { firstName: 'X' } as any);
      await service.updateStaff('mgr', 's1', { status: 'ACTIVE' } as any);
      expect(tx.user.update).not.toHaveBeenCalled();
    });
  });
});

describe('changePassword revokes other sessions (F-S4)', () => {
  it('bumps tokenVersion, clears the stored refresh token and returns a fresh pair', async () => {
    const hash = await bcrypt.hash('Old@1234', 4);
    const update = jest.fn().mockResolvedValue({});
    const prisma: any = {
      user: {
        update,
        findUnique: jest.fn().mockResolvedValue({ tokenVersion: 1 }),
      },
      hospitalStaff: { findFirst: jest.fn().mockResolvedValue(null) },
      authSession: { deleteMany: jest.fn().mockResolvedValue({}) },
    };
    const usersService = {
      findById: jest.fn().mockResolvedValue({
        id: 'u1',
        email: 'u@x.rw',
        role: 'PATIENT',
        password: hash,
      }),
    };
    const jwt = {
      signAsync: jest.fn().mockResolvedValue('signed'),
      decode: jest.fn().mockReturnValue(null),
    };
    const notifications = { disconnectUser: jest.fn() };
    const service = new AuthService(
      prisma,
      jwt as any,
      { get: jest.fn() } as any,
      usersService as any,
      {} as any,
      {} as any,
      notifications as any,
      {} as any,
      {} as any,
    );

    const res: any = await service.changePassword('u1', {
      currentPassword: 'Old@1234',
      newPassword: 'New@12345',
      confirmPassword: 'New@12345',
    } as any);

    const first = update.mock.calls[0][0];
    expect(first.data.tokenVersion).toEqual({ increment: 1 });
    expect(first.data.refreshToken).toBeNull();
    expect(res.accessToken).toBe('signed');
    expect(res.refreshToken).toBe('signed');
    // the re-issued tokens carry the NEW version read after the bump
    const payloads = jwt.signAsync.mock.calls.map((c: any[]) => c[0]);
    for (const p of payloads) expect(p.tv).toBe(1);
    expect(notifications.disconnectUser).toHaveBeenCalledWith('u1');
  });
});

describe('changeBranchPassword revokes other sessions', () => {
  const build = async (opts: { tempOk?: boolean } = {}) => {
    const tempHash = await bcrypt.hash('Temp@1234', 4);
    const userUpdate = jest.fn().mockResolvedValue({});
    const branchUpdate = jest.fn().mockResolvedValue({});
    const prisma: any = {
      user: {
        update: userUpdate,
        findUnique: jest.fn().mockResolvedValue({ tokenVersion: 5 }),
      },
      branch: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'b1',
          tempPasswordHash: tempHash,
          branchStatus: 'APPROVED',
        }),
        update: branchUpdate,
      },
      authSession: {
        deleteMany: jest.fn().mockResolvedValue({}),
        upsert: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
    };
    const usersService = {
      findById: jest
        .fn()
        .mockResolvedValue({ id: 'u1', email: 'm@x.rw', role: 'BRANCH_MANAGER' }),
    };
    const jwt = {
      signAsync: jest.fn().mockResolvedValue('signed'),
      decode: jest.fn().mockReturnValue({ sid: 's-new', exp: Math.floor(Date.now() / 1000) + 3600 }),
    };
    const notifications = { disconnectUser: jest.fn() };
    const service = new AuthService(
      prisma,
      jwt as any,
      { get: jest.fn() } as any,
      usersService as any,
      {} as any,
      {} as any,
      notifications as any,
      {} as any,
      {} as any,
    );
    return { service, userUpdate, branchUpdate, jwt, notifications, prisma };
  };
  const dto = {
    tempPassword: 'Temp@1234',
    newPassword: 'New@12345',
    confirmPassword: 'New@12345',
  } as any;

  it('bumps tokenVersion, clears the refresh token, re-issues tokens and drops sockets', async () => {
    const { service, userUpdate, branchUpdate, jwt, notifications, prisma } = await build();
    const res: any = await service.changeBranchPassword('u1', dto);

    const first = userUpdate.mock.calls[0][0];
    expect(first.data.tokenVersion).toEqual({ increment: 1 });
    expect(first.data.refreshToken).toBeNull();
    expect(first.data.password).toEqual(expect.any(String));
    expect(branchUpdate.mock.calls[0][0].data).toEqual({
      tempPasswordHash: null,
      tempPasswordExpiry: null,
    });
    // response stays compatible and gains the new tokens
    expect(res.message).toBe('Password changed successfully');
    expect(res.accessToken).toBe('signed');
    expect(res.refreshToken).toBe('signed');
    const payloads = jwt.signAsync.mock.calls.map((c: any[]) => c[0]);
    for (const p of payloads) {
      expect(p.tv).toBe(5);
      expect(p.status).toBe('APPROVED');
    }
    // every other session is deleted, then the caller's new session is stored (hashed)
    expect(prisma.authSession.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(prisma.authSession.upsert.mock.calls[0][0].create.refreshHash).toEqual(expect.any(String));
    expect(notifications.disconnectUser).toHaveBeenCalledWith('u1');
  });

  it('a wrong temporary password changes nothing and revokes nothing', async () => {
    const { service, userUpdate, notifications } = await build();
    await expect(
      service.changeBranchPassword('u1', { ...dto, tempPassword: 'nope' }),
    ).rejects.toThrow('Invalid temporary password');
    expect(userUpdate).not.toHaveBeenCalled();
    expect(notifications.disconnectUser).not.toHaveBeenCalled();
  });
});
