import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { InsuranceService } from './insurance.service';
import { InsuranceController } from './insurance.controller';
import { SetVerifiedCoverageDto } from './dto/set-verified-coverage.dto';
import { Role } from '../common/constants/role.enum';

/**
 * Daybreak C4 follow-up: a patient must not be able to obtain a coverage
 * percentage by "verifying" with arbitrary strings. Declaring insurance never
 * grants coverage; only an administrator does, with an audit event.
 */
describe('insurance verification (Daybreak C4)', () => {
  let patient: any;
  let prisma: any;
  let audit: { log: jest.Mock };
  let patients: { findByUserId: jest.Mock };
  let svc: InsuranceService;

  beforeEach(() => {
    patient = {
      id: 'pat-1',
      insuranceProvider: null,
      insuranceCoverage: 85, // e.g. previously verified
    };
    prisma = {
      patient: {
        update: jest.fn(async ({ data }: any) => Object.assign(patient, data)),
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === patient.id ? { ...patient } : null,
        ),
      },
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    patients = { findByUserId: jest.fn().mockResolvedValue(patient) };
    svc = new InsuranceService(
      { get: () => undefined } as any,
      patients as any,
      prisma,
      audit as any,
    );
  });

  const declare = {
    provider: 'Sanlam',
    policyNumber: 'x',
    memberId: 'x',
    memberName: 'x',
  };

  describe('POST /insurance/verify (patient)', () => {
    it('Sanlam + arbitrary strings does NOT grant 100% coverage', async () => {
      const res = await svc.verifyInsurance('user-1', declare as any);
      expect(res.verified).toBe(false);
      expect(res.coveragePercentage).toBe(0);
      expect(patient.insuranceCoverage).toBe(0);
      expect(patient.insuranceProvider).toBe('Sanlam');
    });

    it('re-declaring resets previously verified coverage', async () => {
      expect(patient.insuranceCoverage).toBe(85);
      await svc.verifyInsurance('user-1', { ...declare, provider: 'RSSB' } as any);
      expect(patient.insuranceCoverage).toBe(0);
    });

    it('never writes a coverage other than 0', async () => {
      for (const provider of ['MMI', 'RSSB', 'Sanlam', 'RAMA', 'Britam', 'Radiant']) {
        await svc.verifyInsurance('user-1', { ...declare, provider } as any);
        for (const call of prisma.patient.update.mock.calls) {
          expect(call[0].data.insuranceCoverage).toBe(0);
        }
      }
    });

    it('rejects an unsupported provider', async () => {
      await expect(
        svc.verifyInsurance('user-1', { ...declare, provider: 'Nope' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.patient.update).not.toHaveBeenCalled();
    });
  });

  describe('setVerifiedCoverage (administrator)', () => {
    const admin = { sub: 'admin-1', role: Role.SUPER_ADMIN, email: 'a@x.rw' };

    it('sets coverage and writes an audit event', async () => {
      patient.insuranceProvider = 'RSSB';
      patient.insuranceCoverage = 0;
      const r = await svc.setVerifiedCoverage(admin, 'pat-1', 85);
      expect(r.coveragePercentage).toBe(85);
      expect(patient.insuranceCoverage).toBe(85);
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'INSURANCE_COVERAGE_VERIFIED',
          actorId: 'admin-1',
          targetId: 'pat-1',
          metadata: expect.objectContaining({ previousCoverage: 0, newCoverage: 85 }),
        }),
      );
    });

    it('clamps out-of-range values defensively', async () => {
      patient.insuranceProvider = 'RSSB';
      await svc.setVerifiedCoverage(admin, 'pat-1', 250);
      expect(patient.insuranceCoverage).toBe(100);
    });

    it('requires a declared provider and an existing patient', async () => {
      await expect(
        svc.setVerifiedCoverage(admin, 'pat-1', 50),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        svc.setVerifiedCoverage(admin, 'ghost', 50),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(audit.log).not.toHaveBeenCalled();
    });
  });

  describe('access control and validation', () => {
    it('the coverage endpoint is SUPER_ADMIN only', () => {
      const roles = Reflect.getMetadata(
        'roles',
        InsuranceController.prototype.setVerifiedCoverage,
      );
      expect(roles).toEqual([Role.SUPER_ADMIN]);
    });

    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const meta: ArgumentMetadata = { type: 'body', metatype: SetVerifiedCoverageDto };
    it.each([-1, 101, 250])('DTO rejects %p', async (coveragePercentage) => {
      await expect(pipe.transform({ coveragePercentage }, meta)).rejects.toBeDefined();
    });
    it.each([0, 55.5, 100])('DTO accepts %p', async (coveragePercentage) => {
      await expect(pipe.transform({ coveragePercentage }, meta)).resolves.toBeDefined();
    });
  });
});
