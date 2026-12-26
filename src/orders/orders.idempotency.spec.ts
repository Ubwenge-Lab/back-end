import 'reflect-metadata';
import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  OrdersService,
  fingerprintOrderRequest,
  IDEMPOTENCY_WINDOW_MS,
} from './orders.service';
import { OrdersController } from './orders.controller';

const KEY = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const dto: any = {
  pharmacyId: 'ph1',
  branchId: 'b1',
  type: 'PICKUP',
  paymentMethod: 'CASH',
  items: [
    { medicationId: 'm2', quantity: 1 },
    { medicationId: 'm1', quantity: 2 },
  ],
};

describe('fingerprintOrderRequest', () => {
  it('ignores key order, item order and undefined fields; differs on content', () => {
    const a = fingerprintOrderRequest(dto);
    const b = fingerprintOrderRequest({
      paymentMethod: 'CASH',
      deliveryAddress: undefined,
      items: [
        { quantity: 2, medicationId: 'm1' },
        { quantity: 1, medicationId: 'm2' },
      ],
      type: 'PICKUP',
      branchId: 'b1',
      pharmacyId: 'ph1',
    } as any);
    expect(a).toBe(b);
    expect(
      fingerprintOrderRequest({
        ...dto,
        items: [{ medicationId: 'm1', quantity: 3 }],
      }),
    ).not.toBe(a);
  });
});

function makeService(prisma: any) {
  const patients: any = {
    findByUserId: jest.fn().mockResolvedValue({ id: 'pat1' }),
  };
  return new OrdersService(
    prisma,
    patients,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

describe('OrdersService.create idempotency', () => {
  it('replays the original order for a live key with the same body, creating nothing', async () => {
    const prisma: any = {
      orderIdempotencyKey: {
        findUnique: jest.fn().mockResolvedValue({
          requestHash: fingerprintOrderRequest(dto),
          orderId: 'o1',
          createdAt: new Date(),
        }),
      },
      order: { findUnique: jest.fn().mockResolvedValue({ id: 'o1' }) },
      $transaction: jest.fn(),
    };
    const out = await makeService(prisma).create('u1', dto, KEY);
    expect(out).toEqual({ id: 'o1' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns 422 for the same key with a different body', async () => {
    const prisma: any = {
      orderIdempotencyKey: {
        findUnique: jest.fn().mockResolvedValue({
          requestHash: 'other',
          orderId: 'o1',
          createdAt: new Date(),
        }),
      },
      $transaction: jest.fn(),
    };
    await expect(
      makeService(prisma).create('u1', dto, KEY),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('ignores a claim older than 24h (falls through to creation)', async () => {
    const prisma: any = {
      orderIdempotencyKey: {
        findUnique: jest.fn().mockResolvedValue({
          requestHash: 'other',
          orderId: 'o1',
          createdAt: new Date(Date.now() - IDEMPOTENCY_WINDOW_MS - 1000),
        }),
      },
      branch: {
        findUnique: jest.fn().mockResolvedValue({ pharmacyId: 'ph1' }),
      },
      prescription: { findUnique: jest.fn() },
      $transaction: jest.fn(),
    };
    const svc: any = makeService(prisma);
    svc.pharmaciesService = {
      findById: jest.fn().mockResolvedValue({ id: 'ph1', status: 'APPROVED' }),
    };
    prisma.$transaction.mockRejectedValue(new Error('reached tx'));
    await expect(svc.create('u1', dto, KEY)).rejects.toThrow('reached tx');
  });

  it('on a unique-constraint loss to a concurrent twin, returns the winner order', async () => {
    const hash = fingerprintOrderRequest(dto);
    const find = jest
      .fn()
      .mockResolvedValueOnce(null) // pre-check: nothing yet
      .mockResolvedValueOnce({
        requestHash: hash,
        orderId: 'winner',
        createdAt: new Date(),
      });
    const prisma: any = {
      branch: {
        findUnique: jest.fn().mockResolvedValue({ pharmacyId: 'ph1' }),
      },
      orderIdempotencyKey: { findUnique: find },
      order: { findUnique: jest.fn().mockResolvedValue({ id: 'winner' }) },
      $transaction: jest.fn().mockRejectedValue(
        Object.assign(new Error('unique'), {
          code: 'P2002',
          meta: { target: ['userId', 'key'] },
        }),
      ),
    };
    const svc: any = makeService(prisma);
    svc.pharmaciesService = {
      findById: jest.fn().mockResolvedValue({ id: 'ph1', status: 'APPROVED' }),
    };
    expect(await svc.create('u1', dto, KEY)).toEqual({ id: 'winner' });
  });

  it('does not treat other unique violations (e.g. prescription) as a replay, answers 409', async () => {
    const prisma: any = {
      branch: {
        findUnique: jest.fn().mockResolvedValue({ pharmacyId: 'ph1' }),
      },
      orderIdempotencyKey: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn().mockRejectedValue(
        Object.assign(new Error('unique'), {
          code: 'P2002',
          meta: { target: ['prescriptionId'] },
        }),
      ),
    };
    const svc: any = makeService(prisma);
    svc.pharmaciesService = {
      findById: jest.fn().mockResolvedValue({ id: 'ph1', status: 'APPROVED' }),
    };
    await expect(svc.create('u1', dto, KEY)).rejects.toThrow(
      'already been used',
    );
  });

  it('without a key, never touches the idempotency table', async () => {
    const prisma: any = {
      branch: {
        findUnique: jest.fn().mockResolvedValue({ pharmacyId: 'ph1' }),
      },
      orderIdempotencyKey: { findUnique: jest.fn() },
      $transaction: jest.fn().mockRejectedValue(new Error('reached tx')),
    };
    const svc: any = makeService(prisma);
    svc.pharmaciesService = {
      findById: jest.fn().mockResolvedValue({ id: 'ph1', status: 'APPROVED' }),
    };
    await expect(svc.create('u1', dto)).rejects.toThrow('reached tx');
    expect(prisma.orderIdempotencyKey.findUnique).not.toHaveBeenCalled();
  });
});

describe('OrdersController Idempotency-Key header', () => {
  it('rejects a non-UUID key with 400 and passes a valid one through', () => {
    const create = jest.fn().mockReturnValue('ok');
    const c = new OrdersController({ create } as any);
    expect(() => c.create({ user: { sub: 'u1' } }, dto, 'not-a-uuid')).toThrow(
      BadRequestException,
    );
    expect(c.create({ user: { sub: 'u1' } }, dto, KEY)).toBe('ok');
    expect(create).toHaveBeenCalledWith('u1', dto, KEY);
    c.create({ user: { sub: 'u1' } }, dto);
    expect(create).toHaveBeenLastCalledWith('u1', dto, undefined);
  });
});
