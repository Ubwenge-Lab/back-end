import { Logger } from '@nestjs/common';
import { createReadReplicaRouter, parseReplicaModels } from './read-replica.router';

const client = (tag: string, fail = false) => {
  const mk = () => ({
    findMany: jest.fn(async () => {
      if (fail) throw Object.assign(new Error('secret@email.com leaked in message'), { code: 'P1001' });
      return [tag];
    }),
    create: jest.fn(async () => tag),
  });
  return { user: mk(), auditLog: mk(), payment: mk(), $transaction: jest.fn() } as any;
};

describe('read replica router', () => {
  it('serves allowlisted models from the replica', async () => {
    const p = client('primary'), r = client('replica');
    const routed: any = createReadReplicaRouter(p, r, parseReplicaModels());
    expect(await routed.auditLog.findMany()).toEqual(['replica']);
  });

  it('keeps auth/payment reads on the primary (stale-read safety)', async () => {
    const p = client('primary'), r = client('replica');
    const routed: any = createReadReplicaRouter(p, r, parseReplicaModels());
    expect(await routed.user.findMany()).toEqual(['primary']);
    expect(await routed.payment.findMany()).toEqual(['primary']);
    expect(r.user.findMany).not.toHaveBeenCalled();
  });

  it('writes always go to the primary', async () => {
    const p = client('primary'), r = client('replica');
    const routed: any = createReadReplicaRouter(p, r, parseReplicaModels());
    await routed.auditLog.create();
    expect(p.auditLog.create).toHaveBeenCalled();
    expect(r.auditLog.create).not.toHaveBeenCalled();
  });

  it('falls back to primary on replica failure without logging the error message', async () => {
    const p = client('primary'), r = client('replica', true);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const routed: any = createReadReplicaRouter(p, r, parseReplicaModels());
    expect(await routed.auditLog.findMany()).toEqual(['primary']);
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('P1001');
    expect(logged).not.toContain('secret@email.com');
  });

  it('READ_REPLICA_MODELS can extend the list explicitly', async () => {
    const p = client('primary'), r = client('replica');
    const routed: any = createReadReplicaRouter(p, r, parseReplicaModels('AuditLog, payment'));
    expect(await routed.payment.findMany()).toEqual(['replica']);
  });
});
