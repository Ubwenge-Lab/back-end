import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomBytes } from 'crypto';
import {
  DeviceTokensService,
  MAX_DEVICES_PER_USER,
} from './device-tokens.service';
import { RegisterDeviceDto } from './dto/register-device.dto';

// Fake tokens are generated at test time (no key-like literals in the repo).
const fakeToken = () =>
  `t${randomBytes(24).toString('hex')}:${randomBytes(8).toString('hex')}`;

function fakePrisma() {
  const rows: any[] = [];
  let n = 0;
  return {
    rows,
    deviceToken: {
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const ex = rows.find((r) => r.token === where.token);
        if (ex) return Object.assign(ex, update);
        const r = { id: `d${++n}`, revokedAt: null, ...create };
        rows.push(r);
        return r;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const del = rows.filter(
          (r) =>
            (where.token === undefined || r.token === where.token) &&
            (where.userId === undefined || r.userId === where.userId) &&
            (where.id?.notIn === undefined || !where.id.notIn.includes(r.id)),
        );
        del.forEach((d) => rows.splice(rows.indexOf(d), 1));
        return { count: del.length };
      }),
      findMany: jest.fn(async ({ where, take }: any) =>
        rows
          .filter((r) => r.userId === where.userId)
          .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
          .slice(0, take),
      ),
    },
  };
}

const dto = (token: string, extra: any = {}) =>
  ({ token, platform: 'android', ...extra }) as RegisterDeviceDto;

describe('DeviceTokensService', () => {
  it('registers, refreshes by token, and clears a revocation', async () => {
    const p = fakePrisma();
    const svc = new DeviceTokensService(p as any);
    const t = fakeToken();
    expect(await svc.register('u1', dto(t, { locale: 'RW' }))).toEqual({
      registered: true,
    });
    p.rows[0].revokedAt = new Date();
    await svc.register('u1', dto(t, { appVersion: '2.0' }));
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0]).toMatchObject({ appVersion: '2.0', revokedAt: null });
  });

  it('moves a token to the latest signed-in user (shared device)', async () => {
    const p = fakePrisma();
    const svc = new DeviceTokensService(p as any);
    const t = fakeToken();
    await svc.register('u1', dto(t));
    await svc.register('u2', dto(t));
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].userId).toBe('u2');
  });

  it('removes only the caller own token (IDOR: other user gets 404 and the row stays)', async () => {
    const p = fakePrisma();
    const svc = new DeviceTokensService(p as any);
    const t = fakeToken();
    await svc.register('owner', dto(t));
    await expect(svc.remove('attacker', t)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(p.rows).toHaveLength(1);
    await expect(svc.remove('owner', t)).resolves.toEqual({ removed: true });
    expect(p.rows).toHaveLength(0);
    await expect(svc.remove('owner', t)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('keeps at most MAX_DEVICES_PER_USER tokens per user', async () => {
    const p = fakePrisma();
    const svc = new DeviceTokensService(p as any);
    for (let i = 0; i < MAX_DEVICES_PER_USER + 3; i++) {
      await svc.register('u1', dto(fakeToken()));
      p.rows[p.rows.length - 1].lastSeenAt = new Date(1000 + i);
    }
    expect(p.rows.filter((r) => r.userId === 'u1').length).toBeLessThanOrEqual(
      MAX_DEVICES_PER_USER,
    );
  });
});

describe('RegisterDeviceDto validation', () => {
  const check = (o: any) => validate(plainToInstance(RegisterDeviceDto, o));
  it('accepts a well-formed body', async () => {
    expect(
      await check({ token: fakeToken(), platform: 'ios', locale: 'fr' }),
    ).toHaveLength(0);
  });
  it.each([
    ['short token', { token: 'abc', platform: 'ios' }],
    ['bad chars', { token: 'a'.repeat(30) + ' <script>', platform: 'ios' }],
    ['too long', { token: 'a'.repeat(4097), platform: 'ios' }],
    ['bad platform', { token: 'a'.repeat(40), platform: 'web' }],
    [
      'long version',
      { token: 'a'.repeat(40), platform: 'ios', appVersion: 'x'.repeat(33) },
    ],
  ])('rejects %s', async (_n, body) => {
    expect((await check(body)).length).toBeGreaterThan(0);
  });
});
