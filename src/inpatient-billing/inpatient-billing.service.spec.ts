import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AdmissionStatus, HospitalBillingStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InpatientBillingService } from './inpatient-billing.service';

describe('InpatientBillingService', () => {
  let service: InpatientBillingService;

  const prisma = {
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
    doctor: { findFirst: jest.fn() },
    hospital: { findFirst: jest.fn() },
    hospitalStaff: { findFirst: jest.fn() },
    inpatientAdmission: { findMany: jest.fn(), findUnique: jest.fn() },
    supplyConsumption: { create: jest.fn() },
    hospitalInvoice: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    hospitalInvoiceItem: { findFirst: jest.fn(), create: jest.fn() },
    patient: { findUnique: jest.fn() },
    insuranceClaim: { updateMany: jest.fn() },
  };
  const emitter = { emitAsync: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    emitter.emitAsync.mockResolvedValue([]);
    prisma.$transaction.mockImplementation(
      (callback: (tx: typeof prisma) => unknown) => callback(prisma),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InpatientBillingService,
        { provide: PrismaService, useValue: prisma },
        { provide: EventEmitter2, useValue: emitter },
      ],
    }).compile();
    service = module.get(InpatientBillingService);
  });

  const mockDoctor = (hospitalId = 'h-1') => {
    prisma.doctor.findFirst.mockResolvedValue({ hospitalId });
  };

  const supplyDto = {
    itemName: 'Syringe',
    quantity: 2,
    unitCost: 500,
  };

  it('rejects cross-hospital supply charges', async () => {
    mockDoctor('h-2');
    prisma.inpatientAdmission.findUnique.mockResolvedValue({
      id: 'adm-1',
      hospitalId: 'h-1',
      status: AdmissionStatus.ACTIVE,
      hospitalInvoice: null,
    });

    await expect(
      service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR'),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.supplyConsumption.create).not.toHaveBeenCalled();
  });

  it('rejects charges after discharge', async () => {
    mockDoctor();
    prisma.inpatientAdmission.findUnique.mockResolvedValue({
      id: 'adm-1',
      hospitalId: 'h-1',
      status: AdmissionStatus.DISCHARGED,
      hospitalInvoice: null,
    });

    await expect(
      service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR'),
    ).rejects.toThrow(ConflictException);
    expect(prisma.hospitalInvoice.create).not.toHaveBeenCalled();
  });

  it('rejects new charges on a paid invoice', async () => {
    mockDoctor();
    prisma.inpatientAdmission.findUnique.mockResolvedValue({
      id: 'adm-1',
      hospitalId: 'h-1',
      status: AdmissionStatus.ACTIVE,
      hospitalInvoice: {
        id: 'invoice-1',
        paymentStatus: HospitalBillingStatus.PAID,
      },
    });

    await expect(
      service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR'),
    ).rejects.toThrow(ConflictException);
    expect(prisma.supplyConsumption.create).not.toHaveBeenCalled();
  });

  it('records supply consumption and its invoice update atomically', async () => {
    mockDoctor();
    prisma.inpatientAdmission.findUnique.mockResolvedValue({
      id: 'adm-1',
      patientId: 'patient-1',
      hospitalId: 'h-1',
      status: AdmissionStatus.ACTIVE,
      hospitalInvoice: null,
    });
    prisma.hospitalInvoice.create.mockResolvedValue({ id: 'invoice-1' });

    await service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.supplyConsumption.create).toHaveBeenCalledWith({
      data: {
        admissionId: 'adm-1',
        itemName: 'Syringe',
        category: 'SUPPLIES',
        quantity: 2,
        unitCost: 500,
        totalCost: 1000,
        administeredBy: 'doc-1',
      },
    });
    expect(prisma.hospitalInvoiceItem.create).toHaveBeenCalledWith({
      data: {
        invoiceId: 'invoice-1',
        description: 'Supply: Syringe',
        quantity: 2,
        unitCost: 500,
        subtotal: 1000,
        category: 'SUPPLIES',
      },
    });
    expect(prisma.hospitalInvoice.update).toHaveBeenCalledWith({
      where: { id: 'invoice-1' },
      data: { totalAmount: { increment: 1000 } },
    });
  });

  it('rejects cross-hospital invoice reads', async () => {
    mockDoctor('h-2');
    prisma.inpatientAdmission.findUnique.mockResolvedValue({
      hospitalId: 'h-1',
    });

    await expect(
      service.getCheckoutInvoice('adm-1', 'doc-1', 'DOCTOR'),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.hospitalInvoice.findUnique).not.toHaveBeenCalled();
  });

  it('rechecks admission state under lock before a daily bed charge', async () => {
    prisma.inpatientAdmission.findMany.mockResolvedValue([{ id: 'adm-1' }]);
    prisma.inpatientAdmission.findUnique.mockResolvedValue({
      id: 'adm-1',
      status: AdmissionStatus.DISCHARGED,
    });

    await service.handleDailyWardCharges();

    expect(prisma.hospitalInvoiceItem.create).not.toHaveBeenCalled();
    expect(prisma.hospitalInvoice.update).not.toHaveBeenCalled();
  });

  it('does not add the same daily bed charge twice', async () => {
    prisma.inpatientAdmission.findMany.mockResolvedValue([{ id: 'adm-1' }]);
    prisma.inpatientAdmission.findUnique.mockResolvedValue({
      id: 'adm-1',
      patientId: 'patient-1',
      hospitalId: 'h-1',
      status: AdmissionStatus.ACTIVE,
      bed: {
        number: '101',
        ward: { name: 'General', baseBedCharge: 10000 },
      },
      hospitalInvoice: {
        id: 'invoice-1',
        paymentStatus: HospitalBillingStatus.UNPAID,
      },
    });
    prisma.hospitalInvoiceItem.findFirst.mockResolvedValue({
      id: 'existing-charge',
    });

    await service.handleDailyWardCharges();

    expect(prisma.hospitalInvoiceItem.create).not.toHaveBeenCalled();
    expect(prisma.hospitalInvoice.update).not.toHaveBeenCalled();
  });

  describe('insurance claims for inpatient invoices', () => {
    const insuredPatient = { insuranceProvider: 'RSSB', insuranceCoverage: 80 };
    const admission = (invoice: unknown = null) => ({
      id: 'adm-1',
      patientId: 'patient-1',
      hospitalId: 'h-1',
      status: AdmissionStatus.ACTIVE,
      hospitalInvoice: invoice,
      bed: { number: '101', ward: { name: 'General', baseBedCharge: 10000 } },
    });

    it('insured supply charge creates an INSURANCE_PENDING invoice and emits invoice.created once', async () => {
      mockDoctor();
      prisma.inpatientAdmission.findUnique.mockResolvedValue(admission());
      prisma.patient.findUnique.mockResolvedValue(insuredPatient);
      prisma.hospitalInvoice.create.mockResolvedValue({
        id: 'invoice-1',
        insuranceCovered: true,
      });

      await service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR');

      expect(prisma.hospitalInvoice.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          insuranceCovered: true,
          paymentStatus: 'INSURANCE_PENDING',
        }),
      });
      expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
      expect(emitter.emitAsync).toHaveBeenCalledWith('invoice.created', {
        invoiceId: 'invoice-1',
      });
    });

    it('cash patient: UNPAID invoice and no claim event', async () => {
      mockDoctor();
      prisma.inpatientAdmission.findUnique.mockResolvedValue(admission());
      prisma.patient.findUnique.mockResolvedValue({
        insuranceProvider: null,
        insuranceCoverage: 0,
      });
      prisma.hospitalInvoice.create.mockResolvedValue({
        id: 'invoice-1',
        insuranceCovered: false,
      });

      await service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR');

      expect(prisma.hospitalInvoice.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          insuranceCovered: false,
          paymentStatus: 'UNPAID',
        }),
      });
      expect(emitter.emitAsync).not.toHaveBeenCalled();
    });

    it('a later charge on an existing insured invoice does not emit again but refreshes the open claim amount', async () => {
      mockDoctor();
      prisma.inpatientAdmission.findUnique.mockResolvedValue(
        admission({ id: 'invoice-1', paymentStatus: 'INSURANCE_PENDING' }),
      );
      prisma.hospitalInvoice.findUnique.mockResolvedValue({
        totalAmount: 20000,
        insuranceCovered: true,
        patient: { insuranceCoverage: 80 },
        insuranceClaim: { id: 'claim-1', status: 'PENDING' },
      });

      await service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR');

      expect(emitter.emitAsync).not.toHaveBeenCalled();
      expect(prisma.insuranceClaim.updateMany).toHaveBeenCalledWith({
        where: { id: 'claim-1', status: 'PENDING' },
        data: { claimAmount: 16000 },
      });
    });

    it('a settled claim is never rewritten', async () => {
      mockDoctor();
      prisma.inpatientAdmission.findUnique.mockResolvedValue(
        admission({ id: 'invoice-1', paymentStatus: 'PARTIAL' }),
      );
      prisma.hospitalInvoice.findUnique.mockResolvedValue({
        totalAmount: 20000,
        insuranceCovered: true,
        patient: { insuranceCoverage: 80 },
        insuranceClaim: { id: 'claim-1', status: 'PAID' },
      });

      await service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR');

      expect(prisma.insuranceClaim.updateMany).not.toHaveBeenCalled();
    });

    it('a claim dispatch failure never fails the charge', async () => {
      mockDoctor();
      prisma.inpatientAdmission.findUnique.mockResolvedValue(admission());
      prisma.patient.findUnique.mockResolvedValue(insuredPatient);
      prisma.hospitalInvoice.create.mockResolvedValue({
        id: 'invoice-1',
        insuranceCovered: true,
      });
      emitter.emitAsync.mockRejectedValue(new Error('boom'));

      await expect(
        service.logSupplyConsumption('adm-1', supplyDto, 'doc-1', 'DOCTOR'),
      ).resolves.toEqual({
        message: 'Supply consumption logged and invoice updated',
      });
    });

    it('the first daily bed charge of an insured admission emits invoice.created', async () => {
      prisma.inpatientAdmission.findMany.mockResolvedValue([{ id: 'adm-1' }]);
      prisma.inpatientAdmission.findUnique.mockResolvedValue(admission());
      prisma.patient.findUnique.mockResolvedValue(insuredPatient);
      prisma.hospitalInvoice.create.mockResolvedValue({
        id: 'invoice-1',
        insuranceCovered: true,
      });
      prisma.hospitalInvoiceItem.findFirst.mockResolvedValue(null);

      await service.handleDailyWardCharges();

      expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
      expect(emitter.emitAsync).toHaveBeenCalledWith('invoice.created', {
        invoiceId: 'invoice-1',
      });
    });
  });
});
