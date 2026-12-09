// backend/src/insurance/insurance.service.ts

import { splitInsuredAmount } from '../common/utils/insurance-coverage.util';
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PatientsService } from '../patients/patients.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { normalizeCoveragePct } from '../common/utils/insurance-coverage.util';
import { VerifyInsuranceDto } from './dto/verify-insurance.dto';

@Injectable()
export class InsuranceService {
  private readonly insuranceProviders: string[];

  constructor(
    private configService: ConfigService,
    private patientsService: PatientsService,
    private prisma: PrismaService,
    private auditService: AuditService,
  ) {
    this.insuranceProviders = (
      this.configService.get('INSURANCE_PROVIDERS') ||
      'MMI,RSSB,Sanlam,RAMA,Britam,Radiant'
    ).split(',');
  }

  // ========================================
  // DECLARE INSURANCE (patient) — does NOT grant coverage
  // ========================================
  //
  // Daybreak C4: coverage is an adjudicated value. A patient may only DECLARE
  // their policy; the percentage stays 0 until an administrator verifies it
  // (setVerifiedCoverage). Re-declaring resets any previously verified
  // coverage so a patient cannot keep a percentage after changing policy.

  async verifyInsurance(userId: string, dto: VerifyInsuranceDto) {
    const patient = await this.patientsService.findByUserId(userId);

    if (!this.insuranceProviders.includes(dto.provider)) {
      throw new BadRequestException(
        `Invalid insurance provider. Supported: ${this.insuranceProviders.join(', ')}`,
      );
    }

    await this.prisma.patient.update({
      where: { id: patient.id },
      data: {
        insuranceProvider: dto.provider,
        insurancePolicy: dto.policyNumber,
        insuranceMemberId: dto.memberId,
        insuranceCoverage: 0,
      },
    });

    return {
      verified: false,
      status: 'PENDING_VERIFICATION',
      provider: dto.provider,
      policyNumber: dto.policyNumber,
      coveragePercentage: 0,
      message:
        'Insurance details received. Coverage applies once an administrator verifies your policy.',
    };
  }

  // ========================================
  // VERIFIED COVERAGE (administrator only)
  // ========================================

  async setVerifiedCoverage(
    actor: { sub: string; role: string; email?: string },
    patientId: string,
    coveragePercentage: number,
  ) {
    const pct = normalizeCoveragePct(coveragePercentage);
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
      select: { id: true, insuranceProvider: true, insuranceCoverage: true },
    });
    if (!patient) throw new NotFoundException('Patient not found');
    if (!patient.insuranceProvider) {
      throw new BadRequestException(
        'Patient has not declared an insurance provider.',
      );
    }

    await this.prisma.patient.update({
      where: { id: patient.id },
      data: { insuranceCoverage: pct },
    });

    await this.auditService.log({
      actorId: actor.sub,
      actorRole: actor.role,
      actorEmail: actor.email,
      action: 'INSURANCE_COVERAGE_VERIFIED',
      targetType: 'Patient',
      targetId: patient.id,
      metadata: {
        provider: patient.insuranceProvider,
        previousCoverage: patient.insuranceCoverage,
        newCoverage: pct,
      },
    });

    return { patientId: patient.id, coveragePercentage: pct };
  }

  // ========================================
  // CALCULATE CO-PAY
  // ========================================

  calculateCoPay(subtotal: number, coveragePercentage: number) {
    const split = splitInsuredAmount(subtotal, coveragePercentage);

    return {
      subtotal,
      insuranceCoverage: split.covered,
      patientPayment: split.patientShare,
      coveragePercentage: split.pct,
    };
  }

  // ========================================
  // GET SUPPORTED PROVIDERS
  // ========================================

  getSupportedProviders() {
    return {
      providers: this.insuranceProviders,
    };
  }
}
