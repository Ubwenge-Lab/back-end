import { Test, TestingModule } from '@nestjs/testing';
import { PrescriptionsService } from './prescriptions.service';
import { PrismaService } from '../prisma/prisma.service';
import { PatientsService } from '../patients/patients.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MedicationsService } from '../medications/medications.service';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StaffService } from '../staff/staff.service';
import { HospitalsService } from '../hospitals/hospitals.service';
import { OrdersService } from '../orders/orders.service';
import { TriangulationService } from '../triangulation/triangulation.service';
import {
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { FulfillmentStatus } from './dto/external-fulfillment-webhook.dto';

describe('PrescriptionsService - Out-of-Stock Fallback & Fulfillment', () => {
  let service: PrescriptionsService;
  let prismaMock: any;
  let triangulationServiceMock: any;
  let notificationsServiceMock: any;
  let emitterMock: { emitAsync: jest.Mock };

  beforeEach(async () => {
    prismaMock = {
      $transaction: jest.fn((cb) => cb(prismaMock)),
      $queryRaw: jest.fn().mockResolvedValue([]),
      doctor: { findUnique: jest.fn() },
      appointment: { findUnique: jest.fn(), findFirst: jest.fn() },
      hospital: { findUnique: jest.fn() },
      prescription: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      hospitalInvoice: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      hospitalInvoiceItem: { create: jest.fn() },
      hospitalDrugStock: {
        findMany: jest.fn(),
        update: jest.fn(),
      },
      prescriptionMedication: {
        create: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
        findMany: jest.fn(),
      },
      medication: {
        findMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      order: { create: jest.fn() },
      patient: { findUnique: jest.fn() },
      insuranceClaim: { updateMany: jest.fn() },
    };

    triangulationServiceMock = {
      getNearbyPharmacies: jest.fn(),
    };
    emitterMock = { emitAsync: jest.fn().mockResolvedValue([]) };

    notificationsServiceMock = {
      create: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrescriptionsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: PatientsService, useValue: {} },
        { provide: NotificationsService, useValue: notificationsServiceMock },
        { provide: MedicationsService, useValue: {} },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: StaffService, useValue: {} },
        { provide: HospitalsService, useValue: {} },
        { provide: OrdersService, useValue: {} },
        { provide: TriangulationService, useValue: triangulationServiceMock },
        { provide: EventEmitter2, useValue: emitterMock },
      ],
    }).compile();

    service = module.get<PrescriptionsService>(PrescriptionsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // =========================================================================
  // 1. TRIANGULATED PHARMACY SEARCH (10km Radius)
  // =========================================================================
  describe('findNearestPharmacyWithStockWithinRadius', () => {
    const lat = -1.9441;
    const lng = 30.0619;

    it('should return pharmacy and matched medication ID when stock is available within 10km', async () => {
      triangulationServiceMock.getNearbyPharmacies.mockResolvedValue([
        {
          id: 'branch-1',
          locationType: 'BRANCH',
          pharmacyId: 'pharmacy-1',
          branchId: 'branch-1',
          distance: 2.5,
        },
      ]);
      prismaMock.medication.findMany.mockResolvedValue([
        {
          id: 'med-123',
          pharmacyId: 'pharmacy-1',
          branchId: 'branch-1',
        },
      ]);

      const result = await service.findNearestPharmacyWithStockWithinRadius(
        lat,
        lng,
        'Amoxicillin',
        10,
        10,
      );

      expect(triangulationServiceMock.getNearbyPharmacies).toHaveBeenCalledWith(
        lat,
        lng,
        10,
      );
      expect(prismaMock.medication.findMany).toHaveBeenCalledWith({
        where: {
          branchId: { in: ['branch-1'] },
          quantity: { gte: 10 },
          name: { contains: 'Amoxicillin', mode: 'insensitive' },
        },
        select: { id: true, pharmacyId: true, branchId: true },
      });
      expect(result).toEqual({
        pharmacyId: 'pharmacy-1',
        branchId: 'branch-1',
        matchedMedicationId: 'med-123',
      });
    });

    it('should not assign a pharmacy that has no matching stock', async () => {
      triangulationServiceMock.getNearbyPharmacies.mockResolvedValue([
        {
          id: 'branch-fallback',
          locationType: 'BRANCH',
          pharmacyId: 'pharmacy-fallback',
          branchId: 'branch-fallback',
          distance: 3.0,
        },
      ]);
      prismaMock.medication.findMany.mockResolvedValue([]);

      const result = await service.findNearestPharmacyWithStockWithinRadius(
        lat,
        lng,
        'RareDrug',
        5,
        10,
      );

      expect(result).toBeNull();
    });

    it('should return null if no pharmacies are found within 10km', async () => {
      triangulationServiceMock.getNearbyPharmacies.mockResolvedValue([]);

      const result = await service.findNearestPharmacyWithStockWithinRadius(
        lat,
        lng,
        'Paracetamol',
        1,
        10,
      );

      expect(result).toBeNull();
    });
  });

  // =========================================================================
  // 2. STOCK CHECKER FALLBACK & HOSPITAL ISSUANCE
  // =========================================================================
  describe('emitHospitalDigitalPrescription (Stock Checker Fallback)', () => {
    const doctorUserId = 'doc-user-1';
    const dto = {
      hospitalId: 'hospital-1',
      patientId: 'patient-1',
      appointmentId: 'appointment-1',
      refillsAllowed: 1,
      medications: [{ name: 'Amoxicillin', dosage: '500mg', quantity: 2 }],
    };

    beforeEach(() => {
      prismaMock.doctor.findUnique.mockResolvedValue({
        id: 'doc-1',
        licenseNumber: 'LIC123',
        hospitalId: 'hospital-1',
      });
      // Honours the caller-scope in `where`, like the real query does.
      prismaMock.appointment.findFirst.mockImplementation(
        async ({ where }: any) => {
          const appt = {
            id: 'appointment-1',
            doctorId: 'doc-1',
            patientId: 'patient-1',
            hospitalId: 'hospital-1',
            status: 'READY_FOR_DOCTOR',
            diagnosisSummary: 'Flu',
          };
          return where.id === appt.id && where.doctorId === appt.doctorId
            ? appt
            : null;
        },
      );
      prismaMock.hospital.findUnique.mockResolvedValue({
        id: 'hospital-1',
        latitude: -1.94,
        longitude: 30.06,
      });
      prismaMock.prescription.findUnique.mockResolvedValue(null); // ID unique check
      prismaMock.prescription.create.mockResolvedValue({
        id: 'EVUZE-PRESC-2026-100001',
      });
      prismaMock.hospitalInvoice.findUnique.mockResolvedValue({ id: 'inv-1' });
      triangulationServiceMock.getNearbyPharmacies.mockResolvedValue([]);
    });

    describe('patient notification', () => {
      const sensitive = {
        ...dto,
        diagnosis: 'HIV positive',
        medications: [
          {
            name: 'Zidovudine',
            dosage: '300mg',
            frequency: 'bd',
            duration: '30 days',
            quantity: 2,
          },
        ],
      };
      beforeEach(() => {
        prismaMock.prescription.create.mockResolvedValue({
          id: 'EVUZE-PRESC-2026-100001',
          patientId: 'patient-1',
        });
        prismaMock.hospitalDrugStock.findMany.mockResolvedValue([]);
        prismaMock.prescriptionMedication.create.mockResolvedValue({
          id: 'pm-1',
          isHospitalMed: false,
        });
      });

      it('notifies the patient once with a generic text and the prescription id', async () => {
        await service.emitHospitalDigitalPrescription(
          doctorUserId,
          sensitive as any,
        );
        expect(notificationsServiceMock.create).toHaveBeenCalledTimes(1);
        const arg = notificationsServiceMock.create.mock.calls[0][0];
        expect(arg).toMatchObject({
          patientId: 'patient-1',
          prescriptionId: 'EVUZE-PRESC-2026-100001',
          type: 'PRESCRIPTION_READY',
          message: 'Your doctor sent you a prescription.',
        });
        const text = JSON.stringify([arg.title, arg.message]).toLowerCase();
        for (const secret of [
          'zidovudine',
          'hiv',
          '300mg',
          'hospital',
          'dr.',
        ]) {
          expect(text).not.toContain(secret);
        }
      });

      it('does not notify when the issue is refused', async () => {
        prismaMock.appointment.findFirst.mockResolvedValue(null);
        await expect(
          service.emitHospitalDigitalPrescription(
            doctorUserId,
            sensitive as any,
          ),
        ).rejects.toThrow();
        expect(notificationsServiceMock.create).not.toHaveBeenCalled();
      });

      it('a notification failure never fails the prescription', async () => {
        notificationsServiceMock.create.mockRejectedValue(new Error('boom'));
        await expect(
          service.emitHospitalDigitalPrescription(
            doctorUserId,
            sensitive as any,
          ),
        ).resolves.toHaveProperty('prescription');
      });
    });

    it('should dispense internally when hospital stock is sufficient', async () => {
      // Internal drug stock found
      prismaMock.hospitalDrugStock.findMany.mockResolvedValue([
        {
          drugId: 'drug-1',
          hospitalId: 'hospital-1',
          quantity: 20,
          unitPrice: 500,
          drug: { brandName: 'Amoxicillin', genericName: 'Amoxicillin' },
        },
      ]);
      prismaMock.prescriptionMedication.create.mockResolvedValue({
        id: 'pm-1',
        isHospitalMed: true,
        dispenseStatus: 'HOSPITAL_DISPENSED',
      });

      const response = await service.emitHospitalDigitalPrescription(
        doctorUserId,
        dto as any,
      );

      expect(prismaMock.hospitalDrugStock.update).toHaveBeenCalledWith({
        where: {
          drugId_hospitalId: { drugId: 'drug-1', hospitalId: 'hospital-1' },
          quantity: { gte: 2 },
        },
        data: { quantity: { decrement: 2 } },
      });
      expect(response.summary.hospitalDispensed).toBe(1);
      expect(response.summary.routedToPharmacy).toBe(0);
    });

    describe('insurance claim for the encounter invoice', () => {
      const stockAndMed = () => {
        prismaMock.hospitalDrugStock.findMany.mockResolvedValue([
          {
            drugId: 'drug-1',
            hospitalId: 'hospital-1',
            quantity: 20,
            unitPrice: 500,
            drug: { brandName: 'Amoxicillin', genericName: 'Amoxicillin' },
          },
        ]);
        prismaMock.prescriptionMedication.create.mockResolvedValue({
          id: 'pm-1',
          isHospitalMed: true,
        });
      };

      it('new invoice for an insured patient is INSURANCE_PENDING and emits invoice.created once', async () => {
        stockAndMed();
        prismaMock.hospitalInvoice.findUnique.mockResolvedValue(null);
        prismaMock.patient.findUnique.mockResolvedValue({
          insuranceProvider: 'RSSB',
          insuranceCoverage: 80,
        });
        prismaMock.hospitalInvoice.create.mockResolvedValue({
          id: 'inv-new',
          insuranceCovered: true,
        });

        await service.emitHospitalDigitalPrescription(doctorUserId, dto as any);

        expect(prismaMock.hospitalInvoice.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            insuranceCovered: true,
            paymentStatus: 'INSURANCE_PENDING',
          }),
        });
        expect(emitterMock.emitAsync).toHaveBeenCalledTimes(1);
        expect(emitterMock.emitAsync).toHaveBeenCalledWith('invoice.created', {
          invoiceId: 'inv-new',
        });
      });

      it('new invoice for a cash patient stays UNPAID and emits nothing', async () => {
        stockAndMed();
        prismaMock.hospitalInvoice.findUnique.mockResolvedValue(null);
        prismaMock.patient.findUnique.mockResolvedValue({
          insuranceProvider: null,
          insuranceCoverage: 0,
        });
        prismaMock.hospitalInvoice.create.mockResolvedValue({
          id: 'inv-new',
          insuranceCovered: false,
        });

        await service.emitHospitalDigitalPrescription(doctorUserId, dto as any);

        expect(prismaMock.hospitalInvoice.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            insuranceCovered: false,
            paymentStatus: 'UNPAID',
          }),
        });
        expect(emitterMock.emitAsync).not.toHaveBeenCalled();
      });

      it('an existing insured invoice is not re-emitted; its open claim amount follows the new total', async () => {
        stockAndMed();
        prismaMock.hospitalInvoice.findUnique.mockResolvedValue({
          id: 'inv-1',
          totalAmount: 10000,
          insuranceCovered: true,
          patient: { insuranceCoverage: 80 },
          insuranceClaim: { id: 'claim-1', status: 'PENDING' },
        });

        await service.emitHospitalDigitalPrescription(doctorUserId, dto as any);

        expect(emitterMock.emitAsync).not.toHaveBeenCalled();
        expect(prismaMock.insuranceClaim.updateMany).toHaveBeenCalledWith({
          where: { id: 'claim-1', status: 'PENDING' },
          data: { claimAmount: 8000 },
        });
      });

      it('a claim dispatch failure never fails the prescription', async () => {
        stockAndMed();
        prismaMock.hospitalInvoice.findUnique.mockResolvedValue(null);
        prismaMock.patient.findUnique.mockResolvedValue({
          insuranceProvider: 'RSSB',
          insuranceCoverage: 80,
        });
        prismaMock.hospitalInvoice.create.mockResolvedValue({
          id: 'inv-new',
          insuranceCovered: true,
        });
        emitterMock.emitAsync.mockRejectedValue(new Error('boom'));

        const res = await service.emitHospitalDigitalPrescription(
          doctorUserId,
          dto as any,
        );
        expect(res.summary.totalDrugs).toBe(1);
      });
    });

    it('should route to 10km external pharmacy when hospital stock is out-of-stock', async () => {
      // Hospital stock empty
      prismaMock.hospitalDrugStock.findMany.mockResolvedValue([]);

      // Mock 10km triangulation fallback
      jest
        .spyOn(service, 'findNearestPharmacyWithStockWithinRadius')
        .mockResolvedValue({
          pharmacyId: 'ext-pharmacy-99',
          branchId: 'ext-branch-99',
          matchedMedicationId: 'ext-med-99',
        });
      const nearbyLocations = [
        {
          id: 'ext-branch-99',
          locationType: 'BRANCH',
          pharmacyId: 'ext-pharmacy-99',
          branchId: 'ext-branch-99',
        },
      ];
      triangulationServiceMock.getNearbyPharmacies.mockResolvedValue(
        nearbyLocations,
      );

      prismaMock.prescriptionMedication.create.mockResolvedValue({
        id: 'pm-2',
        isHospitalMed: false,
        pharmacyId: 'ext-pharmacy-99',
        dispenseStatus: 'PENDING',
      });

      const response = await service.emitHospitalDigitalPrescription(
        doctorUserId,
        dto as any,
      );

      expect(
        service.findNearestPharmacyWithStockWithinRadius,
      ).toHaveBeenCalledWith(
        -1.94,
        30.06,
        'Amoxicillin',
        2,
        10,
        nearbyLocations,
      );
      expect(prismaMock.prescriptionMedication.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isHospitalMed: false,
            pharmacyId: 'ext-pharmacy-99',
            dispenseStatus: 'PENDING',
          }),
        }),
      );
      expect(response.summary.routedToPharmacy).toBe(1);
    });

    // ---- Daybreak C1: cross-hospital prescription forgery -----------------
    describe('C1 encounter binding', () => {
      const expectNoMutations = () => {
        expect(prismaMock.prescription.create).not.toHaveBeenCalled();
        expect(prismaMock.hospitalDrugStock.update).not.toHaveBeenCalled();
        expect(prismaMock.hospitalInvoice.create).not.toHaveBeenCalled();
        expect(prismaMock.hospitalInvoiceItem.create).not.toHaveBeenCalled();
        expect(prismaMock.prescriptionMedication.create).not.toHaveBeenCalled();
      };

      it('403s when the appointment belongs to another doctor/hospital (Hospital A doctor -> Hospital B encounter)', async () => {
        await expect(
          service.emitHospitalDigitalPrescription('doc-user-1', {
            ...dto,
            hospitalId: 'hospital-B',
            patientId: 'patient-B',
            appointmentId: 'appointment-B',
          } as any),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expectNoMutations();
      });

      it('scopes the appointment lookup to the calling doctor', async () => {
        await service
          .emitHospitalDigitalPrescription('doc-user-1', {
            ...dto,
            appointmentId: 'appointment-B',
          } as any)
          .catch(() => undefined);
        expect(prismaMock.appointment.findFirst).toHaveBeenCalledWith({
          where: { id: 'appointment-B', doctorId: 'doc-1' },
        });
      });

      it('403s when the doctor and the encounter are in different hospitals', async () => {
        prismaMock.doctor.findUnique.mockResolvedValue({
          id: 'doc-1',
          licenseNumber: 'LIC123',
          hospitalId: 'hospital-A',
        });
        await expect(
          service.emitHospitalDigitalPrescription(doctorUserId, dto as any),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expectNoMutations();
      });

      it('403s when a supplied patientId does not match the encounter', async () => {
        await expect(
          service.emitHospitalDigitalPrescription(doctorUserId, {
            ...dto,
            patientId: 'someone-elses-patient',
          } as any),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expectNoMutations();
      });

      it('403s when a supplied hospitalId does not match the encounter', async () => {
        await expect(
          service.emitHospitalDigitalPrescription(doctorUserId, {
            ...dto,
            hospitalId: 'hospital-B',
          } as any),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expectNoMutations();
      });

      it.each(['CANCELLED', 'NO_SHOW'])(
        '403s for a %s encounter',
        async (status) => {
          prismaMock.appointment.findFirst.mockResolvedValue({
            id: 'appointment-1',
            doctorId: 'doc-1',
            patientId: 'patient-1',
            hospitalId: 'hospital-1',
            status,
          });
          await expect(
            service.emitHospitalDigitalPrescription(doctorUserId, dto as any),
          ).rejects.toBeInstanceOf(ForbiddenException);
          expectNoMutations();
        },
      );

      it('derives patient and hospital from the encounter when the body omits them', async () => {
        prismaMock.hospitalDrugStock.findMany.mockResolvedValue([]);
        prismaMock.prescriptionMedication.create.mockResolvedValue({
          id: 'pm-3',
          isHospitalMed: false,
        });
        const { patientId, hospitalId, ...bare } = dto;
        await service.emitHospitalDigitalPrescription(
          doctorUserId,
          bare as any,
        );
        expect(prismaMock.prescription.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            patientId: 'patient-1',
            hospitalId: 'hospital-1',
            doctorId: 'doc-1',
          }),
        });
        expect(prismaMock.hospitalDrugStock.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { hospitalId: 'hospital-1' } }),
        );
      });

      it("stores the doctor's diagnosis from the request when provided", async () => {
        prismaMock.hospitalDrugStock.findMany.mockResolvedValue([]);
        prismaMock.prescriptionMedication.create.mockResolvedValue({
          id: 'pm-4',
          isHospitalMed: false,
        });
        await service.emitHospitalDigitalPrescription(doctorUserId, {
          ...dto,
          diagnosis: '  Hypertension ',
        } as any);
        expect(prismaMock.prescription.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ diagnosis: 'Hypertension' }),
        });
      });
    });
  });

  // =========================================================================
  // 3. EXTERNAL DISPATCH
  // =========================================================================
  describe('dispatchExternal', () => {
    it('should dispatch out-of-stock items to assigned external pharmacies', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue({
        id: 'presc-1',
        patientId: 'patient-1',
        dispatchedAt: null,
        prescriptionMedications: [
          {
            id: 'pm-10',
            medicationName: 'Ibuprofen',
            isHospitalMed: false,
            dispenseStatus: 'PENDING',
            pharmacyId: 'pharmacy-ext-1',
            quantity: 2,
            matchedMedication: {
              id: 'med-10',
              pharmacyId: 'pharmacy-ext-1',
              branchId: 'branch-ext-1',
              price: 750,
              quantity: 10,
            },
          },
        ],
      });

      prismaMock.order.create.mockResolvedValue({ id: 'order-1' });

      const result = await service.dispatchExternal('presc-1');

      expect(prismaMock.order.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          patientId: 'patient-1',
          pharmacyId: 'pharmacy-ext-1',
          branchId: 'branch-ext-1',
          type: 'PICKUP',
          subtotal: 1500,
          total: 1500,
          orderItems: {
            create: [{ medicationId: 'med-10', quantity: 2, price: 750 }],
          },
        }),
        select: { id: true },
      });
      expect(prismaMock.medication.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'med-10',
          pharmacyId: 'pharmacy-ext-1',
          branchId: 'branch-ext-1',
          quantity: { gte: 2 },
        },
        data: { quantity: { decrement: 2 } },
      });
      expect(prismaMock.prescriptionMedication.updateMany).toHaveBeenCalledWith(
        {
          where: {
            prescriptionId: 'presc-1',
            id: { in: ['pm-10'] },
            dispenseStatus: 'PENDING',
          },
          data: { dispenseStatus: 'DISPATCHED_TO_PHARMACY' },
        },
      );
      expect(result.orders).toHaveLength(1);
    });

    it('should throw ConflictException if already dispatched', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue({
        id: 'presc-1',
        dispatchedAt: new Date(),
      });

      await expect(service.dispatchExternal('presc-1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('dispatchExternal caller check', () => {
    const rx = (over: any = {}) => ({
      id: 'presc-1',
      patientId: 'patient-1',
      doctorId: 'doc-1',
      hospitalId: 'hosp-1',
      dispatchedAt: new Date(), // stops after the check with a 409, which is enough to tell allowed from denied
      prescriptionMedications: [],
      ...over,
    });
    beforeEach(() => {
      prismaMock.doctor.findFirst = jest.fn().mockResolvedValue(null);
      prismaMock.hospital.findFirst = jest.fn().mockResolvedValue(null);
      prismaMock.hospitalStaff = {
        findFirst: jest.fn().mockResolvedValue(null),
      };
    });

    it('the issuing doctor passes the check', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue(rx());
      prismaMock.doctor.findFirst.mockResolvedValue({ hospitalId: 'hosp-1' });
      await expect(
        service.dispatchExternal('presc-1', { sub: 'u1', role: 'DOCTOR' }),
      ).rejects.toThrow(ConflictException);
    });

    it('staff of the issuing hospital pass the check', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue(rx());
      prismaMock.hospitalStaff.findFirst.mockResolvedValue({
        hospitalId: 'hosp-1',
      });
      await expect(
        service.dispatchExternal('presc-1', { sub: 'u2', role: 'NURSE' }),
      ).rejects.toThrow(ConflictException);
    });

    it('a doctor or admin of another hospital is refused (403)', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue(rx());
      prismaMock.hospital.findFirst.mockResolvedValue({ id: 'hosp-OTHER' });
      await expect(
        service.dispatchExternal('presc-1', {
          sub: 'u3',
          role: 'HOSPITAL_ADMIN',
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(prismaMock.order.create).not.toHaveBeenCalled();
    });

    it('a caller with no hospital link is refused (403)', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue(rx());
      await expect(
        service.dispatchExternal('presc-1', { sub: 'u4', role: 'DOCTOR' }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // =========================================================================
  // 4. EXTERNAL FULFILLMENT WEBHOOK CALLBACK
  // =========================================================================
  describe('processExternalFulfillment', () => {
    const webhookDto = {
      prescriptionId: 'presc-1',
      pharmacyId: 'pharmacy-ext-1',
      prescriptionMedicationIds: ['pm-10'],
      status: FulfillmentStatus.FULFILLED,
      notes: 'Picked up by patient',
    };

    it('should mark items as FULFILLED and complete prescription when all items are ready', async () => {
      const mockPrescription = {
        id: 'presc-1',
        status: 'PENDING',
        refillsRemaining: 1,
        patient: { userId: 'user-patient-1' },
        prescriptionMedications: [
          {
            id: 'pm-10',
            pharmacyId: 'pharmacy-ext-1',
            dispenseStatus: 'DISPATCHED_TO_PHARMACY',
            isHospitalMed: false,
          },
        ],
      };

      prismaMock.prescription.findUnique.mockResolvedValue(mockPrescription);
      prismaMock.prescriptionMedication.findMany.mockResolvedValue([
        { id: 'pm-10', dispenseStatus: 'FULFILLED' },
      ]);
      prismaMock.prescription.update.mockResolvedValue({
        ...mockPrescription,
        status: 'APPROVED',
      });

      const result = await service.processExternalFulfillment(webhookDto);

      expect(prismaMock.prescriptionMedication.updateMany).toHaveBeenCalledWith(
        {
          where: {
            id: { in: ['pm-10'] },
            prescriptionId: 'presc-1',
            pharmacyId: 'pharmacy-ext-1',
            isHospitalMed: false,
          },
          data: {
            dispenseStatus: 'FULFILLED',
            fulfilledAt: expect.any(Date),
            available: true,
          },
        },
      );

      expect(prismaMock.prescription.update).toHaveBeenCalledWith({
        where: { id: 'presc-1' },
        data: {
          status: 'APPROVED',
          refillsRemaining: { decrement: 1 },
        },
        include: {
          prescriptionMedications: true,
          patient: { select: { userId: true } },
        },
      });

      expect(result.isFullyFulfilled).toBe(true);
    });

    it('should throw ForbiddenException if medication is assigned to a different pharmacy', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue({
        id: 'presc-1',
        patient: { userId: 'u-1' },
        prescriptionMedications: [
          {
            id: 'pm-10',
            pharmacyId: 'pharmacy-UNAUTHORIZED',
            isHospitalMed: false,
          },
        ],
      });

      await expect(
        service.processExternalFulfillment(webhookDto),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a request containing an item from another prescription', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue({
        id: 'presc-1',
        status: 'PENDING',
        refillsRemaining: 1,
        patient: { userId: 'u-1' },
        prescriptionMedications: [
          {
            id: 'pm-10',
            pharmacyId: 'pharmacy-ext-1',
            isHospitalMed: false,
            dispenseStatus: 'DISPATCHED_TO_PHARMACY',
          },
        ],
      });

      await expect(
        service.processExternalFulfillment({
          ...webhookDto,
          prescriptionMedicationIds: ['pm-10', 'pm-other-prescription'],
        }),
      ).rejects.toThrow(BadRequestException);
      expect(
        prismaMock.prescriptionMedication.updateMany,
      ).not.toHaveBeenCalled();
    });

    it('rejects fulfillment before the medication has been dispatched', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue({
        id: 'presc-1',
        status: 'APPROVED',
        refillsRemaining: 1,
        patient: { userId: 'u-1' },
        prescriptionMedications: [
          {
            id: 'pm-10',
            pharmacyId: 'pharmacy-ext-1',
            isHospitalMed: false,
            dispenseStatus: 'PENDING',
          },
        ],
      });

      await expect(
        service.processExternalFulfillment(webhookDto),
      ).rejects.toThrow(ConflictException);
      expect(
        prismaMock.prescriptionMedication.updateMany,
      ).not.toHaveBeenCalled();
    });

    it('does not mutate an already fulfilled item on a repeated callback', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue({
        id: 'presc-1',
        status: 'APPROVED',
        refillsRemaining: 0,
        patient: { userId: 'u-1' },
        prescriptionMedications: [
          {
            id: 'pm-10',
            pharmacyId: 'pharmacy-ext-1',
            isHospitalMed: false,
            dispenseStatus: 'FULFILLED',
          },
        ],
      });

      const result = await service.processExternalFulfillment(webhookDto);

      expect(result.itemsUpdated).toBe(0);
      expect(
        prismaMock.prescriptionMedication.updateMany,
      ).not.toHaveBeenCalled();
    });

    it('rejects a callback that would regress a fulfilled item', async () => {
      prismaMock.prescription.findUnique.mockResolvedValue({
        id: 'presc-1',
        status: 'APPROVED',
        refillsRemaining: 0,
        patient: { userId: 'u-1' },
        prescriptionMedications: [
          {
            id: 'pm-10',
            pharmacyId: 'pharmacy-ext-1',
            isHospitalMed: false,
            dispenseStatus: 'FULFILLED',
          },
        ],
      });

      await expect(
        service.processExternalFulfillment({
          ...webhookDto,
          status: FulfillmentStatus.PARTIALLY_FULFILLED,
        }),
      ).rejects.toThrow(ConflictException);
      expect(
        prismaMock.prescriptionMedication.updateMany,
      ).not.toHaveBeenCalled();
    });
  });
});

describe('PrescriptionsService', () => {
  let service: PrescriptionsService;
  let prisma: any;
  let staffService: any;
  let ordersService: any;

  const mocks = () => {
    prisma = {
      branch: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ pharmacyId: 'ph1' }),
      },
      patient: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'pat-walkin' }),
      },
      user: {
        create: jest.fn().mockResolvedValue({ id: 'user-walkin' }),
      },
      prescription: {
        create: jest.fn().mockResolvedValue({ id: 'rx1', status: 'PENDING' }),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({ id: 'rx1', status: 'APPROVED' }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      order: { findFirst: jest.fn().mockResolvedValue(null) },
      prescriptionMedication: {
        findFirst: jest.fn().mockResolvedValue(null),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      medication: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'm1',
          name: 'Amoxicillin 500mg',
          price: 1500,
          quantity: 20,
        }),
      },
      $transaction: jest
        .fn()
        .mockImplementation((arg: any) =>
          Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
        ),
    };
    staffService = {
      findByUserId: jest.fn().mockResolvedValue({ branchId: 'b1' }),
    };
    ordersService = {
      create: jest.fn().mockResolvedValue({ id: 'ord1', orderNumber: 'ORD-1' }),
    };
  };

  beforeEach(async () => {
    mocks();
    const module = await Test.createTestingModule({
      providers: [
        PrescriptionsService,
        { provide: PrismaService, useValue: prisma },
        { provide: PatientsService, useValue: {} },
        { provide: NotificationsService, useValue: {} },
        { provide: MedicationsService, useValue: {} },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue(undefined) },
        },
        { provide: StaffService, useValue: staffService },
        { provide: HospitalsService, useValue: {} },
        { provide: OrdersService, useValue: ordersService },
        { provide: TriangulationService, useValue: {} },
        { provide: EventEmitter2, useValue: { emitAsync: jest.fn() } },
      ],
    }).compile();

    service = module.get(PrescriptionsService);
  });

  describe('getOrCreateWalkInPatientId (via staffDirectUpload)', () => {
    it('reuses an existing patient with the same phone — no new user created', async () => {
      prisma.patient.findFirst = jest
        .fn()
        .mockResolvedValue({ id: 'pat-existing' });

      const result = await service.staffDirectUpload('u1', {
        fileUrl: 'https://cdn/x.jpg',
        fileName: 'x.jpg',
        fileType: 'image/jpeg',
        patientPhone: '256700000000',
      });

      expect(prisma.patient.findFirst).toHaveBeenCalledWith({
        where: { phone: '256700000000' },
        select: { id: true },
      });
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.prescription.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ patientId: 'pat-existing' }),
        }),
      );
      expect(result.prescription.id).toBe('rx1');
    });

    it('creates a guest user + patient for a new walk-in (no phone → placeholder)', async () => {
      const result = await service.staffDirectUpload('u1', {
        fileUrl: 'https://cdn/y.jpg',
        fileName: 'y.jpg',
        fileType: 'image/jpeg',
        patientName: 'John Mugisha',
      });

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            role: 'PATIENT',
            email: expect.stringMatching(/^walkin-.*@evuze\.local$/),
          }),
        }),
      );
      expect(prisma.patient.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'user-walkin',
            firstName: 'John',
            lastName: 'Mugisha',
            phone: '0000000000',
          }),
        }),
      );
      expect(result.message).toContain('Please verify manually');
    });

    it('uses the provided patientId and tags the prescription with branchId', async () => {
      prisma.patient.findUnique = jest
        .fn()
        .mockResolvedValue({ id: 'pat-registered' });

      await service.staffDirectUpload('u1', {
        fileUrl: 'https://cdn/z.jpg',
        fileName: 'z.jpg',
        fileType: 'image/jpeg',
        patientId: 'pat-registered',
      });

      expect(prisma.patient.findFirst).not.toHaveBeenCalled();
      expect(prisma.prescription.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            patientId: 'pat-registered',
            branchId: 'b1',
            status: 'PENDING',
          }),
        }),
      );
    });

    it('throws Forbidden when the staff member has no branch', async () => {
      staffService.findByUserId = jest
        .fn()
        .mockRejectedValue(new Error('no staff'));

      await expect(
        service.staffDirectUpload('u1', {
          fileUrl: 'x',
          fileName: 'x',
          fileType: 'image/jpeg',
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('confirmTranscription', () => {
    const confirmDto = {
      items: [
        {
          medicationId: 'm1',
          name: 'Amoxicillin 500mg',
          dosage: '500mg',
          quantity: 10,
        },
        { name: 'Manual entry', quantity: 1 },
      ],
      createOrder: false,
    };

    beforeEach(() => {
      prisma.prescription.findUnique = jest.fn().mockResolvedValue({
        id: 'rx1',
        branchId: 'b1',
        patient: { id: 'pat1', userId: 'u-patient' },
      });
    });

    it('persists corrected items, marks APPROVED and resolves prices', async () => {
      const result = await service.confirmTranscription(
        'u1',
        'rx1',
        confirmDto as any,
      );

      expect(prisma.prescriptionMedication.deleteMany).toHaveBeenCalledWith({
        where: { prescriptionId: 'rx1' },
      });
      expect(prisma.prescriptionMedication.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({
              medicationName: 'Amoxicillin 500mg',
              matchedMedicationId: 'm1',
              available: true,
            }),
            expect.objectContaining({
              medicationName: 'Manual entry',
              available: false,
            }),
          ]),
        }),
      );
      expect(prisma.prescription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'APPROVED',
            aiProcessingStatus: 'COMPLETED',
          }),
        }),
      );
      expect(ordersService.create).not.toHaveBeenCalled();
      // item with medicationId resolved against branch inventory
      expect(result.items[0]).toEqual(
        expect.objectContaining({ price: 1500, available: true }),
      );
    });

    it('creates a structured order when createOrder is true', async () => {
      await service.confirmTranscription('u1', 'rx1', {
        ...confirmDto,
        createOrder: true,
      } as any);

      expect(ordersService.create).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({
          pharmacyId: 'ph1',
          branchId: 'b1',
          type: 'PICKUP',
          paymentMethod: 'CASH',
          patientId: 'pat1',
          prescriptionId: 'rx1',
          items: [{ medicationId: 'm1', quantity: 10 }],
        }),
      );
    });

    it('409 when the prescription already has an order; items are not replaced and nothing is re-approved', async () => {
      prisma.order.findFirst = jest.fn().mockResolvedValue({ id: 'ord1' });
      await expect(
        service.confirmTranscription('u1', 'rx1', confirmDto as any),
      ).rejects.toThrow(ConflictException);
      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { prescriptionId: 'rx1' } }),
      );
      expect(prisma.prescriptionMedication.deleteMany).not.toHaveBeenCalled();
      expect(prisma.prescriptionMedication.createMany).not.toHaveBeenCalled();
      expect(prisma.prescription.update).not.toHaveBeenCalled();
      expect(ordersService.create).not.toHaveBeenCalled();
    });

    it('forbids confirming a prescription that belongs to another branch', async () => {
      prisma.prescription.findUnique = jest.fn().mockResolvedValue({
        id: 'rx1',
        branchId: 'b2', // different branch
        patient: { id: 'pat1', userId: 'u-patient' },
      });
      prisma.prescriptionMedication.findFirst = jest
        .fn()
        .mockResolvedValue(null);

      await expect(
        service.confirmTranscription('u1', 'rx1', confirmDto as any),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('findByBranch', () => {
    it('adds branch {id,name} and scans {id,createdAt} only (no storage keys)', async () => {
      staffService.findByUserId = jest
        .fn()
        .mockResolvedValue({ branch: { id: 'b1' } });
      prisma.prescription.findMany = jest.fn().mockResolvedValue([
        { id: 'rx1', branchId: 'b1', scans: [{ id: 's1', createdAt: 'd' }] },
        { id: 'rx2', branchId: null, scans: [] },
      ]);
      prisma.branch.findMany = jest
        .fn()
        .mockResolvedValue([{ id: 'b1', name: 'Kigali Main' }]);

      const { items: rows } = await service.findByBranch('u1', 'PENDING');

      expect(rows[0].branch).toEqual({ id: 'b1', name: 'Kigali Main' });
      expect(rows[1].branch).toBeNull();
      expect(prisma.branch.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['b1'] } },
        select: { id: true, name: true },
      });
      const include = prisma.prescription.findMany.mock.calls[0][0].include;
      expect(include.scans).toEqual(
        expect.objectContaining({
          where: { deletedAt: null },
          select: { id: true, createdAt: true },
        }),
      );
    });

    it('queries prescriptions tagged with branchId OR linked through matched inventory', async () => {
      staffService.findByUserId = jest
        .fn()
        .mockResolvedValue({ branch: { id: 'b1' } });

      await service.findByBranch('u1', 'PENDING');

      expect(prisma.prescription.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              { branchId: 'b1' },
              {
                prescriptionMedications: {
                  some: { matchedMedication: { branchId: 'b1' } },
                },
              },
            ],
            status: 'PENDING',
          },
        }),
      );
    });

    it('falls back to branch-manager resolution when staff lookup fails', async () => {
      staffService.findByUserId = jest
        .fn()
        .mockRejectedValue(new Error('no staff'));
      prisma.branch.findFirst = jest
        .fn()
        .mockResolvedValue({ id: 'b-manager' });

      await service.findByBranch('u-manager');

      expect(prisma.prescription.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([{ branchId: 'b-manager' }]),
          }),
        }),
      );
    });
  });
});
