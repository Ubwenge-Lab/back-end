import 'reflect-metadata';
import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ScansService } from './scans.service';
import { ScansController } from './scans.controller';
import {
  IDEMPOTENCY_WINDOW_MS,
  fingerprintBody,
  sha256Hex,
} from '../common/idempotency/idempotency.util';

const KEY = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const RX = '11111111-1111-4111-8111-111111111111';
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('some-image-bytes'),
]);
const other = Buffer.concat([png, Buffer.from('x')]);
const caller = { sub: 'u1', role: 'PATIENT' };
const hashOf = (buf: Buffer, rx: string | null = null) =>
  fingerprintBody({ sha256: sha256Hex(buf), prescriptionId: rx });

function build(o: { claim?: any; claimAfterFailure?: any; createClaimError?: any; scanDeleted?: boolean; createScanError?: any } = {}) {
  let reads = 0;
  const tx: any = {
    scanIdempotencyKey: {
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async () => {
        if (o.createClaimError) throw o.createClaimError;
      }),
      update: jest.fn(async () => undefined),
    },
    prescriptionScan: {
      create: jest.fn(async () => {
        if (o.createScanError) throw o.createScanError;
        return { id: 'new' };
      }),
    },
  };
  const prisma: any = {
    patient: { findUnique: jest.fn(async () => ({ id: 'P1' })) },
    scanIdempotencyKey: {
      findUnique: jest.fn(async () => {
        reads++;
        return reads > 1 && o.claimAfterFailure ? o.claimAfterFailure : (o.claim ?? null);
      }),
      deleteMany: jest.fn(async () => ({ count: 1 })),
    },
    prescriptionScan: {
      create: jest.fn(async () => ({ id: 'plain' })),
      findFirst: jest.fn(async () => (o.scanDeleted ? null : { id: 'orig' })),
    },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const storage: any = {
    isConfigured: () => true,
    put: jest.fn(async () => undefined),
    remove: jest.fn(async () => undefined),
  };
  const svc = new ScansService(prisma, storage, {} as any);
  return { svc, prisma, tx, storage };
}
const live = (buf: Buffer, extra: any = {}) => ({
  id: 'c1',
  requestHash: hashOf(buf),
  scanId: 'orig',
  createdAt: new Date(),
  ...extra,
});
const up = (b: Buffer) => ({ buffer: b, size: b.length });

describe('ScansService.upload Idempotency-Key', () => {
  it('replays the original scan for the same content, storing no object', async () => {
    const { svc, storage, prisma } = build({ claim: live(png) });
    const out = await svc.upload(caller, up(png), undefined, KEY);
    expect(out).toEqual({ id: 'orig' });
    expect(storage.put).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('422 for a different file or a different prescriptionId under the same key', async () => {
    const { svc, storage } = build({ claim: live(png) });
    await expect(svc.upload(caller, up(other), undefined, KEY)).rejects.toThrow(
      UnprocessableEntityException,
    );
    await expect(svc.upload(caller, up(png), undefined, KEY)).resolves.toBeDefined();
    const b = build({ claim: live(png) });
    b.prisma.prescription = {};
    (b.svc as any).prescriptions = { findById: async () => ({ patientId: 'P1' }) };
    await expect(b.svc.upload(caller, up(png), RX, KEY)).rejects.toThrow(
      UnprocessableEntityException,
    );
    expect(storage.put).not.toHaveBeenCalled();
    expect(b.storage.put).not.toHaveBeenCalled();
  });

  it('claims first, then stores the object once, then links the claim', async () => {
    const { svc, storage, tx } = build();
    const order: string[] = [];
    tx.scanIdempotencyKey.create.mockImplementation(async () => void order.push('claim'));
    storage.put.mockImplementation(async () => void order.push('put'));
    tx.prescriptionScan.create.mockImplementation(async () => (order.push('scan'), { id: 'new' }));
    tx.scanIdempotencyKey.update.mockImplementation(async () => void order.push('link'));
    const out = await svc.upload(caller, up(png), undefined, KEY);
    expect(out).toEqual({ id: 'new' });
    expect(order).toEqual(['claim', 'put', 'scan', 'link']);
    expect(storage.put).toHaveBeenCalledTimes(1);
  });

  it('a parallel twin losing the unique race returns the winner and never stores', async () => {
    const p2002: any = Object.assign(new Error('u'), { code: 'P2002', meta: { target: ['userId', 'key'] } });
    const { svc, storage } = build({ createClaimError: p2002, claimAfterFailure: live(png) });
    const out = await svc.upload(caller, up(png), undefined, KEY);
    expect(out).toEqual({ id: 'orig' });
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('removes the stored object when the scan insert fails after the put', async () => {
    const { svc, storage } = build({ createScanError: new Error('db down') });
    await expect(svc.upload(caller, up(png), undefined, KEY)).rejects.toThrow('db down');
    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(storage.remove).toHaveBeenCalledTimes(1);
  });

  it('an expired claim is replaced; a claim whose scan was deleted is released and re-stored', async () => {
    const expired = build({ claim: live(png, { createdAt: new Date(Date.now() - IDEMPOTENCY_WINDOW_MS - 1000) }) });
    await expect(expired.svc.upload(caller, up(png), undefined, KEY)).resolves.toEqual({ id: 'new' });
    const deleted = build({ claim: live(png), scanDeleted: true });
    await expect(deleted.svc.upload(caller, up(png), undefined, KEY)).resolves.toEqual({ id: 'new' });
    expect(deleted.prisma.scanIdempotencyKey.deleteMany).toHaveBeenCalledWith({ where: { id: 'c1' } });
  });

  it('no key: old path, claim table untouched', async () => {
    const { svc, prisma, storage } = build();
    await expect(svc.upload(caller, up(png))).resolves.toEqual({ id: 'plain' });
    expect(prisma.scanIdempotencyKey.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(storage.put).toHaveBeenCalledTimes(1);
  });
});

describe('ScansController Idempotency-Key header', () => {
  it('400 on a non-UUID key before any work; passes a UUID through', () => {
    const scans: any = { upload: jest.fn() };
    const c = new ScansController(scans);
    const req: any = { user: caller };
    const f = up(png);
    expect(() => c.upload(req, f, undefined, 'bad')).toThrow(BadRequestException);
    expect(scans.upload).not.toHaveBeenCalled();
    c.upload(req, f, undefined, KEY);
    expect(scans.upload).toHaveBeenCalledWith(caller, f, undefined, KEY);
    c.upload(req, f);
    expect(scans.upload).toHaveBeenLastCalledWith(caller, f, undefined, undefined);
  });
});
