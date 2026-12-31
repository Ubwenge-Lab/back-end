import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { LeaveService } from './leave.service';

/** Minimal in-memory prisma honouring where / conditional updateMany. */
function makeFake() {
  const requests: any[] = [];
  const balances: any[] = [];
  const match = (row: any, where: any = {}) =>
    Object.entries(where).every(([k, v]: [string, any]) => {
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('gte' in v) return row[k] >= v.gte;
        if ('in' in v) return v.in.includes(row[k]);
      }
      return row[k] === v;
    });
  const apply = (row: any, data: any) => {
    for (const [k, v] of Object.entries<any>(data)) {
      if (v && typeof v === 'object' && 'increment' in v) row[k] += v.increment;
      else if (v && typeof v === 'object' && 'decrement' in v) row[k] -= v.decrement;
      else row[k] = v;
    }
  };
  const prisma: any = {
    leaveRequest: {
      findUnique: async ({ where }: any) =>
        requests.find((r) => r.id === where.id) ?? null,
      updateMany: async ({ where, data }: any) => {
        const rows = requests.filter((r) => match(r, where));
        rows.forEach((r) => apply(r, data));
        return { count: rows.length };
      },
    },
    leaveBalance: {
      updateMany: async ({ where, data }: any) => {
        const rows = balances.filter((r) => match(r, where));
        rows.forEach((r) => apply(r, data));
        return { count: rows.length };
      },
      upsert: async ({ where, update, create }: any) => {
        const k = where.userId_year_leaveType;
        const row = balances.find(
          (b) => b.userId === k.userId && b.year === k.year && b.leaveType === k.leaveType,
        );
        if (row) apply(row, update);
        else balances.push({ ...create });
      },
    },
    pharmacy: {
      findUnique: async ({ where }: any) =>
        where.userId === 'owner' ? { id: 'ph1', userId: 'owner' } : null,
    },
    branch: { findFirst: async () => null },
  };
  prisma.$transaction = async (cb: any) => cb(prisma);
  return { prisma, requests, balances };
}

const futureDate = new Date(Date.now() + 10 * 86400000);

function seed(requests: any[], status = 'PENDING', extra: any = {}) {
  requests.push({
    id: 'l1',
    requesterId: 'u1',
    requesterRole: 'PHARMACIST',
    branchId: 'b1',
    pharmacyId: 'ph1',
    leaveType: 'ANNUAL',
    startDate: futureDate,
    endDate: futureDate,
    totalDays: 3,
    status,
    ...extra,
  });
}

describe('LeaveService status transitions', () => {
  let fake: ReturnType<typeof makeFake>;
  let audit: { log: jest.Mock };
  let service: LeaveService;

  beforeEach(() => {
    fake = makeFake();
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    service = new LeaveService(fake.prisma, audit as any);
  });

  it('double approve increments usedDays once', async () => {
    seed(fake.requests);
    await service.approveLeaveRequest('owner', 'l1', {});
    await expect(service.approveLeaveRequest('owner', 'l1', {})).rejects.toThrow(
      BadRequestException,
    );
    expect(fake.balances[0].usedDays).toBe(3);
  });

  it('concurrent approve loses the claim and does not touch the balance', async () => {
    seed(fake.requests);
    // Both callers pass the read-check; only one claim may succeed.
    const [a, b] = await Promise.allSettled([
      service.approveLeaveRequest('owner', 'l1', {}),
      service.approveLeaveRequest('owner', 'l1', {}),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    const rejected = [a, b].find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect([ConflictException, BadRequestException].some((E) => rejected.reason instanceof E)).toBe(true);
    expect(fake.balances[0].usedDays).toBe(3);
  });

  it('reject after approve restores days exactly once', async () => {
    seed(fake.requests);
    await service.approveLeaveRequest('owner', 'l1', {});
    await service.rejectLeaveRequest('owner', 'l1', { rejectionReason: 'x' });
    expect(fake.balances[0].usedDays).toBe(0);
    expect(fake.requests[0].status).toBe('REJECTED');
    await expect(
      service.rejectLeaveRequest('owner', 'l1', { rejectionReason: 'x' }),
    ).rejects.toThrow(BadRequestException);
    expect(fake.balances[0].usedDays).toBe(0);
  });

  it('cancel of an approved request restores days; second cancel is refused', async () => {
    seed(fake.requests);
    await service.approveLeaveRequest('owner', 'l1', {});
    await service.cancelMyLeaveRequest('u1', 'l1');
    expect(fake.balances[0].usedDays).toBe(0);
    await expect(service.cancelMyLeaveRequest('u1', 'l1')).rejects.toThrow(
      BadRequestException,
    );
    expect(fake.balances[0].usedDays).toBe(0);
  });

  it('cancel of a pending request does not touch balances', async () => {
    seed(fake.requests);
    await service.cancelMyLeaveRequest('u1', 'l1');
    expect(fake.requests[0].status).toBe('CANCELLED');
    expect(fake.balances).toHaveLength(0);
  });

  it('cancel loses the claim when status changed after the read', async () => {
    seed(fake.requests);
    const orig = fake.prisma.leaveRequest.findUnique;
    fake.prisma.leaveRequest.findUnique = async (a: any) => {
      const r = await orig(a);
      // simulate another actor rejecting between read and claim
      if (r && r.status === 'PENDING') {
        const snapshot = { ...r };
        r.status = 'REJECTED';
        return snapshot;
      }
      return r;
    };
    await expect(service.cancelMyLeaveRequest('u1', 'l1')).rejects.toThrow(
      ConflictException,
    );
    expect(fake.requests[0].status).toBe('REJECTED');
  });

  it('cannot cancel someone else\'s request', async () => {
    seed(fake.requests);
    await expect(service.cancelMyLeaveRequest('intruder', 'l1')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('owner of another pharmacy cannot approve', async () => {
    seed(fake.requests, 'PENDING', { pharmacyId: 'other' });
    await expect(service.approveLeaveRequest('owner', 'l1', {})).rejects.toThrow(
      ForbiddenException,
    );
    expect(fake.requests[0].status).toBe('PENDING');
  });

  it('writes audit entries for approve, reject and cancel', async () => {
    seed(fake.requests);
    await service.approveLeaveRequest('owner', 'l1', {});
    await service.rejectLeaveRequest('owner', 'l1', { rejectionReason: 'x' });
    seed(fake.requests, 'PENDING', { id: 'l2' });
    await service.cancelMyLeaveRequest('u1', 'l2');
    const actions = audit.log.mock.calls.map((c) => c[0].action);
    expect(actions).toEqual(['LEAVE_APPROVED', 'LEAVE_REJECTED', 'LEAVE_CANCELLED']);
    expect(audit.log.mock.calls[0][0]).toMatchObject({
      actorId: 'owner',
      targetType: 'LeaveRequest',
      targetId: 'l1',
    });
  });
});
