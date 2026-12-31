// backend/src/patients/patients.service.ts

import { isMissingTable } from '../dose-events/dose-events.service';
import { storedFromInstant, withAppointmentTime } from '../common/time/kigali';
import { purgeLegacyObjects } from '../common/legacy-documents/legacy-document-store';
import { normalizeCoveragePct } from '../common/utils/insurance-coverage.util';
import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdatePatientDto } from './dto/update-patient.dto';
import { ConfigService } from '@nestjs/config';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { getLocalSymptomFallback } from '../utils/symptom-fallback.util';
import { GrantConsentDto } from './dto/grant-consent.dto';
import { ScanStorageService } from '../scans/scan-storage.service';
import { purgeScanObjects } from '../scans/scan-purge.util';
import { PUBLIC_PHARMACY_SELECT } from '../common/constants/public-selects';
import { reportSilentFailure } from '../observability/silent-failure';

@Injectable()
export class PatientsService {
  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private scanStorage: ScanStorageService,
  ) {}

  private readonly logger = new Logger(PatientsService.name);

  // ========================================
  // AI SYMPTOM CHECKER (FREE TIER & FALLBACK)
  // ========================================
  async symptomCheck(symptoms: string) {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (!apiKey) {
      // Gemini is optional; the keyword matrix is the normal path. Stay quiet.
      this.logger.debug('Symptom check: keyword matrix (no Gemini key)');
      return getLocalSymptomFallback(symptoms);
    }

    try {
      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({
        model: 'gemini-flash-latest',
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      });

      const prompt = `Analyze the following patient symptoms and recommend matching medical specialty categories (e.g. Cardiology, Dermatology, Pediatrics, Neurology, etc.).
Patient symptoms: "${symptoms}"

You must return a JSON object with this exact structure:
{
  "specialties": [
    {
      "name": "Specialty Name",
      "reasoning": "Brief explanation of why this specialty is recommended",
      "urgency": "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"
    }
  ],
  "disclaimer": "Standard medical disclaimer that this is not a substitute for professional medical advice."
}`;

      const result = await model.generateContent(prompt);
      const responseText = result.response.text();

      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        throw new Error('No valid JSON found in Gemini response');
      }

      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.specialties && Array.isArray(parsed.specialties)) {
        return parsed;
      }
      throw new Error('Invalid JSON structure returned from Gemini');
    } catch (error: any) {
      this.logger.warn(
        `Gemini symptom check failed, using keyword matrix: ${error?.message ?? error}`,
      );
      return getLocalSymptomFallback(symptoms);
    }
  }

  // ========================================================
  // GRANT 7-DAY CONSENT RIGHTS TO NON-TREATING DOCTOR
  // ========================================================
  async grantConsent(userId: string, dto: GrantConsentDto) {
    const patient = await this.findByUserId(userId);

    const doctor = await this.prisma.doctor.findUnique({
      where: { id: dto.doctorId },
    });
    if (!doctor) {
      throw new NotFoundException('Doctor not found');
    }

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    const existingAccess = await this.prisma.medicalHistoryAccess.findFirst({
      where: {
        doctorId: dto.doctorId,
        patientId: patient.id,
      },
    });

    if (existingAccess) {
      const updatedAccess = await this.prisma.medicalHistoryAccess.update({
        where: { id: existingAccess.id },
        data: { expiresAt },
      });
      return {
        message: 'Consent updated successfully. Doctor has 7-day read rights.',
        consent: updatedAccess,
      };
    }

    const newAccess = await this.prisma.medicalHistoryAccess.create({
      data: {
        doctorId: dto.doctorId,
        patientId: patient.id,
        expiresAt,
      },
    });

    return {
      message: 'Consent granted successfully. Doctor has 7-day read rights.',
      consent: newAccess,
    };
  }

  // ========================================
  // FIND PATIENT BY USER ID
  // ========================================

  async findByUserId(userId: string) {
    const patient = await this.prisma.patient.findUnique({
      where: { userId },
    });

    if (!patient) {
      throw new NotFoundException('Patient not found');
    }

    return patient;
  }

  // ========================================
  // FIND PATIENT BY ID
  // ========================================

  async findById(id: string) {
    const patient = await this.prisma.patient.findUnique({
      where: { id },
      include: {
        user: {
          select: { email: true, createdAt: true },
        },
      },
    });

    if (!patient) {
      throw new NotFoundException('Patient not found');
    }

    return patient;
  }

  // ========================================
  // UPDATE PATIENT (Direct method for internal use)
  // ========================================

  async update(id: string, dto: UpdatePatientDto) {
    const patient = await this.prisma.patient.update({
      where: { id },
      data: {
        ...dto,
        dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : undefined,
      },
    });

    return patient;
  }

  // ========================================
  // GET PATIENT PROFILE
  // ========================================

  async getProfile(userId: string) {
    return this.findByUserId(userId);
  }

  // ========================================
  // DATA EXPORT + ACCOUNT DELETION (patient self-service)
  // ========================================

  /**
   * GET /patients/me/export — everything the platform holds about this patient,
   * as plain JSON. Never includes credential or session material.
   */
  async exportMyData(userId: string) {
    const account = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        country: true,
        locale: true,
        isVerified: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!account) throw new NotFoundException('Account not found');

    const patient = await this.prisma.patient.findUnique({
      where: { userId },
      select: {
        mrn: true,
        firstName: true,
        lastName: true,
        phone: true,
        dateOfBirth: true,
        gender: true,
        address: true,
        nationalId: true,
        insuranceProvider: true,
        insurancePolicy: true,
        insuranceMemberId: true,
        insuranceCoverage: true,
        createdAt: true,
        hospitalRegistrations: {
          select: {
            mrn: true,
            registeredAt: true,
            hospital: { select: { name: true } },
          },
        },
        appointments: {
          orderBy: { date: 'desc' },
          select: {
            id: true,
            date: true,
            status: true,
            type: true,
            reason: true,
            hospital: { select: { name: true } },
            doctor: {
              select: {
                specialization: true,
                user: { select: { firstName: true, lastName: true } },
              },
            },
          },
        },
        orders: {
          orderBy: { createdAt: 'desc' },
          select: { id: true, status: true, total: true, createdAt: true },
        },
        invoices: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            totalAmount: true,
            createdAt: true,
          },
        },
        prescriptions: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            diagnosis: true,
            createdAt: true,
            prescriptionMedications: {
              select: {
                medicationName: true,
                dosage: true,
                frequency: true,
                duration: true,
                quantity: true,
              },
            },
          },
        },
      },
    });

    // Dose log (reminder id, scheduled time, status): tolerated if its table is not migrated yet.
    let doseEvents: unknown[] = [];
    try {
      doseEvents = await this.prisma.doseEvent.findMany({
        where: { userId },
        orderBy: { scheduledAt: 'desc' },
        take: 20000,
        select: {
          reminderId: true,
          scheduledAt: true,
          status: true,
          recordedAt: true,
        },
      });
    } catch (e) {
      if (!isMissingTable(e)) throw e;
    }

    return {
      exportedAt: new Date().toISOString(),
      formatVersion: 1,
      account,
      doseEvents,
      profile: patient
        ? {
            ...patient,
            appointments: patient.appointments?.map((a) =>
              withAppointmentTime(a),
            ),
          }
        : null,
    };
  }

  /**
   * DELETE /patients/me — revoke sign-in and erase who the person was, while
   * keeping clinical and billing records attached to an anonymous patient
   * record (health-record retention). Idempotent only in the sense that the
   * account is unusable afterwards; a second call finds no active identity.
   */
  async deleteMyAccount(userId: string, _reason?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        isActive: true,
        patient: { select: { id: true } },
      },
    });
    if (!user) throw new NotFoundException('Account not found');
    if (user.role !== 'PATIENT')
      throw new BadRequestException(
        'This endpoint deletes patient accounts only.',
      );

    const patientId = user.patient?.id;
    // A syntactically valid, undeliverable address keeps the unique index happy.
    const anonymizedEmail = `deleted-${user.id}@deleted.evuze.invalid`;
    const now = new Date();
    let scansToPurge: { id: string; objectKey: string }[] = [];
    let legacyObjectKeys: string[] = [];

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          email: anonymizedEmail,
          password: '!deleted-account',
          firstName: null,
          lastName: null,
          phone: null,
          country: null,
          locale: null,
          isActive: false,
          isVerified: false,
          tokenVersion: { increment: 1 },
          refreshToken: null,
          verificationCode: null,
          verificationCodeExpiry: null,
          contactChangeTarget: null,
          contactChangeCodeHash: null,
          contactChangeExpiry: null,
          contactChangeAttempts: 0,
        },
      });

      await tx.notification.deleteMany({ where: { userId: user.id } });
      await tx.phoneOtp.deleteMany({ where: { userId: user.id } });
      await tx.orderIdempotencyKey.deleteMany({ where: { userId: user.id } });
      await tx.appointmentIdempotencyKey.deleteMany({
        where: { userId: user.id },
      });
      await tx.scanIdempotencyKey.deleteMany({ where: { userId: user.id } });

      if (patientId) {
        // Scans: hide every row now (also rows left soft-deleted by an earlier
        // failed object removal, so a repeat call retries them); objects and rows
        // are removed after commit.
        await tx.prescriptionScan.updateMany({
          where: { patientId, deletedAt: null },
          data: { deletedAt: now },
        });
        scansToPurge = await tx.prescriptionScan.findMany({
          where: { patientId },
          select: { id: true, objectKey: true },
        });
        // Legacy inline images: `prescriptions.fileUrl` holds a base64 data URI
        // (and orders.prescriptionImageUrl may hold one). Clear the blob and the
        // original filename/type; the typed line items stay the source of truth.
        // Objects that hold the same files in document storage (keys are hidden from normal
        // reads, so ask the database directly); they are deleted after commit.
        const keyRows = await tx.$queryRaw<{ k: string }[]>`
          SELECT "fileUrlStorageKey" AS k FROM "prescriptions"
            WHERE "patientId" = ${patientId} AND "fileUrlStorageKey" IS NOT NULL
          UNION ALL
          SELECT "prescriptionImageUrlStorageKey" AS k FROM "orders"
            WHERE "patientId" = ${patientId} AND "prescriptionImageUrlStorageKey" IS NOT NULL`;
        legacyObjectKeys = keyRows.map((r) => r.k);
        await tx.prescription.updateMany({
          where: { patientId },
          data: { fileUrl: null, fileName: null, fileType: null },
        });
        await tx.order.updateMany({
          where: { patientId },
          data: { prescriptionImageUrl: null },
        });
        await tx.cartItem.deleteMany({ where: { patientId } });
        await tx.appointment.updateMany({
          where: {
            patientId,
            date: { gte: storedFromInstant(now) },
            status: 'SCHEDULED',
          },
          data: { status: 'CANCELLED' },
        });
        await tx.patient.update({
          where: { id: patientId },
          data: {
            firstName: 'Deleted',
            lastName: 'Patient',
            phone: '',
            dateOfBirth: null,
            gender: null,
            address: null,
            nationalId: null,
            insuranceProvider: null,
            insurancePolicy: null,
            insuranceMemberId: null,
            insuranceCoverage: 0,
            lastLat: null,
            lastLng: null,
          },
        });
      }
    });

    // Dose log rows are removed after commit so a not-yet-migrated database cannot
    // abort the deletion; a repeat call retries any other failure.
    try {
      await this.prisma.doseEvent.deleteMany({ where: { userId: user.id } });
    } catch (e) {
      if (!isMissingTable(e)) {
        this.logger.warn(`dose log purge errored: ${(e as Error)?.name}`);
        reportSilentFailure('job', 'dose-events-purge', e);
      }
    }

    if (legacyObjectKeys.length > 0) {
      await purgeLegacyObjects(legacyObjectKeys);
    }

    // After commit: a storage failure can neither undo the deletion nor orphan a row.
    if (scansToPurge.length > 0) {
      try {
        await purgeScanObjects(
          this.prisma,
          this.scanStorage,
          scansToPurge,
          this.logger,
        );
      } catch (e) {
        this.logger.warn(`scan purge errored: ${(e as Error)?.name}`);
        reportSilentFailure('storage', 'scan-purge', e);
      }
    }

    return {
      deleted: true,
      anonymized: true,
      message:
        'Your account and your uploaded prescription scans have been deleted. Clinical and billing records are kept under an anonymous record, as health-record rules require.',
    };
  }

  // ========================================
  // UPDATE PATIENT PROFILE (Via User ID)
  // ========================================

  async updateProfile(userId: string, dto: UpdatePatientDto) {
    const patient = await this.findByUserId(userId);

    const updatedPatient = await this.prisma.patient.update({
      where: { id: patient.id },
      data: {
        ...dto,
        dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : undefined,
      },
    });

    return {
      message: 'Profile updated successfully',
      patient: updatedPatient,
    };
  }

  // ========================================
  // UPDATE INSURANCE INFO
  // ========================================

  async updateInsuranceInfo(
    userId: string,
    insuranceData: {
      insuranceProvider?: string;
      insurancePolicy?: string;
      insuranceMemberId?: string;
      insuranceCoverage?: number;
    },
  ) {
    const patient = await this.findByUserId(userId);

    // Defense in depth: coverage is server-derived, never outside 0..100.
    const data = { ...insuranceData };
    if (data.insuranceCoverage !== undefined) {
      data.insuranceCoverage = normalizeCoveragePct(data.insuranceCoverage);
    }

    return this.prisma.patient.update({
      where: { id: patient.id },
      data,
    });
  }

  // ========================================
  // GET PATIENT WITH ORDERS
  // ========================================

  async getPatientWithOrders(userId: string) {
    const patient = await this.prisma.patient.findUnique({
      where: { userId },
      include: {
        orders: {
          include: {
            pharmacy: { select: PUBLIC_PHARMACY_SELECT },
            orderItems: {
              include: {
                medication: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!patient) {
      throw new NotFoundException('Patient not found');
    }

    return patient;
  }

  // ========================================================
  // NEW MASTER MEDICAL HISTORY VIA MRN OR Patient ID (HIPAA Guarded & Audited)
  // ========================================================
  async getMasterMedicalHistory(
    mrn: string,
    userPayload: any,
    page: string,
    limit: string,
  ) {
    // 1. Resolve patient using either global MRN, hospital MRN, or direct UUID patient ID
    const patient = await this.prisma.patient.findFirst({
      where: {
        OR: [
          { id: mrn },
          { mrn: mrn },
          { hospitalRegistrations: { some: { mrn: mrn } } },
        ],
      },
    });

    if (!patient) {
      throw new NotFoundException(`Patient with MRN or ID "${mrn}" not found`);
    }

    let accessType = 'PATIENT_OWN';
    let doctorId: string | null = null;
    let scopeHospitalId: string | null = null;

    // 2. Consent-Based HIPAA Privacy Guard
    if (userPayload.role === 'PATIENT') {
      if (patient.userId !== userPayload.sub) {
        throw new ForbiddenException(
          'You can only access your own medical records',
        );
      }
      accessType = 'PATIENT_OWN';
    } else if (userPayload.role === 'DOCTOR') {
      const doctor = await this.prisma.doctor.findUnique({
        where: { userId: userPayload.sub },
      });
      if (!doctor) {
        throw new ForbiddenException('Doctor clinical profile not found');
      }
      doctorId = doctor.id;

      // Rule A: Active treating doctor boundary (active appointment: status in scheduled, arrived, in triage, ready for doctor)
      const activeAppointment = await this.prisma.appointment.findFirst({
        where: {
          patientId: patient.id,
          doctorId: doctor.id,
          status: {
            in: ['SCHEDULED', 'ARRIVED', 'IN_TRIAGE', 'READY_FOR_DOCTOR'],
          },
        },
      });

      if (activeAppointment) {
        accessType = 'TREAT_DOCTOR';
      } else {
        // Rule B: Temporary access token/consent check (expiresAt > now)
        const now = new Date();
        const validConsent = await this.prisma.medicalHistoryAccess.findFirst({
          where: {
            patientId: patient.id,
            doctorId: doctor.id,
            expiresAt: {
              gt: now,
            },
          },
        });

        if (!validConsent) {
          throw new ForbiddenException(
            'Access Denied: You must be a treating doctor with an active appointment or have active patient consent to read this medical history.',
          );
        }
        accessType = 'CONSENT_TOKEN';
      }
    } else if (userPayload.role === 'SUPER_ADMIN') {
      accessType = 'ADMIN';
    } else if (userPayload.role === 'HOSPITAL_ADMIN') {
      // A hospital admin sees only this patient's records at their own
      // hospital, and only when the patient has a relationship with it.
      const hospital = await this.prisma.hospital.findUnique({
        where: { userId: userPayload.sub },
        select: { id: true },
      });
      if (!hospital) {
        throw new ForbiddenException('Hospital profile not found');
      }
      const rel = { patientId: patient.id, hospitalId: hospital.id };
      const sel = { select: { id: true } };
      const hits = await Promise.all([
        this.prisma.hospitalPatientRegistration.findFirst({
          where: rel,
          ...sel,
        }),
        this.prisma.appointment.findFirst({ where: rel, ...sel }),
        this.prisma.prescription.findFirst({ where: rel, ...sel }),
        this.prisma.hospitalInvoice.findFirst({ where: rel, ...sel }),
      ]);
      if (!hits.some(Boolean)) {
        throw new NotFoundException(
          `Patient with MRN or ID "${mrn}" not found`,
        );
      }
      scopeHospitalId = hospital.id;
      accessType = 'ADMIN';
    } else {
      throw new ForbiddenException(
        'Role not authorized to access medical records',
      );
    }

    // Log the read request to the database-side immutable audit log
    await this.prisma.medicalRecordLog.create({
      data: {
        doctorId,
        patientId: patient.id,
        accessType,
        reason: `Aggregated medical history read for patient ${patient.id} requested by ${userPayload.role} ${userPayload.sub}`,
      },
    });

    // 3. Process Safe Pagination Arithmetic
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 10);
    const skip = (pageNum - 1) * limitNum;

    const rowScope = scopeHospitalId
      ? { patientId: patient.id, hospitalId: scopeHospitalId }
      : { patientId: patient.id };
    // 4. Parallel Query Aggregation
    const [
      appointments,
      prescriptions,
      invoices,
      totalAppointments,
      totalPrescriptions,
      totalInvoices,
    ] = await Promise.all([
      this.prisma.appointment.findMany({
        where: rowScope,
        include: { triageVitals: true },
        orderBy: { date: 'desc' },
        skip,
        take: limitNum,
      }),
      this.prisma.prescription.findMany({
        where: rowScope,
        include: { prescriptionMedications: true },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limitNum,
      }),
      this.prisma.hospitalInvoice.findMany({
        where: rowScope,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limitNum,
      }),
      this.prisma.appointment.count({ where: rowScope }),
      this.prisma.prescription.count({ where: rowScope }),
      this.prisma.hospitalInvoice.count({ where: rowScope }),
    ]);

    return {
      demographics: {
        firstName: patient.firstName,
        lastName: patient.lastName,
        dateOfBirth: patient.dateOfBirth,
        gender: patient.gender,
        bloodGroup: (patient as any).bloodGroup || null,
        insuranceProvider: patient.insuranceProvider,
      },
      appointments: appointments.map((a) => withAppointmentTime(a)),
      prescriptions,
      invoices,
      meta: {
        currentPage: pageNum,
        limit: limitNum,
        totalAppointments,
        totalPrescriptions,
        totalInvoices,
      },
    };
  }

  // ========================================
  // GET ACTIVE PRESCRIPTIONS (Patient Portal)
  // ========================================

  async getActivePrescriptions(userId: string) {
    const patient = await this.findByUserId(userId);

    return this.prisma.prescription.findMany({
      where: {
        patientId: patient.id,
        status: 'APPROVED',
      },
      select: {
        id: true,
        diagnosis: true,
        refillsAllowed: true,
        refillsRemaining: true,
        status: true,
        dispatchedAt: true,
        createdAt: true,
        prescriptionMedications: {
          select: {
            id: true,
            medicationName: true,
            dosage: true,
            frequency: true,
            duration: true,
            quantity: true,
            dispenseStatus: true,
            pharmacyId: true,
            fulfilledAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ========================================
  // GET RECEIPTS (Patient Portal — pharmacy + hospital billing)
  // ========================================

  /** Hospitals this patient is registered at (read-only; revoking is a policy follow-up). */
  async getLinkedHospitals(userId: string) {
    const patient = await this.findByUserId(userId);
    const rows = await this.prisma.hospitalPatientRegistration.findMany({
      where: { patientId: patient.id },
      select: {
        registeredAt: true,
        hospital: { select: { id: true, name: true, address: true } },
      },
      orderBy: { registeredAt: 'desc' },
      take: 200,
    });
    return rows.map((r) => ({
      hospitalId: r.hospital.id,
      name: r.hospital.name,
      address: r.hospital.address,
      registeredAt: r.registeredAt,
    }));
  }

  async getReceipts(userId: string) {
    const patient = await this.findByUserId(userId);

    const [pharmacyPayments, hospitalInvoices] = await Promise.all([
      this.prisma.payment.findMany({
        where: { order: { patientId: patient.id } },
        select: {
          id: true,
          amount: true,
          status: true,
          paymentMethod: true,
          receiptNumber: true,
          createdAt: true,
          order: {
            select: { orderNumber: true, pharmacy: { select: { name: true } } },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.hospitalInvoice.findMany({
        where: { patientId: patient.id },
        select: {
          id: true,
          totalAmount: true,
          paymentStatus: true,
          issuedAt: true,
          createdAt: true,
          hospital: { select: { name: true } },
          items: {
            select: { description: true, category: true, subtotal: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const receipts = [
      ...pharmacyPayments.map((p) => ({
        source: 'PHARMACY' as const,
        id: p.id,
        amount: p.amount,
        status: p.status,
        method: p.paymentMethod,
        receiptNumber: p.receiptNumber,
        provider: p.order.pharmacy.name,
        orderNumber: p.order.orderNumber,
        date: p.createdAt,
        lineItems: null as any,
      })),
      ...hospitalInvoices.map((inv) => ({
        source: 'HOSPITAL' as const,
        id: inv.id,
        amount: inv.totalAmount,
        status: inv.paymentStatus,
        method: null as string | null,
        receiptNumber: null as string | null,
        provider: inv.hospital.name,
        orderNumber: null as string | null,
        date: inv.issuedAt ?? inv.createdAt,
        lineItems: inv.items, // category here is the actual diagnostic-fee tag
      })),
    ];

    return receipts.sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
    );
  }

  // ========================================
  // GET DISCHARGE SUMMARIES (Patient Portal — list, no schema change)
  // ========================================

  async getDischargeSummaries(userId: string) {
    const patient = await this.findByUserId(userId);

    return this.prisma.inpatientAdmission.findMany({
      where: {
        patientId: patient.id,
        status: 'DISCHARGED',
      },
      select: {
        id: true,
        reason: true,
        wardName: true,
        bedNumber: true,
        admittedAt: true,
        dischargedAt: true,
        doctor: {
          select: { firstName: true, lastName: true, licenseNumber: true },
        },
      },
      orderBy: { dischargedAt: 'desc' },
    });
  }

  // ========================================
  // GENERATE DISCHARGE SUMMARY PDF (on-the-fly, no stored file)
  // ========================================

  async generateDischargeSummaryPdf(userId: string, admissionId: string) {
    const patient = await this.findByUserId(userId);

    const admission = await this.prisma.inpatientAdmission.findUnique({
      where: { id: admissionId },
      include: {
        doctor: {
          select: { firstName: true, lastName: true, licenseNumber: true },
        },
        hospital: { select: { name: true, address: true } },
      },
    });

    if (!admission || admission.patientId !== patient.id) {
      throw new NotFoundException('Discharge summary not found');
    }
    if (admission.status !== 'DISCHARGED') {
      throw new ForbiddenException(
        'This admission has not been discharged yet',
      );
    }

    return { patient, admission };
  }
}
