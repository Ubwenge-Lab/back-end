import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ClaimStatus } from '@prisma/client';
import { ClaimsService } from './claims.service';
import { Role } from '../common/constants/role.enum';

/**
 * Daybreak C2: a Hospital A admin must not be able to reconcile Hospital B's
 * claim. The prisma mock honours the `where` clause (id + invoice.hospitalId),
 * so these tests fail if the ownership predicate is dropped.
 */
describe('ClaimsService.reconcile (Daybreak C2)', () => {
  let rows: { claims: any[]; invoices: any[] };
  let prisma: any;
  let audit: { log: jest.Mock };
  let service: ClaimsService;

  const adminA = { sub: 'user-A', role: Role.HOSPITAL_ADMIN, email: 'a@x.rw' };
  const adminB = { sub: 'user-B', role: Role.HOSPITAL_ADMIN, email: 'b@x.rw' };
  const superAdmin = { sub: 'user-S', role: Role.SUPER_ADMIN };

  beforeEach(() => {
    rows = {
      claims: [
        {
          id: 'claim-A',
          invoiceId: 'inv-A',
          claimAmount: 1000,
          status: ClaimStatus.PENDING,
          settledAmount: null,
          difference: null,
        },
        {
          id: 'claim-B',
          invoiceId: 'inv-B',
          claimAmount: 5000,
          status: ClaimStatus.PENDING,
          settledAmount: null,
          difference: null,
        },
      ],
      invoices: [
        { id: 'inv-A', hospitalId: 'hosp-A', paymentStatus: 'PENDING' },
        { id: 'inv-B', hospitalId: 'hosp-B', paymentStatus: 'PENDING' },
      ],
    };
    const inv = (id: string) => rows.invoices.find((i) => i.id === id);
    const tx = {
      insuranceClaim: {
        findFirst: jest.fn(async ({ where }: any) => {
          const c = rows.claims.find(
            (c) =>
              c.id === where.id &&
              (!where.invoice ||
                inv(c.invoiceId).hospitalId === where.invoice.hospitalId),
          );
          return c ? { ...c, invoice: inv(c.invoiceId) } : null;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const c = rows.claims.find(
            (c) => c.id === where.id && c.status !== where.status.not,
          );
          if (c) Object.assign(c, data);
          return { count: c ? 1 : 0 };
        }),
        findUniqueOrThrow: jest.fn(async ({ where }: any) =>
          rows.claims.find((c) => c.id === where.id),
        ),
      },
      hospitalInvoice: {
        update: jest.fn(async ({ where, data }: any) =>
          Object.assign(inv(where.id), data),
        ),
      },
    };
    prisma = {
      $transaction: jest.fn((cb) => cb(tx)),
      hospital: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.userId === 'user-A'
            ? { id: 'hosp-A' }
            : where.userId === 'user-B'
              ? { id: 'hosp-B' }
              : null,
        ),
      },
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    service = new ClaimsService(prisma, audit as any);
  });

  const snapshot = () => JSON.stringify(rows);

  it("Hospital A admin cannot reconcile Hospital B's claim: 404, rows unchanged, no audit", async () => {
    const before = snapshot();
    await expect(
      service.reconcile(adminA, 'claim-B', { settledAmount: 5000 }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(snapshot()).toBe(before);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('an out-of-scope claim is indistinguishable from a missing one', async () => {
    const outOfScope = await service
      .reconcile(adminA, 'claim-B', { settledAmount: 1 })
      .catch((e) => e.message);
    const missing = await service
      .reconcile(adminA, 'no-such-claim', { settledAmount: 1 })
      .catch((e) => e.message);
    expect(outOfScope).toBe(missing);
  });

  it('reconciles an in-scope claim, updates the invoice and audits it', async () => {
    const res = await service.reconcile(adminA, 'claim-A', {
      settledAmount: 1000,
    });
    expect(res.claim.status).toBe(ClaimStatus.PAID);
    expect(rows.invoices[0].paymentStatus).toBe('PAID');
    expect(rows.claims[1].status).toBe(ClaimStatus.PENDING); // B untouched
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CLAIM_RECONCILED',
        targetId: 'claim-A',
        actorId: 'user-A',
        metadata: expect.objectContaining({
          hospitalId: 'hosp-A',
          previousStatus: ClaimStatus.PENDING,
          settledAmount: 1000,
        }),
      }),
    );
    // internal bookkeeping must not leak into the API response
    expect(res).not.toHaveProperty('hospitalId');
    expect(res).not.toHaveProperty('previousStatus');
  });

  it('SUPER_ADMIN may reconcile any hospital claim', async () => {
    const res = await service.reconcile(superAdmin, 'claim-B', {
      settledAmount: 5000,
    });
    expect(res.claim.status).toBe(ClaimStatus.PAID);
  });

  it('a hospital admin with no hospital record is refused', async () => {
    await expect(
      service.reconcile({ sub: 'ghost', role: Role.HOSPITAL_ADMIN }, 'claim-A', {
        settledAmount: 1,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('any other role is refused even if the guard is bypassed', async () => {
    await expect(
      service.reconcile({ sub: 'p', role: Role.PATIENT }, 'claim-A', {
        settledAmount: 1,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a claim cannot be settled twice (conditional write)', async () => {
    await service.reconcile(adminA, 'claim-A', { settledAmount: 1000 });
    await expect(
      service.reconcile(adminA, 'claim-A', { settledAmount: 1 }),
    ).rejects.toThrow(/already been fully reconciled/);
    expect(rows.claims[0].settledAmount).toBe(1000);
  });

  it('findAll stays scoped to the caller hospital', async () => {
    prisma.insuranceClaim = { findMany: jest.fn().mockResolvedValue([]) };
    await service.findAll(adminB, {} as any);
    expect(prisma.insuranceClaim.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ invoice: { hospitalId: 'hosp-B' } }),
      }),
    );
  });
});
