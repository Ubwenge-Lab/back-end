import { createHash } from 'crypto';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { PrincipalValidator } from './principal-validator.service';

const user = {
  id: 'u1',
  email: 'u@x.rw',
  role: 'PATIENT',
  isActive: true,
  tokenVersion: 0,
  refreshToken: null,
};

function build(decoded: Record<string, any> | null, session?: any) {
  const prisma: any = {
    user: {
      findUnique: jest.fn().mockResolvedValue({ tokenVersion: 0 }),
      update: jest.fn(),
    },
    authSession: {
      findUnique: jest.fn().mockResolvedValue(session ?? null),
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const jwt = {
    signAsync: jest.fn().mockResolvedValue('signed'),
    decode: jest.fn().mockReturnValue(decoded),
  };
  const usersService = { findById: jest.fn().mockResolvedValue(user) };
  const validator = { validate: jest.fn().mockResolvedValue({}) };
  const svc = new AuthService(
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
  return { svc, prisma, jwt };
}

describe('per-device sessions', () => {
  it('a new login gets its own session id in both tokens and a stored hash', async () => {
    const { svc, prisma, jwt } = build({
      sid: 's-new',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const tokens = await (svc as any).generateTokens('u1', 'u@x.rw', 'PATIENT');
    await (svc as any).updateRefreshToken('u1', tokens.refreshToken);
    const payloads = jwt.signAsync.mock.calls.map((c: any[]) => c[0]);
    expect(payloads[0].sid).toBeTruthy();
    expect(payloads[0].sid).toBe(payloads[1].sid);
    expect(prisma.authSession.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 's-new' },
        create: expect.objectContaining({ userId: 'u1' }),
      }),
    );
  });

  it('two logins make two sessions: the second does not touch the first', async () => {
    const a = build({
      sid: 'dev-a',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const b = build({
      sid: 'dev-b',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    await (a.svc as any).updateRefreshToken('u1', 'rt-a');
    await (b.svc as any).updateRefreshToken('u1', 'rt-b');
    expect(a.prisma.authSession.upsert.mock.calls[0][0].where.id).toBe('dev-a');
    expect(b.prisma.authSession.upsert.mock.calls[0][0].where.id).toBe('dev-b');
    expect(a.prisma.authSession.deleteMany).toHaveBeenCalledTimes(1); // expired-row pruning only
    expect(
      JSON.stringify(a.prisma.authSession.deleteMany.mock.calls),
    ).not.toContain('dev-b');
  });

  it('refresh rotates the same session and keeps the sid', async () => {
    const rt = 'old-refresh-token';
    const { svc, prisma, jwt } = build(
      { sid: 's1', exp: Math.floor(Date.now() / 1000) + 3600 },
      {
        id: 's1',
        userId: 'u1',
        expiresAt: new Date(Date.now() + 3600_000),
        refreshHash: sha(rt),
      },
    );
    await svc.refreshTokens('u1', rt);
    expect(jwt.signAsync.mock.calls[0][0].sid).toBe('s1');
    expect(prisma.authSession.upsert.mock.calls[0][0].where.id).toBe('s1');
  });

  it('a replayed (old) refresh token ends that device session only', async () => {
    const { svc, prisma } = build(
      { sid: 's1', exp: Math.floor(Date.now() / 1000) + 3600 },
      {
        id: 's1',
        userId: 'u1',
        expiresAt: new Date(Date.now() + 3600_000),
        refreshHash: sha('the-current-token'),
      },
    );
    await expect(
      svc.refreshTokens('u1', 'an-older-token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.authSession.deleteMany).toHaveBeenCalledWith({
      where: { id: 's1' },
    });
  });

  it('refresh with a session that was logged out is refused', async () => {
    const { svc } = build({ sid: 'gone' }, null);
    await expect(svc.refreshTokens('u1', 'rt')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('logout deletes only the calling session', async () => {
    const { svc, prisma } = build(null);
    await svc.logout('u1', 's1');
    expect(prisma.authSession.deleteMany).toHaveBeenCalledWith({
      where: { id: 's1', userId: 'u1' },
    });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('logout of a pre-session token falls back to clearing the stored hash', async () => {
    const { svc, prisma } = build(null);
    await svc.logout('u1');
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { refreshToken: null },
    });
  });

  it('two tokens with an identical first 72 bytes are still told apart', async () => {
    const shared = 'x'.repeat(100);
    const { svc, prisma } = build(
      { sid: 's1', exp: Math.floor(Date.now() / 1000) + 3600 },
      { id: 's1', userId: 'u1', expiresAt: new Date(Date.now() + 3600_000), refreshHash: sha(shared + 'CURRENT') },
    );
    await expect(svc.refreshTokens('u1', shared + 'OLDER')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.authSession.deleteMany).toHaveBeenCalledWith({ where: { id: 's1' } });
  });

  it('keeps at most 10 sessions per user', async () => {
    const { svc, prisma } = build({
      sid: 'x',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    prisma.authSession.findMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => ({ id: `k${i}` })),
    );
    await (svc as any).updateRefreshToken('u1', 'rt');
    expect(prisma.authSession.deleteMany).toHaveBeenLastCalledWith({
      where: {
        userId: 'u1',
        id: { notIn: expect.arrayContaining(['k0', 'k9']) },
      },
    });
  });
});

describe('access token follows its session', () => {
  const mk = (session: any) => {
    const prisma: any = {
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({
            id: 'u1',
            isActive: true,
            tokenVersion: 0,
            staff: null,
            hospitalStaff: null,
          }),
      },
      authSession: { findUnique: jest.fn().mockResolvedValue(session) },
    };
    return new PrincipalValidator(prisma);
  };
  it('accepts a live session', async () => {
    await expect(
      mk({ userId: 'u1', expiresAt: new Date(Date.now() + 1e6) }).validate(
        'u1',
        0,
        { checkVersion: true, sessionId: 's1' },
      ),
    ).resolves.toBeTruthy();
  });
  it('rejects once the session row is deleted (logout)', async () => {
    await expect(
      mk(null).validate('u1', 0, { checkVersion: true, sessionId: 's1' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('rejects a session that belongs to someone else or has expired', async () => {
    await expect(
      mk({ userId: 'u2', expiresAt: new Date(Date.now() + 1e6) }).validate(
        'u1',
        0,
        { checkVersion: true, sessionId: 's1' },
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      mk({ userId: 'u1', expiresAt: new Date(Date.now() - 1) }).validate(
        'u1',
        0,
        { checkVersion: true, sessionId: 's1' },
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('tokens issued before sessions (no sid) are not session-checked', async () => {
    await expect(
      mk(null).validate('u1', 0, { checkVersion: true }),
    ).resolves.toBeTruthy();
  });
});
