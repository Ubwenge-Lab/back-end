import { ProfileService } from './profile.service';
import { BadRequestException } from '@nestjs/common';

describe('ProfileService', () => {
  let service: ProfileService;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      update: jest.Mock;
    };
  };
  let notifications: { sendVerificationEmail: jest.Mock };

  const baseUser = {
    id: 'u1',
    email: 'tony@evuze.rw',
    phone: '+250780000000',
    firstName: 'Tony',
    lastName: 'Niyonkuru',
    role: 'PATIENT',
    country: null,
    locale: null,
    isVerified: true,
    createdAt: new Date('2026-01-01'),
  };

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    notifications = { sendVerificationEmail: jest.fn().mockResolvedValue(undefined) };
    service = new ProfileService(prisma as any, notifications as any);
  });

  describe('getMe', () => {
    it('returns the mapped profile with avatarUrl null', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);

      const profile = await service.getMe('u1');

      expect(profile.email).toBe('tony@evuze.rw');
      expect(profile.avatarUrl).toBeNull();
      expect(profile.country).toBeNull();
      // password hash must never be selected
      const select = prisma.user.findUnique.mock.calls[0][0].select;
      expect(select).not.toHaveProperty('password');
      expect(select).not.toHaveProperty('refreshToken');
    });

    it('falls back to the Patient name when the user has none, without leaking the relation', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...baseUser,
        firstName: null,
        lastName: null,
        patient: { firstName: 'Alice', lastName: 'Mukamana' },
      });
      const profile: any = await service.getMe('u1');
      expect(profile.firstName).toBe('Alice');
      expect(profile.lastName).toBe('Mukamana');
      expect(profile).not.toHaveProperty('patient');
    });

    it('prefers the user name over the Patient name', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...baseUser,
        patient: { firstName: 'Old', lastName: 'Name' },
      });
      const profile = await service.getMe('u1');
      expect(profile.firstName).toBe('Tony');
    });

    it('keeps null names for non-patients without a patient row', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...baseUser,
        role: 'PHARMACIST',
        firstName: null,
        lastName: null,
        patient: null,
      });
      const profile = await service.getMe('u1');
      expect(profile.firstName).toBeNull();
      expect(profile.lastName).toBeNull();
    });

    it('throws BadRequest when the user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.getMe('ghost')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('updateMe', () => {
    it('applies name/country/locale updates', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'u1' });
      prisma.user.update.mockResolvedValue({
        ...baseUser,
        country: 'RW',
        locale: 'en',
      });

      const updated = await service.updateMe('u1', {
        country: 'RW',
        locale: 'en',
        firstName: 'Robert',
      });

      expect(updated.country).toBe('RW');
      expect(updated.locale).toBe('en');
      const data = prisma.user.update.mock.calls[0][0].data;
      expect(data).toEqual({
        firstName: 'Robert',
        country: 'RW',
        locale: 'en',
      });
    });

    it('rejects an out-of-set country at the service layer', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'u1' });

      await expect(
        service.updateMe('u1', { country: 'KE' as any }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an out-of-set locale (D9 set honoured)', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'u1' });

      await expect(
        service.updateMe('u1', { locale: 'lg' as any }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('contact change (bound, hashed, attempt-limited)', () => {
    let row: any;
    let svc: ProfileService;
    let sent: { to: string; code: string }[];

    beforeEach(() => {
      row = {
        id: 'u1', email: 'old@x.rw', phone: null, tokenVersion: 0,
        verificationCode: null,
        contactChangeTarget: null, contactChangeCodeHash: null,
        contactChangeExpiry: null, contactChangeAttempts: 0,
      };
      sent = [];
      const matches = (w: any) =>
        w.id === row.id &&
        (w.contactChangeTarget === undefined || w.contactChangeTarget === row.contactChangeTarget) &&
        (w.contactChangeAttempts?.lt === undefined || row.contactChangeAttempts < w.contactChangeAttempts.lt) &&
        (w.contactChangeExpiry?.gt === undefined || (row.contactChangeExpiry && row.contactChangeExpiry > w.contactChangeExpiry.gt)) &&
        (w.contactChangeCodeHash === undefined ||
          (w.contactChangeCodeHash?.not === null ? row.contactChangeCodeHash !== null : w.contactChangeCodeHash === row.contactChangeCodeHash));
      const apply = (d: any) => {
        for (const [k, v] of Object.entries(d)) {
          if (v && typeof v === 'object' && 'increment' in (v as any)) row[k] += (v as any).increment;
          else row[k] = v;
        }
      };
      const p: any = {
        user: {
          findUnique: jest.fn(async () => ({ ...row })),
          update: jest.fn(async ({ data }: any) => { apply(data); return row; }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            if (!matches(where)) return { count: 0 };
            apply(data); return { count: 1 };
          }),
        },
      };
      svc = new ProfileService(p, {
        sendVerificationEmail: jest.fn(async (to: string, code: string) => { sent.push({ to, code }); }),
      } as any);
    });

    const request = async (dto: any) => { await svc.requestContactCode('u1', dto); return sent[sent.length - 1]?.code; };

    it('stores a hashed code in its own fields, not verificationCode', async () => {
      const code = await request({ email: 'new@x.rw' });
      expect(code).toMatch(/^\d{5}$/);
      expect(row.verificationCode).toBeNull();
      expect(row.contactChangeCodeHash).not.toBe(code);
      expect(row.contactChangeTarget).toBe('email:new@x.rw');
    });

    it('applies the change for the exact target and is single-use', async () => {
      const code = await request({ email: 'new@x.rw' });
      await svc.verifyContactChange('u1', { email: 'new@x.rw', code: code! });
      expect(row.email).toBe('new@x.rw');
      expect(row.tokenVersion).toBe(1);
      expect(row.contactChangeCodeHash).toBeNull();
      await expect(
        svc.verifyContactChange('u1', { email: 'new@x.rw', code: code! }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a code issued for a different target (no ownership bypass)', async () => {
      const code = await request({ email: 'mine@x.rw' });
      await expect(
        svc.verifyContactChange('u1', { email: 'victim@x.rw', code: code! }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(row.email).toBe('old@x.rw');
    });

    it('locks out after 5 wrong guesses even with the right code afterwards', async () => {
      const code = await request({ email: 'new@x.rw' });
      for (let i = 0; i < 5; i++) {
        await expect(
          svc.verifyContactChange('u1', { email: 'new@x.rw', code: '00000' }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      await expect(
        svc.verifyContactChange('u1', { email: 'new@x.rw', code: code! }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(row.email).toBe('old@x.rw');
    });

    it('a profile code cannot be satisfied by the auth verificationCode', async () => {
      row.verificationCode = '12345';
      await request({ email: 'new@x.rw' });
      await expect(
        svc.verifyContactChange('u1', { email: 'new@x.rw', code: '12345' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an expired code', async () => {
      const code = await request({ email: 'new@x.rw' });
      row.contactChangeExpiry = new Date(Date.now() - 1000);
      await expect(
        svc.verifyContactChange('u1', { email: 'new@x.rw', code: code! }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('applies a phone change without bumping tokenVersion and never logs the contact', async () => {
      process.env.OTP_DEV_LOG = 'true';
      const logs: string[] = [];
      jest.spyOn((svc as any).logger, 'log').mockImplementation((m: any) => { logs.push(String(m)); });
      await svc.requestContactCode('u1', { phone: '+256700000000' });
      process.env.OTP_DEV_LOG = '';
      const code = logs[0].match(/(\d{5})$/)![1];
      expect(logs[0]).not.toContain('+256700000000');
      expect(logs[0]).not.toContain('old@x.rw');
      await svc.verifyContactChange('u1', { phone: '+256700000000', code });
      expect(row.phone).toBe('+256700000000');
      expect(row.tokenVersion).toBe(0);
    });

    it('does not log the code at all unless OTP_DEV_LOG=true', async () => {
      const spy = jest.spyOn((svc as any).logger, 'log');
      await svc.requestContactCode('u1', { phone: '+256700000000' });
      expect(spy).not.toHaveBeenCalled();
    });

    describe('OTP_DEV_LOG guard', () => {
      const saved = { ...process.env };
      afterEach(() => {
        process.env = { ...saved };
      });

      it.each([
        ['staging', 'development'],
        ['production', 'development'],
        ['bogus', 'development'],
        [undefined, 'production'],
      ])('never logs the code when APP_ENV=%s (NODE_ENV=%s)', async (appEnv, nodeEnv) => {
        process.env.OTP_DEV_LOG = 'true';
        process.env.NODE_ENV = nodeEnv;
        if (appEnv) process.env.APP_ENV = appEnv;
        else delete process.env.APP_ENV;
        const spy = jest.spyOn((svc as any).logger, 'log');
        await svc.requestContactCode('u1', { phone: '+256700000000' });
        expect(spy).not.toHaveBeenCalled();
      });

      it('still logs in development with OTP_DEV_LOG=true', async () => {
        process.env.OTP_DEV_LOG = 'true';
        process.env.APP_ENV = 'development';
        const spy = jest.spyOn((svc as any).logger, 'log').mockImplementation();
        await svc.requestContactCode('u1', { phone: '+256700000000' });
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });
  });
});
