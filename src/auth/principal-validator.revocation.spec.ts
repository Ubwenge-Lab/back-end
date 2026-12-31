import { UnauthorizedException } from '@nestjs/common';
import { PrincipalValidator } from './principal-validator.service';

/**
 * Revocation must stay immediate: the validator reads user + session on EVERY
 * call (no cache), and the two reads are issued concurrently.
 */
describe('PrincipalValidator revocation stays immediate', () => {
  let user: any;
  let sessions: Map<string, any>;
  let prisma: any;
  let validator: PrincipalValidator;
  let order: string[];

  beforeEach(() => {
    order = [];
    user = {
      id: 'u1',
      isActive: true,
      tokenVersion: 0,
      staff: null,
      hospitalStaff: null,
    };
    sessions = new Map([
      ['s1', { userId: 'u1', expiresAt: new Date(Date.now() + 60_000) }],
      ['s2', { userId: 'u1', expiresAt: new Date(Date.now() + 60_000) }],
    ]);
    prisma = {
      user: {
        findUnique: jest.fn(async () => {
          order.push('user:start');
          await new Promise((r) => setTimeout(r, 5));
          order.push('user:end');
          return structuredClone(user);
        }),
      },
      authSession: {
        findUnique: jest.fn(async ({ where }: any) => {
          order.push('session:start');
          await new Promise((r) => setTimeout(r, 5));
          order.push('session:end');
          return sessions.get(where.id) ?? null;
        }),
      },
    };
    validator = new PrincipalValidator(prisma);
  });

  const ok = (sid: string) => validator.validate('u1', 0, { sessionId: sid });

  it('issues the user and session reads concurrently', async () => {
    await ok('s1');
    expect(order.slice(0, 2)).toEqual(['user:start', 'session:start']);
  });

  it('reads the database on every request (no caching)', async () => {
    await ok('s1');
    await ok('s1');
    await ok('s1');
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(3);
    expect(prisma.authSession.findUnique).toHaveBeenCalledTimes(3);
  });

  it('logout of one device ends that device on the very next request, not the other', async () => {
    await ok('s1');
    await ok('s2');
    sessions.delete('s1'); // POST /auth/logout deletes the row
    await expect(ok('s1')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(ok('s2')).resolves.toBeDefined();
  });

  it.each([
    [
      'password change / reset (tokenVersion bump)',
      () => (user.tokenVersion = 1),
    ],
    ['account deactivated', () => (user.isActive = false)],
    [
      'staff set inactive',
      () =>
        (user.staff = {
          status: 'INACTIVE',
          branch: { branchStatus: 'APPROVED' },
        }),
    ],
    [
      'branch rejected',
      () =>
        (user.staff = {
          status: 'ACTIVE',
          branch: { branchStatus: 'REJECTED' },
        }),
    ],
    [
      'hospital staff inactive',
      () => (user.hospitalStaff = { status: 'INACTIVE' }),
    ],
  ])('%s takes effect on the next request', async (_n, mutate) => {
    await ok('s1');
    mutate();
    await expect(ok('s1')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a session belonging to another user, or expired', async () => {
    sessions.set('x', {
      userId: 'other',
      expiresAt: new Date(Date.now() + 60_000),
    });
    sessions.set('old', { userId: 'u1', expiresAt: new Date(Date.now() - 1) });
    await expect(ok('x')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(ok('old')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('skips the session read for legacy tokens without sid', async () => {
    await validator.validate('u1', 0);
    expect(prisma.authSession.findUnique).not.toHaveBeenCalled();
  });
});
