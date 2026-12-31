// backend/src/pos/pos.service.spec.ts
// UGANDA — Task E: first unit tests for the hardened POS service.
// Mocked persistence layer: no real DB (CTO hard rule).

import { Test } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PosService } from './pos.service';
import { PrismaService } from '../prisma/prisma.service';
import { StaffService } from '../staff/staff.service';
import { AuditService } from '../audit/audit.service';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hashSync: jest.fn(() => 'dummy'),
}));

describe('PosService', () => {
  let service: PosService;
  let prisma: any;
  let staffService: any;
  let auditService: any;

  const med = {
    id: 'm1',
    name: 'Paracetamol 500mg',
    price: 2500,
    quantity: 10,
    branchId: 'b1',
  };

  const makeTx = (overrides: Record<string, unknown> = {}) => ({
    medication: {
      findFirst: jest.fn().mockResolvedValue(med),
      findUnique: jest.fn().mockResolvedValue({ quantity: 3 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    posSale: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue(fakeSale()),
    },
    ...overrides,
  });

  function fakeSale() {
    return {
      id: 'sale-1',
      saleNumber: 'POS-20260803-0001',
      branchId: 'b1',
      staffId: 'u1',
      patientName: null,
      patientPhone: null,
      patientId: null,
      prescriptionId: null,
      notes: null,
      subtotal: new Prisma.Decimal(5000),
      discount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(5000),
      paymentMethod: 'CASH',
      amountReceived: new Prisma.Decimal(5000),
      change: new Prisma.Decimal(0),
      createdAt: new Date('2026-08-03T10:00:00Z'),
      items: [
        {
          id: 'i1',
          medicationId: 'm1',
          name: 'Paracetamol 500mg',
          quantity: 2,
          unitPrice: new Prisma.Decimal(2500),
          total: new Prisma.Decimal(5000),
        },
      ],
      branch: { name: 'Branch 1', address: 'Kampala', phone: '2567...' },
    };
  }

  const dto = {
    items: [{ medicationId: 'm1', quantity: 2 }],
    paymentMethod: 'CASH',
    amountReceived: 5000,
    discount: 0,
  };

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn((cb: any) => cb(makeTx())),
      branch: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({
          managerId: 'mgr-user',
          pharmacyId: 'ph1',
          pharmacy: { userId: 'owner-user', posDiscountCapPercent: new Prisma.Decimal(10) },
        }),
      },
      pharmacy: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      staff: { findUnique: jest.fn().mockResolvedValue(null) },
      auditLog: { count: jest.fn().mockResolvedValue(0) },
      prescription: { findUnique: jest.fn().mockResolvedValue(null) },
      posSale: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    staffService = {
      findByUserId: jest.fn().mockResolvedValue({ branchId: 'b1' }),
    };
    auditService = {
      log: jest.fn().mockResolvedValue(undefined),
    };
    const configService = { get: jest.fn().mockReturnValue(undefined) };

    const module = await Test.createTestingModule({
      providers: [
        PosService,
        { provide: PrismaService, useValue: prisma },
        { provide: StaffService, useValue: staffService },
        { provide: AuditService, useValue: auditService },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get(PosService);
  });

  describe('createSale', () => {
    it('completes a sale: atomic decrement, Decimal totals, receipt, audit trail', async () => {
      const tx = makeTx();
      prisma.$transaction = jest.fn((cb: any) => cb(tx));

      const result = await service.createSale('u1', dto as any);

      expect(result.saleNumber).toBe('POS-20260803-0001');
      expect(result.receipt.total).toBe(5000);
      expect(result.receipt.receiptType).toBe('WALK_IN_POS');
      expect(result.receipt.taxAmount).toBe(0);

      // Atomic stock guard: the decrement WHERE must include quantity gte
      expect(tx.medication.updateMany).toHaveBeenCalledWith({
        where: { id: 'm1', branchId: 'b1', quantity: { gte: 2 } },
        data: { quantity: { decrement: 2 } },
      });

      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'POS_SALE', outcome: 'SUCCESS' }),
      );
      expect(auditService.log.mock.calls[0][0].metadata.saleNumber).toBe('POS-20260803-0001');
    });

    it('rejects oversell: atomic updateMany returns 0 → BadRequest, no sale, no audit', async () => {
      prisma.$transaction = jest.fn((cb: any) =>
        cb(
          makeTx({
            medication: {
              findFirst: jest.fn().mockResolvedValue(med),
              findUnique: jest.fn().mockResolvedValue({ quantity: 1 }),
              updateMany: jest.fn().mockResolvedValue({ count: 0 }), // not enough stock
            },
          }),
        ),
      );

      await expect(service.createSale('u1', dto as any)).rejects.toThrow(
        BadRequestException,
      );
      expect(auditService.log).not.toHaveBeenCalled();
    });

    it('rejects when amount received is below the total', async () => {
      await expect(
        service.createSale('u1', { ...dto, amountReceived: 1000 } as any),
      ).rejects.toThrow(BadRequestException);
      expect(auditService.log).not.toHaveBeenCalled();
    });

    it('retries with the next sequence number when saleNumber collides (P2002)', async () => {
      const tx = makeTx();
      let calls = 0;
      tx.posSale.create = jest.fn().mockImplementation(() => {
        calls++;
        if (calls === 1) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: '6.0.0',
          });
        }
        return fakeSale();
      });
      prisma.$transaction = jest.fn((cb: any) => cb(tx));

      const result = await service.createSale('u1', dto as any);

      expect(calls).toBe(2);
      // second attempt used count + 1 + attempt(1) => '0002' (with today's date)
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      expect(tx.posSale.create.mock.calls[1][0].data.saleNumber).toBe(`POS-${today}-0002`);
      expect(result.receipt).toBeDefined();
    });

    it('rejects a non-APPROVED prescriptionId', async () => {
      prisma.prescription.findUnique = jest.fn().mockResolvedValue({
        id: 'rx1',
        status: 'PENDING',
      });

      await expect(
        service.createSale('u1', { ...dto, prescriptionId: 'rx1' } as any),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getDailySummary', () => {
    it('returns revenue, counts and branchId', async () => {
      prisma.posSale.findMany = jest.fn().mockResolvedValue([
        { total: new Prisma.Decimal(5000), items: [{ quantity: 2 }] },
        { total: new Prisma.Decimal(2500), items: [{ quantity: 1 }, { quantity: 1 }] },
      ]);

      const summary = await service.getDailySummary('u1', '2026-08-03');

      expect(summary.branchId).toBe('b1');
      expect(summary.totalTransactions).toBe(2);
      expect(summary.totalItemsSold).toBe(4);
      expect(summary.totalRevenue.toString()).toBe('7500');
    });
  });

  describe('tenant scope and money guards', () => {
    it('getSaleById only looks up sales of the caller branch', async () => {
      prisma.posSale.findFirst = jest.fn().mockResolvedValue(null);
      await expect(service.getSaleById('u1', 'sale-other')).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.posSale.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'sale-other', branchId: 'b1' } }),
      );
    });

    it('rejects a discount larger than the subtotal', async () => {
      prisma.$transaction = jest.fn((cb: any) => cb(makeTx()));
      await expect(
        service.createSale('u1', { ...dto, discount: 999999 } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a prescription tagged to another branch', async () => {
      prisma.prescription.findUnique = jest
        .fn()
        .mockResolvedValue({ id: 'rx', status: 'APPROVED', branchId: 'b2' });
      await expect(
        service.createSale('u1', { ...dto, prescriptionId: 'rx' } as any),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // ────────────────────────────────────────────────────────────
  describe('regression: money maths for existing flows', () => {
    const cases = [
      // subtotal, discount, received -> total, change
      { price: 2500, qty: 2, discount: 0, received: 5000, total: 5000, change: 0 },
      { price: 1250, qty: 3, discount: 0, received: 5000, total: 3750, change: 1250 },
      { price: 999.99, qty: 3, discount: 0, received: 3000, total: 2999.97, change: 0.03 },
    ];
    it.each(cases)('price $price x $qty, discount $discount', async (c) => {
      const tx = makeTx({
        medication: {
          findFirst: jest.fn().mockResolvedValue({ ...med, price: c.price }),
          findUnique: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      });
      prisma.$transaction = jest.fn((cb: any) => cb(tx));
      await service.createSale('u1', {
        items: [{ medicationId: 'm1', quantity: c.qty }],
        paymentMethod: 'CASH',
        amountReceived: c.received,
        discount: c.discount,
      } as any);
      const data = tx.posSale.create.mock.calls[0][0].data;
      expect(data.total.toString()).toBe(String(c.total));
      expect(data.change.toString()).toBe(String(c.change));
      expect(data.discount.toString()).toBe('0');
      expect(data.discountReason).toBeNull();
      expect(data.rxBasis).toBeNull();
      expect(tx.medication.updateMany).toHaveBeenCalledWith({
        where: { id: 'm1', branchId: 'b1', quantity: { gte: c.qty } },
        data: { quantity: { decrement: c.qty } },
      });
    });

    it('applies the tax line on the total with the existing rounding', async () => {
      const configService = { get: jest.fn().mockReturnValue('0.18') };
      const svc = new PosService(prisma, staffService, auditService, configService as any);
      const tx = makeTx();
      prisma.$transaction = jest.fn((cb: any) => cb(tx));
      tx.posSale.create.mockResolvedValue({
        ...fakeSale(),
        total: new Prisma.Decimal(3333.33),
        subtotal: new Prisma.Decimal(3333.33),
      });
      const res = await svc.createSale('u1', dto as any);
      expect(res.receipt.taxAmount).toBe(600); // 3333.33 x 0.18 = 599.9994 -> 600.00
    });
  });

  // ────────────────────────────────────────────────────────────
  describe('discount cap, reason and approval', () => {
    const approvalFor = () => ({ email: 'Boss@Example.com', password: ['pw', String(Date.now())].join('-') });
    const sale = (discount: number, extra: Record<string, unknown> = {}) => ({
      ...dto,
      discount,
      ...extra,
    });
    // subtotal is 5000 (2 x 2500): cap 10% = 500
    let tx: any;
    beforeEach(() => {
      tx = makeTx();
      prisma.$transaction = jest.fn((cb: any) => cb(tx));
    });

    it('allows a discount at the cap with a reason, and records percent, reason and seller as approver', async () => {
      tx.posSale.create.mockResolvedValue({
        ...fakeSale(),
        discount: new Prisma.Decimal(500),
        total: new Prisma.Decimal(4500),
        discountPercent: new Prisma.Decimal(10),
        discountReason: 'Loyal customer',
        discountApprovedById: 'u1',
      });
      await service.createSale(
        'u1',
        sale(500, { discountReason: ' Loyal customer ', amountReceived: 4500 }) as any,
        'CASHIER',
      );
      const data = tx.posSale.create.mock.calls[0][0].data;
      expect(data.total.toString()).toBe('4500');
      expect(data.discountPercent.toString()).toBe('10');
      expect(data.discountReason).toBe('Loyal customer');
      expect(data.discountApprovedById).toBe('u1');
      const actions = auditService.log.mock.calls.map((c: any[]) => c[0].action);
      expect(actions).toEqual(['POS_SALE', 'POS_DISCOUNT']);
      expect(auditService.log.mock.calls[1][0].metadata).toMatchObject({
        amount: '500',
        percent: '10',
        reason: 'Loyal customer',
        approvedById: 'u1',
        selfApproved: true,
      });
    });

    it('refuses any discount without a reason', async () => {
      await expect(
        service.createSale('u1', sale(100, { amountReceived: 4900 }) as any, 'CASHIER'),
      ).rejects.toMatchObject({ response: { code: 'DISCOUNT_REASON_REQUIRED' } });
      await expect(
        service.createSale('u1', sale(100, { discountReason: ' ab ', amountReceived: 4900 }) as any, 'CASHIER'),
      ).rejects.toMatchObject({ response: { code: 'DISCOUNT_REASON_REQUIRED' } });
    });

    it('asks a cashier for manager approval above the cap (one franc over)', async () => {
      await expect(
        service.createSale(
          'u1',
          sale(501, { discountReason: 'Friend', amountReceived: 4499 }) as any,
          'CASHIER',
        ),
      ).rejects.toMatchObject({
        response: { code: 'DISCOUNT_APPROVAL_REQUIRED', capPercent: 10, requestedPercent: 10.02 },
      });
      expect(auditService.log).not.toHaveBeenCalled();
    });

    it('accepts the branch manager approval and records who approved', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'mgr-user',
        role: 'BRANCH_MANAGER',
        password: 'h',
        isActive: true,
      });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      tx.posSale.create.mockResolvedValue({
        ...fakeSale(),
        discount: new Prisma.Decimal(1000),
        total: new Prisma.Decimal(4000),
        discountPercent: new Prisma.Decimal(20),
        discountReason: 'Staff family',
        discountApprovedById: 'mgr-user',
      });
      await service.createSale(
        'u1',
        sale(1000, {
          discountReason: 'Staff family',
          amountReceived: 4000,
          approval: approvalFor(),
        }) as any,
        'CASHIER',
      );
      const data = tx.posSale.create.mock.calls[0][0].data;
      expect(data.discountApprovedById).toBe('mgr-user');
      expect(data.discountPercent.toString()).toBe('20');
      expect(prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'boss@example.com' } }),
      );
      expect(auditService.log.mock.calls[1][0].metadata.selfApproved).toBe(false);
    });

    it('accepts the pharmacy owner as approver but not a manager of another branch', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      prisma.user.findUnique.mockResolvedValue({
        id: 'owner-user',
        role: 'PHARMACY',
        password: 'h',
        isActive: true,
      });
      await service.createSale(
        'u1',
        sale(1000, { discountReason: 'Promo', amountReceived: 4000, approval: approvalFor() }) as any,
        'PHARMACIST',
      );
      expect(tx.posSale.create.mock.calls[0][0].data.discountApprovedById).toBe('owner-user');

      prisma.user.findUnique.mockResolvedValue({
        id: 'other-mgr',
        role: 'BRANCH_MANAGER',
        password: 'h',
        isActive: true,
      });
      await expect(
        service.createSale(
          'u1',
          sale(1000, { discountReason: 'Promo', amountReceived: 4000, approval: approvalFor() }) as any,
          'PHARMACIST',
        ),
      ).rejects.toMatchObject({ response: { code: 'APPROVAL_INVALID' } });
    });

    it.each([
      ['wrong password', { id: 'mgr-user', role: 'BRANCH_MANAGER', isActive: true }, false],
      ['a cashier as approver', { id: 'c2', role: 'CASHIER', isActive: true }, true],
      ['a deactivated manager', { id: 'mgr-user', role: 'BRANCH_MANAGER', isActive: false }, true],
      ['an unknown email', null, true],
    ])('rejects %s, audits the failure and keeps stock untouched', async (_n, user, pwOk) => {
      prisma.user.findUnique.mockResolvedValue(user && { ...user, password: 'h' });
      (bcrypt.compare as jest.Mock).mockResolvedValue(pwOk);
      await expect(
        service.createSale(
          'u1',
          sale(1000, { discountReason: 'Promo', amountReceived: 4000, approval: approvalFor() }) as any,
          'CASHIER',
        ),
      ).rejects.toMatchObject({ response: { code: 'APPROVAL_INVALID' } });
      expect(tx.posSale.create).not.toHaveBeenCalled();
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'POS_APPROVAL_FAILED', outcome: 'FAILURE' }),
      );
      // the password is never written to the audit trail
      expect(JSON.stringify(auditService.log.mock.calls)).not.toContain(approvalFor().password.slice(0, 3) + String(Date.now()).slice(0, 4));
    });

    it('locks approvals after repeated failures', async () => {
      prisma.auditLog.count.mockResolvedValue(5);
      await expect(
        service.createSale(
          'u1',
          sale(1000, { discountReason: 'Promo', amountReceived: 4000, approval: approvalFor() }) as any,
          'CASHIER',
        ),
      ).rejects.toMatchObject({ status: 429, response: { code: 'APPROVAL_LOCKED' } });
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('lets a branch manager give a discount above the cap on their own authority, with reason', async () => {
      tx.posSale.create.mockResolvedValue({
        ...fakeSale(),
        discount: new Prisma.Decimal(2000),
        total: new Prisma.Decimal(3000),
        discountPercent: new Prisma.Decimal(40),
        discountReason: 'Expiry soon',
        discountApprovedById: 'mgr-user',
      });
      await service.createSale(
        'mgr-user',
        sale(2000, { discountReason: 'Expiry soon', amountReceived: 3000 }) as any,
        'BRANCH_MANAGER',
      );
      expect(tx.posSale.create.mock.calls[0][0].data.discountApprovedById).toBe('mgr-user');
      expect(auditService.log.mock.calls[1][0].metadata.selfApproved).toBe(true);
    });

    it('uses the pharmacy cap: 0 percent means every discount needs approval, 100 allows all', async () => {
      const ctx = (cap: number) => ({
        managerId: 'mgr-user',
        pharmacyId: 'ph1',
        pharmacy: { userId: 'owner-user', posDiscountCapPercent: new Prisma.Decimal(cap) },
      });
      prisma.branch.findUnique.mockResolvedValue(ctx(0));
      await expect(
        service.createSale('u1', sale(1, { discountReason: 'Test', amountReceived: 5000 }) as any, 'CASHIER'),
      ).rejects.toMatchObject({ response: { code: 'DISCOUNT_APPROVAL_REQUIRED' } });
      prisma.branch.findUnique.mockResolvedValue(ctx(100));
      await service.createSale('u1', sale(5000, { discountReason: 'Test', amountReceived: 0 }) as any, 'CASHIER');
      expect(tx.posSale.create.mock.calls[0][0].data.total.toString()).toBe('0');
    });
  });

  // ────────────────────────────────────────────────────────────
  describe('prescription-only items', () => {
    const rxMed = { ...med, requiresPrescription: true };
    let tx: any;
    beforeEach(() => {
      tx = makeTx({
        medication: {
          findFirst: jest.fn().mockResolvedValue(rxMed),
          findUnique: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      });
      prisma.$transaction = jest.fn((cb: any) => cb(tx));
    });

    it('refuses a cashier selling a prescription-only item with nothing on file', async () => {
      await expect(service.createSale('u1', dto as any, 'CASHIER')).rejects.toMatchObject({
        response: { code: 'RX_REQUIRED', items: ['Paracetamol 500mg'] },
      });
      expect(tx.posSale.create).not.toHaveBeenCalled();
    });

    it('a cashier cannot self-confirm', async () => {
      await expect(
        service.createSale('u1', { ...dto, pharmacistConfirmed: true } as any, 'CASHIER'),
      ).rejects.toMatchObject({ response: { code: 'RX_REQUIRED' } });
    });

    it('accepts an approved prescription reference', async () => {
      prisma.prescription.findUnique.mockResolvedValue({ id: 'rx1', status: 'APPROVED', branchId: 'b1' });
      tx.posSale.create.mockResolvedValue({ ...fakeSale(), prescriptionId: 'rx1', rxBasis: 'PRESCRIPTION', rxConfirmedById: 'u1' });
      await service.createSale('u1', { ...dto, prescriptionId: 'rx1' } as any, 'CASHIER');
      const data = tx.posSale.create.mock.calls[0][0].data;
      expect(data.rxBasis).toBe('PRESCRIPTION');
      expect(data.prescriptionId).toBe('rx1');
      expect(auditService.log.mock.calls[0][0].metadata.prescriptionOnly).toMatchObject({ basis: 'PRESCRIPTION' });
    });

    it('accepts a confirmation by a pharmacist seller and records who', async () => {
      tx.posSale.create.mockResolvedValue({ ...fakeSale(), rxBasis: 'PHARMACIST', rxConfirmedById: 'u1' });
      await service.createSale('u1', { ...dto, pharmacistConfirmed: true } as any, 'PHARMACIST');
      const data = tx.posSale.create.mock.calls[0][0].data;
      expect(data.rxBasis).toBe('PHARMACIST');
      expect(data.rxConfirmedById).toBe('u1');
    });

    it('accepts a cashier sale confirmed by a pharmacist of this branch signing in', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'ph-user', role: 'PHARMACIST', password: 'h', isActive: true });
      prisma.staff.findUnique.mockResolvedValue({ branchId: 'b1' });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      await service.createSale(
        'u1',
        { ...dto, pharmacistConfirmed: true, approval: { email: 'p@example.com', password: ['x', 'y'].join('') } } as any,
        'CASHIER',
      );
      expect(tx.posSale.create.mock.calls[0][0].data.rxConfirmedById).toBe('ph-user');
    });

    it('rejects a pharmacist from another branch', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'ph-user', role: 'PHARMACIST', password: 'h', isActive: true });
      prisma.staff.findUnique.mockResolvedValue({ branchId: 'b2' });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      await expect(
        service.createSale(
          'u1',
          { ...dto, pharmacistConfirmed: true, approval: { email: 'p@example.com', password: ['x', 'y'].join('') } } as any,
          'CASHIER',
        ),
      ).rejects.toMatchObject({ response: { code: 'APPROVAL_INVALID' } });
    });

    it('does not ask for anything on over-the-counter items', async () => {
      tx.medication.findFirst.mockResolvedValue(med);
      await service.createSale('u1', dto as any, 'CASHIER');
      expect(tx.posSale.create.mock.calls[0][0].data.rxBasis).toBeNull();
    });
  });

  // ────────────────────────────────────────────────────────────
  describe('settings', () => {
    it('counter staff can read the cap but not change it', async () => {
      const read = await service.getSettings('u1', 'CASHIER');
      expect(read).toEqual({ discountCapPercent: 10, canEdit: false });
      await expect(
        service.updateSettings('u1', 'CASHIER', { discountCapPercent: 50 }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.updateSettings('u1', 'PHARMACIST', { discountCapPercent: 50 }),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.pharmacy.update).not.toHaveBeenCalled();
    });

    it('a branch manager changes the cap and it is audited with old and new value', async () => {
      const res = await service.updateSettings('mgr-user', 'BRANCH_MANAGER', { discountCapPercent: 15 });
      expect(res).toEqual({ discountCapPercent: 15, canEdit: true });
      expect(prisma.pharmacy.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'ph1' } }),
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'POS_SETTINGS_UPDATED',
          metadata: { discountCapPercent: { from: 10, to: 15 } },
        }),
      );
    });

    it('the pharmacy owner changes the cap for their pharmacy', async () => {
      prisma.pharmacy.findUnique.mockResolvedValue({ id: 'ph9', posDiscountCapPercent: new Prisma.Decimal(5) });
      await service.updateSettings('owner-user', 'PHARMACY', { discountCapPercent: 20 });
      expect(prisma.pharmacy.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'ph9' } }),
      );
    });
  });
});
