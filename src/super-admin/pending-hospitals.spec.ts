import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { SuperAdminController } from './super-admin.controller';
import { SuperAdminService } from './super-admin.service';

const mkRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `h${i}`,
    name: `Hospital ${i}`,
    status: 'PENDING',
  }));

function svc(rows: any[], total = rows.length) {
  const findMany = jest.fn().mockResolvedValue(rows);
  const count = jest.fn().mockResolvedValue(total);
  const completenessFor = jest.fn(
    async (_t: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { complete: false, id }])),
  );
  const s = new SuperAdminService(
    { hospital: { findMany, count } } as any,
    {} as any,
    {} as any,
    { completenessFor } as any,
  );
  return { s, findMany, count, completenessFor };
}

describe('GET /super-admin/hospitals/pending', () => {
  it('is SUPER_ADMIN only', () => {
    expect(Reflect.getMetadata(ROLES_KEY, SuperAdminController)).toEqual([
      'SUPER_ADMIN',
    ]);
    expect(
      Reflect.getMetadata(
        ROLES_KEY,
        SuperAdminController.prototype.getPendingHospitals,
      ),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(GUARDS_METADATA, SuperAdminController),
    ).toHaveLength(2);
  });

  it('queries PENDING only, never selects legacy document columns, adds documentCompleteness', async () => {
    const { s, findMany, completenessFor } = svc(mkRows(2));
    const page = await s.getPendingHospitals({ take: 100 });
    const args = findMany.mock.calls[0][0];
    expect(args.where).toEqual({ status: 'PENDING' });
    expect(args.take).toBe(101);
    expect(Object.keys(args.select)).not.toEqual(
      expect.arrayContaining(['rdbCertificate']),
    );
    expect(args.select.rdbCertificate).toBeUndefined();
    expect(completenessFor).toHaveBeenCalledWith('HOSPITAL', ['h0', 'h1']);
    expect(page.items[0]).toHaveProperty('documentCompleteness');
    expect(page.nextCursor).toBeNull();
  });

  it('pages with a cursor and reports total + next cursor', async () => {
    const { s, findMany } = svc(mkRows(3), 7); // take 2 -> 3 fetched -> more
    const page = await s.getPendingHospitals({ take: 2, cursor: 'h-prev' });
    expect(findMany.mock.calls[0][0]).toMatchObject({
      cursor: { id: 'h-prev' },
      skip: 1,
      take: 3,
    });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe('h1');
    expect(page.total).toBe(7);
  });

  it('controller sets no-store + paging headers, default 100 / max 200, rejects bad limit', async () => {
    const { s } = svc(mkRows(3), 7);
    const ctrl = new SuperAdminController(s);
    const headers: Record<string, string> = {};
    const res: any = { setHeader: (k: string, v: string) => (headers[k] = v) };
    const body = await ctrl.getPendingHospitals(res, '2');
    expect(body).toHaveLength(2);
    expect(headers['Cache-Control']).toBe('private, no-store');
    expect(headers['X-Total-Count']).toBe('7');
    expect(headers['X-Next-Cursor']).toBe('h1');

    const spy = jest.spyOn(s, 'getPendingHospitals');
    await ctrl.getPendingHospitals(res, undefined);
    expect(spy).toHaveBeenLastCalledWith({ take: 100, cursor: undefined });
    await ctrl.getPendingHospitals(res, '5000');
    expect(spy).toHaveBeenLastCalledWith({ take: 200, cursor: undefined });
    await expect(ctrl.getPendingHospitals(res, '0')).rejects.toThrow();
  });
});
