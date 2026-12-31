import { Logger } from '@nestjs/common';
import { PrescriptionsService } from './prescriptions.service';
import { PatientsService } from '../patients/patients.service';

const cfg = (env: Record<string, string | undefined>) =>
  ({ get: (k: string) => env[k] }) as any;

describe('Gemini is optional and quiet', () => {
  let spies: jest.SpyInstance[];
  let consoleSpies: jest.SpyInstance[];

  beforeEach(() => {
    spies = (['log', 'warn', 'error'] as const).map((m) =>
      jest.spyOn(Logger.prototype, m).mockImplementation(),
    );
    jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    consoleSpies = (['log', 'warn', 'error'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(),
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const expectSilent = () => {
    [...spies, ...consoleSpies].forEach((s) =>
      expect(s).not.toHaveBeenCalled(),
    );
  };

  it('PrescriptionsService: no warn/log/console at startup without a key', () => {
    new PrescriptionsService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      cfg({}),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    expectSilent();
  });

  it('PrescriptionsService: key alone does not enable AI (flag is default off)', async () => {
    const prisma: any = {
      prescription: { create: jest.fn().mockResolvedValue({ id: 'p1' }) },
    };
    const svc = new PrescriptionsService(
      prisma,
      { findByUserId: jest.fn().mockResolvedValue({ id: 'pt' }) } as any,
      {} as any,
      {} as any,
      cfg({ GEMINI_API_KEY: 'x' }),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const res = await svc.create('u', {
      fileUrl: 'https://f/x.png',
      fileName: 'x.png',
      fileType: 'image/png',
    } as any);
    expect(res.message).toBe('Prescription uploaded successfully.');
    expect(prisma.prescription.create).toHaveBeenCalledTimes(1);
    expectSilent();
  });

  it('PrescriptionsService: flag + key enables AI path', async () => {
    const prisma: any = {
      prescription: {
        create: jest.fn().mockResolvedValue({ id: 'p1' }),
        update: jest.fn().mockRejectedValue(new Error('stop')),
      },
    };
    const svc = new PrescriptionsService(
      prisma,
      { findByUserId: jest.fn().mockResolvedValue({ id: 'pt' }) } as any,
      {} as any,
      {} as any,
      cfg({ GEMINI_API_KEY: 'x', AI_PRESCRIPTION_READING: 'true' }),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const res = await svc.create('u', {
      fileUrl: 'u',
      fileName: 'n',
      fileType: 't',
    } as any);
    expect(res.message).toContain('AI is processing');
  });

  it('PatientsService.symptomCheck: keyword fallback, silent without a key', async () => {
    const svc = new PatientsService({} as any, cfg({}), {} as any);
    const out: any = await svc.symptomCheck('chest pain and fever');
    expect(Array.isArray(out.specialties)).toBe(true);
    expect(out.specialties.length).toBeGreaterThan(0);
    expectSilent();
  });
});
