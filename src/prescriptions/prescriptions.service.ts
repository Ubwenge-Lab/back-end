// backend/src/prescriptions/prescriptions.service.ts
// GEMINI AI VERSION - Free prescription reading

import { isPrescriptionIssuerOrHospitalStaff } from '../common/utils/caller-hospital.util';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PatientsService } from '../patients/patients.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MedicationsService } from '../medications/medications.service';
import { HospitalsService } from '../hospitals/hospitals.service';
import { CreatePrescriptionDto, UpdatePrescriptionStatusDto } from './dto';
import { isPrescriptionExpired } from './prescription-validity';
import { HospitalIssuePrescriptionDto } from './dto/hospital-issue-prescription.dto';
import { StaffService } from '../staff/staff.service';
import { OrdersService } from '../orders/orders.service';
import { ConfirmTranscriptionDto } from './dto/confirm-transcription.dto';
import { StaffDirectUploadPrescriptionDto } from './dto/staff-direct-upload.dto';
import * as bcrypt from 'bcrypt';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { APP_EVENTS } from '../common/constants/events.constant';
import { insuredInvoiceFields } from '../common/utils/insurance-coverage.util';
import { refreshPendingClaimAmount } from '../claims/claim-amount.util';
import axios from 'axios';
import {
  AppointmentStatus,
  DispenseStatus,
  PrescriptionMedication,
  PrescriptionStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import {
  DEFAULT_LIST_LIMIT,
  ListPage,
  ListPageParams,
  toListPage,
} from '../common/utils/pagination';
import * as QRCode from 'qrcode';
import { TriangulationService } from '../triangulation/triangulation.service';
import {
  ExternalFulfillmentWebhookDto,
  FulfillmentStatus,
} from './dto/external-fulfillment-webhook.dto';
import { PharmacyLocationDto } from '../pharmacies/dto/pharmacy_location.dto';
import { PUBLIC_PHARMACY_SELECT } from '../common/constants/public-selects';

interface ExtractedMedication {
  name: string;
  dosage?: string;
  frequency?: string;
  duration?: string;
  quantity?: number;
  matchedMedicationId?: string;
  matchedPharmacyId?: string;
  available?: boolean;
}

import { materializeDocumentValue } from '../common/legacy-documents/document-ref';

@Injectable()
export class PrescriptionsService {
  private readonly logger = new Logger(PrescriptionsService.name);
  private genAI: GoogleGenerativeAI | null = null;

  constructor(
    private prisma: PrismaService,
    private patientsService: PatientsService,
    private notificationsService: NotificationsService,
    private medicationsService: MedicationsService,
    private configService: ConfigService,
    private staffService: StaffService,
    private hospitalsService: HospitalsService,
    private triangulationService: TriangulationService,
    private ordersService: OrdersService,
    private eventEmitter: EventEmitter2,
  ) {
    // AI prescription reading is strictly opt-in: it needs both the explicit
    // AI_PRESCRIPTION_READING=true flag and a GEMINI_API_KEY. When either is
    // missing we stay silent (debug at most); uploads go to manual review.
    const enabled =
      this.configService.get<string>('AI_PRESCRIPTION_READING') === 'true';
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (enabled && apiKey) {
      this.genAI = new GoogleGenerativeAI(apiKey);
      this.logger.log('AI prescription reading enabled');
    } else {
      this.logger.debug('AI prescription reading disabled');
    }
  }

  // ========================================
  // CREATE PRESCRIPTION WITH AI READING
  // ========================================

  async create(userId: string, dto: CreatePrescriptionDto) {
    const patient = await this.patientsService.findByUserId(userId);

    // Create prescription record
    const prescription = await this.prisma.prescription.create({
      data: {
        patientId: patient.id,
        fileUrl: dto.fileUrl,
        fileName: dto.fileName,
        fileType: dto.fileType,
        status: 'PENDING',
      },
    });

    // Process prescription with AI (async - don't block response)
    if (this.genAI) {
      materializeDocumentValue(dto.fileUrl, userId)
        .then((v) => this.processPrescriptionWithAI(prescription.id, v as string))
        .catch((error) => {
          this.logger.error('AI processing failed', error);
        });
    }

    return {
      prescription,
      message: this.genAI
        ? 'Prescription uploaded successfully. AI is processing your prescription...'
        : 'Prescription uploaded successfully.',
    };
  }

  // ========================================
  // AI PRESCRIPTION PROCESSING
  // ========================================

  private async processPrescriptionWithAI(
    prescriptionId: string,
    fileUrl: string,
  ) {
    if (!this.genAI) {
      return;
    }

    try {
      // Update status to processing
      await this.prisma.prescription.update({
        where: { id: prescriptionId },
        data: { aiProcessingStatus: 'PROCESSING' },
      });

      // Extract medications from prescription image
      const extractedMeds =
        await this.extractMedicationsFromPrescription(fileUrl);

      if (extractedMeds.length === 0) {
        await this.prisma.prescription.update({
          where: { id: prescriptionId },
          data: {
            aiProcessingStatus: 'FAILED',
            aiProcessingError: 'No medications found in prescription',
          },
        });
        return;
      }

      // Match medications with available pharmacy inventory
      const matchedMeds =
        await this.matchMedicationsWithInventory(extractedMeds);

      // Store extracted medications in database
      await this.storePrescriptionMedications(prescriptionId, matchedMeds);

      // Update prescription status
      await this.prisma.prescription.update({
        where: { id: prescriptionId },
        data: {
          aiProcessingStatus: 'COMPLETED',
          extractedMedications: JSON.parse(JSON.stringify(matchedMeds)),
        },
      });

      // Notify patient that prescription is ready
      const prescription = await this.findById(prescriptionId);
      const availableCount = matchedMeds.filter((m) => m.available).length;
      const totalCount = matchedMeds.length;

      await this.notificationsService.create({
        patientId: prescription.patientId,
        type: 'PRESCRIPTION_APPROVED',
        title: 'Prescription Processed',
        message:
          availableCount === totalCount
            ? `All ${totalCount} medications are available! Ready to add to cart.`
            : `Found ${availableCount} of ${totalCount} medications available. Ready to add to cart!`,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error('AI processing error', error);
      await this.prisma.prescription.update({
        where: { id: prescriptionId },
        data: {
          aiProcessingStatus: 'FAILED',
          aiProcessingError: message,
        },
      });
    }
  }

  // ========================================
  // EXTRACT MEDICATIONS USING GEMINI AI
  // ========================================

  private async extractMedicationsFromPrescription(
    fileUrl: string,
  ): Promise<ExtractedMedication[]> {
    try {
      // Download image as base64
      const imageBase64 = await this.downloadImageAsBase64(fileUrl);

      // Use Gemini Flash model (free and fast)
      const model = this.genAI.getGenerativeModel({
        model: 'gemini-1.5-flash',
        generationConfig: {
          temperature: 0.1, // Low temperature for accuracy
          maxOutputTokens: 2048,
        },
      });

      const result = await model.generateContent([
        {
          inlineData: {
            data: imageBase64,
            mimeType: this.getMediaType(fileUrl),
          },
        },
        `Analyze this medical prescription image and extract ALL medications listed.

For each medication, extract:
- Medication name (generic or brand name)
- Dosage (e.g., "500mg", "10ml")
- Frequency (e.g., "twice daily", "every 8 hours")
- Duration (e.g., "7 days", "2 weeks")
- Quantity prescribed (number of tablets/bottles)

Return ONLY a JSON array with this exact structure:
[
  {
    "name": "medication name",
    "dosage": "dosage amount",
    "frequency": "how often",
    "duration": "treatment period",
    "quantity": number
  }
]

If you cannot read the prescription clearly, return an empty array [].
Do not include any explanation, only the JSON array.`,
      ]);

      // Parse Gemini's response
      const responseText = result.response.text();
      this.logger.debug('Gemini response received');

      // Extract JSON from response
      const jsonMatch = responseText.match(/\[[\s\S]*\]/);

      if (!jsonMatch) {
        this.logger.warn('No valid JSON found in Gemini response');
        return [];
      }

      const medications: ExtractedMedication[] = JSON.parse(jsonMatch[0]);
      this.logger.debug(
        `Extracted ${medications.length} medications from prescription`,
      );

      return medications;
    } catch (error: unknown) {
      this.logger.error('Gemini AI extraction error', error);
      throw new Error('Failed to extract medications from prescription');
    }
  }

  // ========================================
  // MATCH MEDICATIONS WITH PHARMACY INVENTORY
  // ========================================

  private async matchMedicationsWithInventory(
    extractedMeds: ExtractedMedication[],
  ): Promise<ExtractedMedication[]> {
    const matchedMeds: ExtractedMedication[] = [];

    for (const med of extractedMeds) {
      // Search for medication in all approved pharmacies
      const searchResult = await this.medicationsService.search({
        query: med.name,
        limit: 1,
      });

      if (searchResult.length > 0) {
        const foundMed = searchResult[0];
        matchedMeds.push({
          ...med,
          matchedMedicationId: foundMed.id,
          matchedPharmacyId: foundMed.pharmacyId,
          available: foundMed.quantity > 0,
        });
      } else {
        matchedMeds.push({
          ...med,
          available: false,
        });
      }
    }

    return matchedMeds;
  }

  // ========================================
  // STORE PRESCRIPTION MEDICATIONS
  // ========================================

  private async storePrescriptionMedications(
    prescriptionId: string,
    medications: ExtractedMedication[],
  ) {
    for (const med of medications) {
      await this.prisma.prescriptionMedication.create({
        data: {
          prescriptionId,
          medicationName: med.name,
          dosage: med.dosage,
          frequency: med.frequency,
          duration: med.duration,
          quantity: med.quantity || 1,
          matchedMedicationId: med.matchedMedicationId,
          available: med.available || false,
        },
      });
    }
  }

  // ========================================
  // GET PRESCRIPTION MEDICATIONS
  // ========================================

  async getPrescriptionMedications(prescriptionId: string) {
    return this.prisma.prescriptionMedication.findMany({
      where: { prescriptionId },
      include: {
        matchedMedication: {
          include: {
            pharmacy: { select: PUBLIC_PHARMACY_SELECT },
          },
        },
      },
    });
  }

  // ========================================
  // ADD PRESCRIPTION MEDICATIONS TO CART
  // ========================================

  async addPrescriptionToCart(userId: string, prescriptionId: string) {
    const patient = await this.patientsService.findByUserId(userId);
    const prescription = await this.findById(prescriptionId);

    // Verify prescription belongs to patient
    if (prescription.patientId !== patient.id) {
      throw new ForbiddenException('This prescription does not belong to you');
    }

    // Get all available medications from prescription
    const prescriptionMeds =
      await this.getPrescriptionMedications(prescriptionId);
    const availableMeds = prescriptionMeds.filter(
      (m) => m.available && m.matchedMedicationId,
    );

    if (availableMeds.length === 0) {
      throw new BadRequestException(
        'No available medications found in this prescription',
      );
    }

    // Group medications by pharmacy
    const medsByPharmacy = new Map<string, any[]>();
    for (const med of availableMeds) {
      const pharmacyId = med.matchedMedication.pharmacyId;
      if (!medsByPharmacy.has(pharmacyId)) {
        medsByPharmacy.set(pharmacyId, []);
      }
      medsByPharmacy.get(pharmacyId).push(med);
    }

    // Add to cart for each pharmacy
    const cartItems = [];
    for (const [pharmacyId, meds] of medsByPharmacy.entries()) {
      for (const med of meds) {
        // Check if item already in cart, if so update quantity
        const existingCartItem = await this.prisma.cartItem.findUnique({
          where: {
            patientId_medicationId: {
              patientId: patient.id,
              medicationId: med.matchedMedicationId,
            },
          },
        });

        if (existingCartItem) {
          const updatedItem = await this.prisma.cartItem.update({
            where: { id: existingCartItem.id },
            data: {
              quantity: existingCartItem.quantity + (med.quantity || 1),
            },
            include: {
              medication: true,
              pharmacy: { select: PUBLIC_PHARMACY_SELECT },
            },
          });
          cartItems.push(updatedItem);
        } else {
          const cartItem = await this.prisma.cartItem.create({
            data: {
              patientId: patient.id,
              pharmacyId,
              medicationId: med.matchedMedicationId,
              quantity: med.quantity || 1,
              prescriptionId,
            },
            include: {
              medication: true,
              pharmacy: { select: PUBLIC_PHARMACY_SELECT },
            },
          });
          cartItems.push(cartItem);
        }
      }
    }

    return {
      message: `Added ${cartItems.length} medications to cart from ${medsByPharmacy.size} pharmacy(ies)`,
      cartItems,
      unavailableMedications: prescriptionMeds.filter((m) => !m.available),
    };
  }

  // ========================================
  // EXISTING METHODS
  // ========================================

  /**
   * Read a prescription on behalf of an authenticated caller (GET /:id).
   * The prescription carries PHI (patient name, phone, address, diagnosis), so
   * access is limited to: the owning patient, the prescribing doctor, staff of
   * the prescribing hospital, a pharmacy branch/pharmacy with a real link to it
   * (counter upload, AI-matched stock, dispensing line or order), and
   * super/system admins. Everyone else gets 403.
   */
  async findByIdForCaller(id: string, caller: { sub: string; role: string }) {
    const prescription = await this.findById(id);
    if (!(await this.canReadPrescription(prescription, caller))) {
      throw new ForbiddenException(
        'You do not have access to this prescription',
      );
    }
    return prescription;
  }

  private async canReadPrescription(
    prescription: {
      id: string;
      hospitalId: string | null;
      doctorId: string | null;
      patient?: { userId?: string | null } | null;
    },
    caller: { sub: string; role: string },
  ): Promise<boolean> {
    const userId = caller.sub;
    if (caller.role === 'SUPER_ADMIN' || caller.role === 'SYSTEM_ADMIN') {
      return true;
    }
    // Owning patient
    if (
      prescription.patient?.userId &&
      prescription.patient.userId === userId
    ) {
      return true;
    }
    // Prescribing doctor, or any staff / admin of the prescribing hospital
    if (prescription.doctorId) {
      const doctor = await this.prisma.doctor.findFirst({
        where: { userId, id: prescription.doctorId },
        select: { id: true },
      });
      if (doctor) return true;
    }
    if (prescription.hospitalId) {
      const hospitalId = await this.resolveCallerHospitalId(userId);
      if (hospitalId && hospitalId === prescription.hospitalId) return true;
    }
    // Pharmacy side: resolve the caller's branch / pharmacy
    const staff = await this.prisma.staff.findFirst({
      where: { userId },
      select: { branchId: true },
    });
    const managedBranch = staff
      ? null
      : await this.prisma.branch.findFirst({
          where: { managerId: userId },
          select: { id: true },
        });
    const branchId = staff?.branchId ?? managedBranch?.id ?? null;
    const ownedPharmacy = await this.prisma.pharmacy.findFirst({
      where: { userId },
      select: { id: true },
    });
    let pharmacyId = ownedPharmacy?.id ?? null;
    if (!pharmacyId && branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: branchId },
        select: { pharmacyId: true },
      });
      pharmacyId = branch?.pharmacyId ?? null;
    }
    if (!branchId && !pharmacyId) return false;

    const orConditions: any[] = [];
    if (branchId) {
      orConditions.push({ branchId });
      orConditions.push({
        prescriptionMedications: { some: { matchedMedication: { branchId } } },
      });
      orConditions.push({ order: { is: { branchId } } });
    }
    if (pharmacyId) {
      orConditions.push({
        prescriptionMedications: {
          some: { OR: [{ pharmacyId }, { matchedMedication: { pharmacyId } }] },
        },
      });
      orConditions.push({ order: { is: { pharmacyId } } });
    }
    const linked = await this.prisma.prescription.findFirst({
      where: { id: prescription.id, OR: orConditions },
      select: { id: true },
    });
    return !!linked;
  }

  async findById(id: string) {
    const prescription = await this.prisma.prescription.findUnique({
      where: { id },
      include: {
        patient: {
          include: {
            user: {
              select: { email: true },
            },
          },
        },
      },
    });

    if (!prescription) {
      throw new NotFoundException('Prescription not found');
    }

    return prescription;
  }

  async findByPatient(userId: string) {
    const patient = await this.patientsService.findByUserId(userId);

    return this.prisma.prescription.findMany({
      where: { patientId: patient.id },
      orderBy: { createdAt: 'desc' },
      include: {
        _count: {
          select: { prescriptionMedications: true },
        },
      },
    });
  }

  async findByBranch(
    userId: string,
    statusStr?: string,
    page: ListPageParams = { take: DEFAULT_LIST_LIMIT },
  ): Promise<ListPage<any>> {
    let branchId: string;

    try {
      const staff = await this.staffService.findByUserId(userId);
      branchId = staff.branch.id;
    } catch (e) {
      // Fall back to branch-manager resolution
      const branchManager = await this.prisma.branch.findFirst({
        where: { managerId: userId },
        select: { id: true },
      });
      if (!branchManager) {
        throw new ForbiddenException(
          'Only pharmacy staff can view branch prescriptions',
        );
      }
      branchId = branchManager.id;
    }

    const where: any = {
      OR: [
        // Staff/counter uploads are tagged with branchId directly (walk-ins)
        { branchId },
        // Patient uploads are linked through AI-matched inventory
        {
          prescriptionMedications: {
            some: {
              matchedMedication: {
                branchId: branchId,
              },
            },
          },
        },
      ],
    };

    if (statusStr) {
      where.status = statusStr;
    }

    const [fetched, total] = await Promise.all([
      this.prisma.prescription.findMany({
        where,
        // id is a tiebreaker so cursor paging is stable for equal createdAt
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take + 1,
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
        include: {
          // Review page needs to know whether a scan is attached and when it
          // arrived; never expose objectKey/sha256/URLs here.
          scans: {
            where: { deletedAt: null },
            select: { id: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
          },
          patient: {
            select: { firstName: true, lastName: true, phone: true },
          },
          prescriptionMedications: {
            where: {
              matchedMedication: {
                branchId: branchId,
              },
            },
            include: {
              matchedMedication: {
                select: {
                  name: true,
                  price: true,
                  quantity: true,
                  imageUrl: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.prescription.count({ where }),
    ]);
    const paged = toListPage(fetched, page.take, total);
    const rows = paged.items;

    // Prescription has no branch relation: resolve names in one query.
    const branchIds = [
      ...new Set(rows.map((r) => r.branchId).filter((b): b is string => !!b)),
    ];
    const branches = branchIds.length
      ? await this.prisma.branch.findMany({
          where: { id: { in: branchIds } },
          select: { id: true, name: true },
        })
      : [];
    const byId = new Map(branches.map((b) => [b.id, b]));
    return {
      ...paged,
      items: rows.map((r) => ({
        ...r,
        branch: r.branchId ? (byId.get(r.branchId) ?? null) : null,
      })),
    };
  }

  async updateStatus(
    id: string,
    dto: UpdatePrescriptionStatusDto,
    caller?: { sub: string; role: string },
  ) {
    const prescription = await this.findById(id);
    // Same tenancy rule as reading it: only staff with a real link to this
    // prescription (its branch, pharmacy, hospital) may change its status.
    if (caller && !(await this.canReadPrescription(prescription, caller))) {
      throw new ForbiddenException(
        'You do not have access to this prescription',
      );
    }
    if (dto.status === 'REJECTED' && !dto.rejectionReason?.trim()) {
      throw new BadRequestException('A rejection reason is required');
    }

    const updated = await this.prisma.prescription.update({
      where: { id },
      data: {
        status: dto.status,
        rejectionReason: dto.rejectionReason,
        reviewedAt: new Date(),
      },
    });

    if (dto.status === 'REJECTED') {
      await this.notificationsService.create({
        patientId: prescription.patientId,
        type: 'PRESCRIPTION_REJECTED',
        title: 'Prescription Rejected',
        message:
          dto.rejectionReason ||
          'Your prescription was rejected by the pharmacy.',
      });
    }

    if (dto.status === 'APPROVED') {
      try {
        await this.notificationsService.create({
          userId: prescription.patient.userId,
          type: 'PRESCRIPTION_DISPATCHED',
          title: 'Prescription Ready',
          message: 'Your prescription has been approved and is ready.',
        });
      } catch (error) {
        console.error(
          'Failed to send PRESCRIPTION_DISPATCHED notification:',
          error,
        );
      }
    }

    return updated;
  }

  // ========================================
  // EXTERNAL FULFILLMENT WEBHOOK CALLBACK
  // ========================================

  async processExternalFulfillment(dto: ExternalFulfillmentWebhookDto) {
    const {
      prescriptionId,
      pharmacyId,
      prescriptionMedicationIds,
      status,
      notes,
    } = dto;

    const outcome = await this.prisma.$transaction(
      async (tx) => {
        // Serialize callbacks for the same prescription so two pharmacies
        // cannot race the final status/refill transition.
        await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM prescriptions WHERE id = ${prescriptionId} FOR UPDATE
        `;

        // 1. Fetch prescription
        const prescription = await tx.prescription.findUnique({
          where: { id: prescriptionId },
          include: {
            prescriptionMedications: true,
            patient: { select: { userId: true } },
          },
        });

        if (!prescription) {
          throw new NotFoundException(
            `Prescription ${prescriptionId} not found`,
          );
        }

        // 2. Resolve every requested item strictly within this prescription.
        const requestedItemIds = [...new Set(prescriptionMedicationIds)];
        const targetItems = prescription.prescriptionMedications.filter(
          (item) => requestedItemIds.includes(item.id),
        );

        if (targetItems.length !== requestedItemIds.length) {
          throw new BadRequestException(
            'One or more medication IDs do not belong to this prescription',
          );
        }

        // Only the assigned pharmacy may update externally dispatched items.
        for (const item of targetItems) {
          if (item.isHospitalMed || item.pharmacyId !== pharmacyId) {
            throw new ForbiddenException(
              `Medication item ${item.id} is not assigned to this pharmacy`,
            );
          }
          if (
            item.dispenseStatus !== DispenseStatus.DISPATCHED_TO_PHARMACY &&
            item.dispenseStatus !== DispenseStatus.FULFILLED
          ) {
            throw new ConflictException(
              `Medication item ${item.id} has not been dispatched`,
            );
          }
        }

        const fulfilledItems = targetItems.filter(
          (item) => item.dispenseStatus === DispenseStatus.FULFILLED,
        );

        // Never let a delayed callback regress already-fulfilled medication.
        if (
          fulfilledItems.length > 0 &&
          status !== FulfillmentStatus.FULFILLED
        ) {
          throw new ConflictException(
            'Fulfilled medication items cannot be moved back to an earlier state',
          );
        }

        const itemsToUpdate = targetItems.filter(
          (item) => item.dispenseStatus !== DispenseStatus.FULFILLED,
        );

        if (itemsToUpdate.length === 0) {
          return {
            result: {
              message:
                'Items have already been fulfilled (idempotent response)',
              prescriptionId,
              itemsUpdated: 0,
              isFullyFulfilled:
                prescription.status === PrescriptionStatus.APPROVED,
              status: prescription.status,
            },
            notification: null,
          };
        }

        // 3. Update only validated rows belonging to this prescription/pharmacy.
        const newDispenseStatus: DispenseStatus =
          status === FulfillmentStatus.FULFILLED
            ? DispenseStatus.FULFILLED
            : DispenseStatus.DISPATCHED_TO_PHARMACY;

        const now = new Date();
        const updatedItems = await tx.prescriptionMedication.updateMany({
          where: {
            id: { in: itemsToUpdate.map((item) => item.id) },
            prescriptionId,
            pharmacyId,
            isHospitalMed: false,
          },
          data: {
            dispenseStatus: newDispenseStatus,
            fulfilledAt:
              status === FulfillmentStatus.FULFILLED ? now : undefined,
            available:
              status === FulfillmentStatus.FULFILLED ? true : undefined,
          },
        });

        if (updatedItems.count !== itemsToUpdate.length) {
          throw new ConflictException(
            'Medication assignments changed while processing the callback',
          );
        }

        // 4. Re-fetch all prescription medications to calculate complete state
        const allItems = await tx.prescriptionMedication.findMany({
          where: { prescriptionId },
        });

        const isFullyFulfilled =
          allItems.length > 0 &&
          allItems.every(
            (item) =>
              item.dispenseStatus === DispenseStatus.HOSPITAL_DISPENSED ||
              item.dispenseStatus === DispenseStatus.FULFILLED,
          );

        let updatedPrescription = prescription;

        if (isFullyFulfilled) {
          updatedPrescription = await tx.prescription.update({
            where: { id: prescriptionId },
            data: {
              status: PrescriptionStatus.APPROVED,
              refillsRemaining:
                prescription.refillsRemaining > 0
                  ? { decrement: 1 }
                  : undefined,
            },
            include: {
              prescriptionMedications: true,
              patient: { select: { userId: true } },
            },
          });
        }

        return {
          result: {
            message: 'Fulfillment callback processed successfully',
            prescriptionId,
            itemsUpdated: updatedItems.count,
            isFullyFulfilled,
            status: updatedPrescription.status,
          },
          notification: {
            userId: prescription.patient.userId,
            type: 'PRESCRIPTION_APPROVED',
            title: 'Prescription Order Fulfilled',
            message:
              status === FulfillmentStatus.FULFILLED
                ? `Your medication order for prescription ${prescriptionId} has been fulfilled by the partner pharmacy.`
                : `Update on prescription ${prescriptionId}: Fulfillment status is ${status}.`,
            notes,
          },
        };
      },
      { timeout: 20000 },
    );

    // Notify only after the state transaction has committed.
    if (outcome.notification) {
      const notificationMessage = outcome.notification.notes
        ? `${outcome.notification.message} Notes: ${outcome.notification.notes}`
        : outcome.notification.message;
      try {
        await this.notificationsService.create({
          userId: outcome.notification.userId,
          type: outcome.notification.type,
          title: outcome.notification.title,
          message: notificationMessage,
        });
      } catch (error) {
        this.logger.error('Failed to send fulfillment notification', error);
      }
    }

    return outcome.result;
  }

  // ========================================
  // HELPER: DOWNLOAD IMAGE AS BASE64
  // Works with both legacy HTTP URLs (S3) and new data URIs (DB storage)
  // ========================================

  private async downloadImageAsBase64(fileUrl: string): Promise<string> {
    // Data URI format: "data:<mime>;base64,<data>"
    if (fileUrl.startsWith('data:')) {
      const commaIdx = fileUrl.indexOf(',');
      if (commaIdx === -1) throw new Error('Invalid data URI format');
      return fileUrl.slice(commaIdx + 1); // already base64
    }

    // Legacy: HTTP/HTTPS URL (S3 or other)
    try {
      const response = await axios.get(fileUrl, {
        responseType: 'arraybuffer',
      });
      return Buffer.from(response.data).toString('base64');
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to download image: ${message}`);
    }
  }

  private getMediaType(fileUrl: string): string {
    // Data URI carries MIME type directly: "data:image/png;base64,..."
    if (fileUrl.startsWith('data:')) {
      const mime = fileUrl.split(';')[0].replace('data:', '');
      return mime || 'image/jpeg';
    }

    // Legacy: infer from file extension
    const extension = fileUrl.split('.').pop()?.toLowerCase();
    switch (extension) {
      case 'png':
        return 'image/png';
      case 'gif':
        return 'image/gif';
      case 'webp':
        return 'image/webp';
      case 'pdf':
        return 'application/pdf';
      case 'jpg':
      case 'jpeg':
      default:
        return 'image/jpeg';
    }
  }
  // 1. Serialization and cryptographic HMAC-SHA256 signature generator
  generatePrescriptionHash(
    doctorLicense: string,
    patientId: string,
    medications: any[],
    date: Date,
  ): string {
    // Sort medications deterministically to avoid array order mismatches
    const canonicalMeds = medications
      .map((med) => {
        const name = (med.name || '').toLowerCase().trim();
        const dosage = (med.dosage || '').toLowerCase().trim();
        const qty = med.quantity ?? 1;
        return `${name}:${dosage}:${qty}`;
      })
      .sort()
      .join(',');

    // Canonical representation
    const serialized = [
      doctorLicense.toLowerCase().trim(),
      patientId.toLowerCase().trim(),
      canonicalMeds,
      date.toISOString(),
    ].join('|');

    const secret =
      this.configService.get<string>('JWT_SECRET') ||
      'default-prescription-secret-key-2026';
    return crypto.createHmac('sha256', secret).update(serialized).digest('hex');
  }

  // 2. Base64 QR Code Generator
  async generateQrCode(prescriptionId: string, hash: string): Promise<string> {
    const payload = JSON.stringify({
      id: prescriptionId,
      hash: hash,
    });
    return QRCode.toDataURL(payload);
  }

  // 3. Verification & Refill Decrement Logic
  async verifyPrescription(payload: { id?: string; qrCodePayload?: string }) {
    let prescriptionId = payload.id;
    let qrHash: string | undefined;

    if (!prescriptionId && !payload.qrCodePayload) {
      throw new BadRequestException(
        'Either prescription id or scanned QR code payload must be provided',
      );
    }

    // If scanned QR payload is passed, parse the JSON
    if (payload.qrCodePayload) {
      try {
        const parsed = JSON.parse(payload.qrCodePayload);
        if (parsed.id) {
          prescriptionId = parsed.id;
          qrHash = parsed.hash;
        }
      } catch (e) {
        throw new BadRequestException('Invalid QR code payload format');
      }
    }

    const prescription = await this.prisma.prescription.findUnique({
      where: { id: prescriptionId },
      include: {
        doctor: true,
        patient: { select: { userId: true, firstName: true, lastName: true } },
        prescriptionMedications: true,
      },
    });

    if (!prescription) {
      throw new NotFoundException('Prescription not found');
    }

    // Retrieve active medications list in original format
    const medications = prescription.prescriptionMedications.map((m) => ({
      name: m.medicationName,
      dosage: m.dosage,
      quantity: m.quantity,
    }));

    const doctorLicense = prescription.doctor?.licenseNumber || '';

    // Recalculate signature to check for tampering
    const computedHash = this.generatePrescriptionHash(
      doctorLicense,
      prescription.patientId,
      medications,
      prescription.createdAt,
    );

    const storedHash = prescription.verificationHash;
    const isTampered =
      computedHash !== storedHash || (qrHash && qrHash !== storedHash);

    const details = {
      id: prescription.id,
      patientId: prescription.patientId,
      patientName: `${prescription.patient.firstName} ${prescription.patient.lastName}`,
      doctorId: prescription.doctorId,
      doctorLicense: doctorLicense,
      medications,
      refillsAllowed: prescription.refillsAllowed,
      refillsRemaining: prescription.refillsRemaining,
      createdAt: prescription.createdAt,
    };

    // A. TAMPERED CHECK
    if (isTampered) {
      return {
        status: 'TAMPERED',
        prescriptionDetails: details,
      };
    }

    // B. EXPIRED CHECK: same validity window as ordering (PRESCRIPTION_VALIDITY_DAYS, default 7).
    if (isPrescriptionExpired(prescription.createdAt)) {
      return {
        status: 'EXPIRED',
        prescriptionDetails: details,
      };
    }

    // C. FILLED CHECK (0 Refills Remaining)
    if (prescription.refillsRemaining <= 0) {
      return {
        status: 'FILLED',
        prescriptionDetails: details,
      };
    }

    // D. VALID: consume one refill with a conditional, atomic update so that
    // concurrent scans cannot all observe a positive count and drive
    // refillsRemaining below zero. Exactly one caller gets count === 1.
    const consumed = await this.prisma.prescription.updateMany({
      where: { id: prescription.id, refillsRemaining: { gt: 0 } },
      data: { refillsRemaining: { decrement: 1 } },
    });
    if (consumed.count !== 1) {
      return {
        status: 'FILLED',
        prescriptionDetails: { ...details, refillsRemaining: 0 },
      };
    }
    const updated = { refillsRemaining: prescription.refillsRemaining - 1 };

    return {
      status: 'VALID',
      prescriptionDetails: {
        ...details,
        refillsRemaining: updated.refillsRemaining,
      },
    };
  }

  // ========================================
  // HOSPITAL PRESCRIPTION ISSUE — STOCK CHECK + PHARMACY FALLBACK
  // ========================================

  async emitHospitalDigitalPrescription(
    doctorUserId: string,
    dto: HospitalIssuePrescriptionDto,
  ) {
    let newInsuredInvoiceId: string | null = null;
    const result = await this.prisma.$transaction(
      async (tx) => {
        // Resolve doctor
        const doctor = await tx.doctor.findUnique({
          where: { userId: doctorUserId },
        });
        if (!doctor) {
          throw new ForbiddenException(
            'Profile validation failed: active doctor account not found',
          );
        }

        // Daybreak C1: the encounter is the only source of identity. Load the
        // appointment through a caller-scoped query so a doctor can only act on
        // their own encounters, then derive patient and hospital from it.
        const appointment = await tx.appointment.findFirst({
          where: { id: dto.appointmentId, doctorId: doctor.id },
        });
        if (!appointment) {
          // 403 (not 404) for out-of-scope IDs; never confirm another
          // tenant's encounter exists.
          throw new ForbiddenException(
            'You are not authorized to prescribe for this encounter',
          );
        }
        if (appointment.hospitalId !== doctor.hospitalId) {
          throw new ForbiddenException(
            'Encounter does not belong to your hospital',
          );
        }
        if (
          appointment.status === AppointmentStatus.CANCELLED ||
          appointment.status === AppointmentStatus.NO_SHOW
        ) {
          throw new ForbiddenException(
            `Cannot prescribe for a ${appointment.status} encounter`,
          );
        }
        // patientId/hospitalId in the body are deprecated; if sent they must
        // agree with the encounter, they are never used as identity.
        if (
          (dto.patientId && dto.patientId !== appointment.patientId) ||
          (dto.hospitalId && dto.hospitalId !== appointment.hospitalId)
        ) {
          throw new ForbiddenException(
            'Patient or hospital does not match the encounter',
          );
        }
        const patientId = appointment.patientId;
        const hospitalId = appointment.hospitalId;

        // Load hospital for coordinates (needed for pharmacy fallback)
        const hospital = await tx.hospital.findUnique({
          where: { id: hospitalId },
        });
        if (!hospital) {
          throw new NotFoundException('Hospital not found');
        }

        // Format the custom prescription ID: EVUZE-PRESC-[YEAR]-[6-DIGIT-RANDOM]
        const year = new Date().getFullYear();
        let prescriptionId = '';
        let exists = true;
        while (exists) {
          const random6 = Math.floor(100000 + Math.random() * 900000);
          prescriptionId = `EVUZE-PRESC-${year}-${random6}`;
          const found = await tx.prescription.findUnique({
            where: { id: prescriptionId },
          });
          if (!found) exists = false;
        }

        const date = new Date();
        const verificationHash = this.generatePrescriptionHash(
          doctor.licenseNumber,
          patientId,
          dto.medications,
          date,
        );

        const qrCodeUrl = await this.generateQrCode(
          prescriptionId,
          verificationHash,
        );

        // Create parent prescription with security fields
        const prescription = await tx.prescription.create({
          data: {
            id: prescriptionId,
            patientId: patientId,
            doctorId: doctor.id,
            hospitalId: hospitalId,
            appointmentId: dto.appointmentId,
            diagnosis:
              dto.diagnosis?.trim() ||
              appointment.diagnosisSummary ||
              'Clinical Consultation',
            status: 'APPROVED',
            verificationHash,
            qrCodeUrl,
            refillsAllowed: dto.refillsAllowed ?? 1,
            refillsRemaining: dto.refillsAllowed ?? 1,
            createdAt: date,
          },
        });

        // Find or get encounter invoice for auto-population
        let invoice = await tx.hospitalInvoice.findUnique({
          where: { appointmentId: dto.appointmentId },
        });
        if (!invoice) {
          const insuredPatient = await tx.patient.findUnique({
            where: { id: patientId },
            select: { insuranceProvider: true, insuranceCoverage: true },
          });
          invoice = await tx.hospitalInvoice.create({
            data: {
              appointmentId: dto.appointmentId,
              patientId: patientId,
              hospitalId: hospitalId,
              totalAmount: 0,
              ...insuredInvoiceFields(insuredPatient ?? {}),
            },
          });
          if (invoice.insuranceCovered) {
            newInsuredInvoiceId = invoice.id;
          }
        }

        const prescriptionMeds: PrescriptionMedication[] = [];
        let invoiceAddedTotal = 0;

        // Load hospital inventory once and keep the in-memory quantity aligned
        // with atomic decrements performed during this transaction.
        const stockItems = await tx.hospitalDrugStock.findMany({
          where: { hospitalId: hospitalId },
          include: { drug: true },
        });
        let nearbyLocations: PharmacyLocationDto[] | undefined;

        for (const med of dto.medications) {
          const matchedStock = stockItems.find(
            (s) =>
              s.drug.brandName.toLowerCase().includes(med.name.toLowerCase()) ||
              s.drug.genericName.toLowerCase().includes(med.name.toLowerCase()),
          );

          const qty = med.quantity ?? 1;

          if (matchedStock && matchedStock.quantity >= qty) {
            // PATH A: Hospital stock available — dispense internally
            await tx.hospitalDrugStock.update({
              where: {
                drugId_hospitalId: {
                  drugId: matchedStock.drugId,
                  hospitalId: hospitalId,
                },
                quantity: { gte: qty }, // Atomic guard
              },
              data: { quantity: { decrement: qty } },
            });
            matchedStock.quantity -= qty;

            const pmRow = await tx.prescriptionMedication.create({
              data: {
                prescriptionId: prescription.id,
                medicationName: med.name,
                dosage: med.dosage,
                frequency: med.frequency,
                duration: med.duration,
                instructions: med.instructions ?? null,
                quantity: qty,
                isHospitalMed: true,
                hospitalDrugStockDrugId: matchedStock.drugId,
                hospitalDrugStockHospitalId: matchedStock.hospitalId,
                fulfilledAt: new Date(),
                dispenseStatus: 'HOSPITAL_DISPENSED',
                available: true,
              },
            });
            prescriptionMeds.push(pmRow);

            // Auto-add to invoice
            const unitPrice = Number(matchedStock.unitPrice);
            const subtotal = unitPrice * qty;
            await tx.hospitalInvoiceItem.create({
              data: {
                invoiceId: invoice.id,
                description: `${med.name} (hospital dispensed)`,
                quantity: qty,
                unitCost: unitPrice,
                subtotal,
                category: 'HOSPITAL_DRUG',
              },
            });
            invoiceAddedTotal += subtotal;
          } else {
            // PATH B: Hospital stock unavailable — route to 10 km triangulated pharmacy
            let assignedPharmacyId: string | null = null;
            let matchedMedId: string | null = null;

            if (hospital.latitude != null && hospital.longitude != null) {
              nearbyLocations ??=
                await this.triangulationService.getNearbyPharmacies(
                  hospital.latitude,
                  hospital.longitude,
                  10,
                );
              const fallbackPharmacy =
                await this.findNearestPharmacyWithStockWithinRadius(
                  hospital.latitude,
                  hospital.longitude,
                  med.name,
                  qty,
                  10, // 10 km radius limit
                  nearbyLocations,
                );

              if (fallbackPharmacy) {
                assignedPharmacyId = fallbackPharmacy.pharmacyId;
                matchedMedId = fallbackPharmacy.matchedMedicationId || null;
              }
            }

            const pmRow = await tx.prescriptionMedication.create({
              data: {
                prescriptionId: prescription.id,
                medicationName: med.name,
                dosage: med.dosage,
                frequency: med.frequency,
                duration: med.duration,
                instructions: med.instructions ?? null,
                quantity: qty,
                isHospitalMed: false,
                pharmacyId: assignedPharmacyId,
                matchedMedicationId: matchedMedId,
                dispenseStatus: 'PENDING',
                available: !!matchedMedId,
              },
            });
            prescriptionMeds.push(pmRow);

            if (assignedPharmacyId) {
              await tx.hospitalInvoiceItem.create({
                data: {
                  invoiceId: invoice.id,
                  description: `${med.name} (dispatched to 10km external pharmacy)`,
                  quantity: qty,
                  unitCost: 0,
                  subtotal: 0,
                  category: 'PHARMACY_DRUG',
                  pharmacyId: assignedPharmacyId,
                },
              });
            }

            if (!assignedPharmacyId) {
              // Flag on summary response or log warning
              this.logger.warn(
                `No partner pharmacy within 10km found for medication ${med.name} (Prescription: ${prescription.id})`,
              );
            }
          }
        }

        // Update invoice total
        if (invoiceAddedTotal > 0) {
          await tx.hospitalInvoice.update({
            where: { id: invoice.id },
            data: {
              totalAmount: {
                increment: invoiceAddedTotal,
              },
            },
          });
          // An existing insured invoice grew: keep its open claim in step.
          await refreshPendingClaimAmount(tx, invoice.id);
        }

        return {
          prescription: {
            ...prescription,
            prescriptionMedications: prescriptionMeds,
          },
          summary: {
            totalDrugs: dto.medications.length,
            hospitalDispensed: prescriptionMeds.filter((m) => m.isHospitalMed)
              .length,
            routedToPharmacy: prescriptionMeds.filter((m) => !m.isHospitalMed)
              .length,
          },
        };
      },
      { timeout: 20000 },
    );

    // The encounter invoice was created here for an insured patient and is
    // committed: let the claims listener open the claim (idempotent per
    // invoice). A claim failure must never fail the prescription.
    if (newInsuredInvoiceId) {
      try {
        await this.eventEmitter.emitAsync(APP_EVENTS.INVOICE_CREATED, {
          invoiceId: newInsuredInvoiceId,
        });
      } catch (error) {
        this.logger.error(
          `Failed to dispatch insurance claim for invoice ${newInsuredInvoiceId}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }

    // Tell the patient (after commit; create() never throws). Generic text on
    // purpose: no medicine names, no diagnosis, no doctor or hospital name.
    try {
      await this.notificationsService.create({
        patientId: result.prescription.patientId,
        prescriptionId: result.prescription.id,
        type: 'PRESCRIPTION_READY',
        title: 'New prescription',
        message: 'Your doctor sent you a prescription.',
      });
    } catch (error) {
      this.logger.warn(
        `Failed to notify patient of prescription ${result.prescription.id}: ${
          error instanceof Error ? error.name : 'unknown error'
        }`,
      );
    }
    return result;
  }

  // ========================================
  // EXTERNAL PHARMACY DISPATCH
  // ========================================

  async dispatchExternal(
    prescriptionId: string,
    caller?: { sub: string; role: string },
  ) {
    const prescription = await this.prisma.prescription.findUnique({
      where: { id: prescriptionId },
      include: {
        prescriptionMedications: {
          include: { matchedMedication: true },
        },
      },
    });

    if (!prescription) {
      throw new NotFoundException('Prescription not found');
    }

    // Only the issuing doctor, or staff/admin of the issuing hospital, may dispatch
    // a prescription: dispatching creates real orders in the patient's name.
    if (
      caller &&
      caller.role !== 'SUPER_ADMIN' &&
      !(await isPrescriptionIssuerOrHospitalStaff(
        this.prisma as any,
        prescription,
        caller.sub,
      ))
    ) {
      throw new ForbiddenException(
        'You are not allowed to dispatch this prescription',
      );
    }

    if (prescription.dispatchedAt) {
      throw new ConflictException(
        'This prescription has already been dispatched to external pharmacies',
      );
    }

    const externalItems = prescription.prescriptionMedications.filter(
      (item) =>
        !item.isHospitalMed && item.dispenseStatus === DispenseStatus.PENDING,
    );

    if (externalItems.length === 0) {
      throw new BadRequestException(
        'No items require external pharmacy dispatch',
      );
    }

    // Group items by the physical branch that owns the selected inventory.
    const byLocation = new Map<
      string,
      {
        pharmacyId: string;
        branchId: string;
        items: typeof externalItems;
      }
    >();
    for (const item of externalItems) {
      const medication = item.matchedMedication;
      if (
        !item.pharmacyId ||
        !medication ||
        medication.pharmacyId !== item.pharmacyId
      ) {
        throw new BadRequestException(
          `Item "${item.medicationName}" does not have valid external inventory assigned`,
        );
      }

      const locationKey = `${item.pharmacyId}:${medication.branchId}`;
      const group = byLocation.get(locationKey) ?? {
        pharmacyId: item.pharmacyId,
        branchId: medication.branchId,
        items: [],
      };
      group.items.push(item);
      byLocation.set(locationKey, group);
    }

    const createdOrders: Array<{ id: string }> = [];

    await this.prisma.$transaction(
      async (tx) => {
        const dispatchClaim = await tx.prescription.updateMany({
          where: { id: prescriptionId, dispatchedAt: null },
          data: {
            dispatchedAt: new Date(),
            status: PrescriptionStatus.PENDING,
          },
        });
        if (dispatchClaim.count !== 1) {
          throw new ConflictException(
            'This prescription has already been dispatched',
          );
        }

        for (const group of byLocation.values()) {
          let subtotal = 0;
          const orderItems: Array<{
            medicationId: string;
            quantity: number;
            price: number;
          }> = [];

          for (const item of group.items) {
            const medication = item.matchedMedication;
            const reservation = await tx.medication.updateMany({
              where: {
                id: medication.id,
                pharmacyId: group.pharmacyId,
                branchId: group.branchId,
                quantity: { gte: item.quantity },
              },
              data: { quantity: { decrement: item.quantity } },
            });

            if (reservation.count !== 1) {
              throw new ConflictException(
                `Insufficient stock for ${item.medicationName}; choose another pharmacy`,
              );
            }

            subtotal += medication.price * item.quantity;
            orderItems.push({
              medicationId: medication.id,
              quantity: item.quantity,
              price: medication.price,
            });
          }

          const order = await tx.order.create({
            data: {
              patientId: prescription.patientId,
              pharmacyId: group.pharmacyId,
              branchId: group.branchId,
              type: 'PICKUP',
              status: 'PENDING',
              subtotal,
              total: subtotal,
              totalItems: orderItems.reduce(
                (total, item) => total + item.quantity,
                0,
              ),
              paymentStatus: 'PENDING',
              prescriptionId:
                byLocation.size === 1 ? prescriptionId : undefined,
              orderItems: { create: orderItems },
            },
            select: { id: true },
          });
          createdOrders.push(order);
        }

        const dispatchedItems = await tx.prescriptionMedication.updateMany({
          where: {
            prescriptionId,
            id: { in: externalItems.map((item) => item.id) },
            dispenseStatus: DispenseStatus.PENDING,
          },
          data: { dispenseStatus: DispenseStatus.DISPATCHED_TO_PHARMACY },
        });

        if (dispatchedItems.count !== externalItems.length) {
          throw new ConflictException(
            'Prescription medication state changed during dispatch',
          );
        }
      },
      { timeout: 20000 },
    );

    return {
      message: `Dispatched ${externalItems.length} item(s) to ${byLocation.size} pharmacy location(s)`,
      orders: createdOrders,
    };
  }

  // ========================================
  // PATIENT PRESCRIPTIONS BY MRN
  // ========================================

  async findByPatientMrn(
    mrn: string,
    hospitalId: string,
    caller?: { sub: string; role: string },
  ) {
    if (!caller) throw new ForbiddenException('Access denied');
    const registration =
      await this.prisma.hospitalPatientRegistration.findUnique({
        where: { hospitalId_mrn: { hospitalId, mrn } },
      });

    // Tenant check: hospitalId and mrn come from the client. Patients may only
    // read their own record; staff only their own hospital's. Out-of-scope is
    // indistinguishable from missing (same 404).
    let allowed =
      caller.role === 'SUPER_ADMIN' || caller.role === 'SYSTEM_ADMIN';
    if (!allowed && registration) {
      if (caller.role === 'PATIENT') {
        const patient = await this.prisma.patient.findUnique({
          where: { id: registration.patientId },
          select: { userId: true },
        });
        allowed = patient?.userId === caller.sub;
      } else {
        allowed =
          (await this.resolveCallerHospitalId(caller.sub)) === hospitalId;
      }
    }
    if (registration && !allowed) {
      throw new NotFoundException(
        `No patient found with MRN ${mrn} at this hospital`,
      );
    }

    if (!registration) {
      throw new NotFoundException(
        `No patient found with MRN ${mrn} at this hospital`,
      );
    }

    const prescriptions = await this.prisma.prescription.findMany({
      where: { patientId: registration.patientId, hospitalId },
      orderBy: { createdAt: 'desc' },
      include: {
        prescriptionMedications: {
          select: {
            id: true,
            medicationName: true,
            dosage: true,
            frequency: true,
            duration: true,
            quantity: true,
            isHospitalMed: true,
            pharmacyId: true,
            fulfilledAt: true,
            dispenseStatus: true,
          },
        },
        doctor: {
          select: { firstName: true, lastName: true, specialization: true },
        },
      },
    });

    return prescriptions;
  }

  // ========================================
  // PATIENT PRESCRIPTIONS BY PATIENT UUID (E-2)
  // ========================================

  /**
   * Resolve the caller's hospital from server-side records (doctor, staff or
   * hospital owner) -- never from client input.
   */
  private async resolveCallerHospitalId(
    userId: string,
  ): Promise<string | null> {
    const doctor = await this.prisma.doctor.findFirst({
      where: { userId },
      select: { hospitalId: true },
    });
    if (doctor?.hospitalId) return doctor.hospitalId;
    const staff = await this.prisma.hospitalStaff.findFirst({
      where: { userId },
      select: { hospitalId: true },
    });
    if (staff?.hospitalId) return staff.hospitalId;
    const hospital = await this.prisma.hospital.findFirst({
      where: { userId },
      select: { id: true },
    });
    return hospital?.id ?? null;
  }

  async findByPatientId(patientId: string, callerUserId: string) {
    // Out-of-scope and missing are deliberately indistinguishable (404).
    const notFound = () =>
      new NotFoundException(`Patient ${patientId} not found`);

    const hospitalId = await this.resolveCallerHospitalId(callerUserId);
    if (!hospitalId) throw notFound();

    const [registration, appointment, admission] = await Promise.all([
      this.prisma.hospitalPatientRegistration.findFirst({
        where: { patientId, hospitalId },
        select: { id: true },
      }),
      this.prisma.appointment.findFirst({
        where: { patientId, hospitalId },
        select: { id: true },
      }),
      this.prisma.inpatientAdmission.findFirst({
        where: { patientId, hospitalId },
        select: { id: true },
      }),
    ]);
    if (!registration && !appointment && !admission) throw notFound();

    return this.prisma.prescription.findMany({
      where: { patientId, hospitalId },
      orderBy: { createdAt: 'desc' },
      include: {
        prescriptionMedications: {
          select: {
            id: true,
            medicationName: true,
            dosage: true,
            frequency: true,
            duration: true,
            quantity: true,
            isHospitalMed: true,
            pharmacyId: true,
            fulfilledAt: true,
            dispenseStatus: true,
          },
        },
        doctor: {
          select: { firstName: true, lastName: true, specialization: true },
        },
      },
    });
  }

  /**
   * Helper: Searches external pharmacies within 10 km radius that have the medication in stock
   */
  async findNearestPharmacyWithStockWithinRadius(
    originLat: number,
    originLng: number,
    medicationName: string,
    requiredQty: number,
    radiusKm: number = 10,
    knownNearbyLocations?: PharmacyLocationDto[],
  ): Promise<{
    pharmacyId: string;
    branchId: string;
    matchedMedicationId: string;
  } | null> {
    // 1. Fetch nearby pharmacies & branches within 10 km
    const nearbyLocations =
      knownNearbyLocations ??
      (await this.triangulationService.getNearbyPharmacies(
        originLat,
        originLng,
        radiusKm,
      ));

    if (!nearbyLocations || nearbyLocations.length === 0) {
      return null;
    }

    const nearbyBranches = nearbyLocations.filter(
      (
        location,
      ): location is PharmacyLocationDto & {
        pharmacyId: string;
        branchId: string;
      } =>
        typeof location.pharmacyId === 'string' &&
        typeof location.branchId === 'string',
    );
    if (nearbyBranches.length === 0) {
      return null;
    }

    // Fetch matching inventory for all nearby branches in one query.
    const availableMedications = await this.prisma.medication.findMany({
      where: {
        branchId: { in: nearbyBranches.map((location) => location.branchId) },
        quantity: { gte: requiredQty },
        name: { contains: medicationName, mode: 'insensitive' },
      },
      select: {
        id: true,
        pharmacyId: true,
        branchId: true,
      },
    });
    const medicationByBranch = new Map(
      availableMedications.map((medication) => [
        medication.branchId,
        medication,
      ]),
    );

    for (const location of nearbyBranches) {
      const medication = medicationByBranch.get(location.branchId);
      if (medication?.pharmacyId === location.pharmacyId) {
        return {
          pharmacyId: location.pharmacyId,
          branchId: location.branchId,
          matchedMedicationId: medication.id,
        };
      }
    }

    return null;
  }

  // ════════════════════════════════════════════════════════════════
  // UGANDA-PORTED (verified in back-end_uganda): counter workflows
  // ════════════════════════════════════════════════════════════════

  async staffDirectUpload(
    staffUserId: string,
    dto: StaffDirectUploadPrescriptionDto,
  ) {
    // Resolve staff branch
    const staff = await this.staffService
      .findByUserId(staffUserId)
      .catch(() => null);
    const branchManager = await this.prisma.branch.findFirst({
      where: { managerId: staffUserId },
    });

    const branchId = staff?.branchId ?? branchManager?.id;
    if (!branchId) {
      throw new ForbiddenException('Staff member is not assigned to a branch');
    }

    // Get pharmacy from branch
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { pharmacyId: true },
    });
    if (!branch) throw new NotFoundException('Branch not found');

    // If patientId provided, verify patient exists
    if (dto.patientId) {
      const patient = await this.prisma.patient.findUnique({
        where: { id: dto.patientId },
      });
      if (!patient) throw new NotFoundException('Patient not found');
    }

    // Walk-in: create (or reuse) a guest patient record
    const patientId =
      dto.patientId ??
      (await this.getOrCreateWalkInPatientId(branchId, {
        name: dto.patientName,
        phone: dto.patientPhone,
      }));

    // Create prescription record directly, tagged with the branch so the
    // pharmacist review queue can find it BEFORE the AI finishes matching.
    const prescription = await this.prisma.prescription.create({
      data: {
        patientId,
        branchId,
        fileUrl: dto.fileUrl,
        fileName: dto.fileName,
        fileType: dto.fileType,
        notes: dto.notes,
        status: 'PENDING',
        aiProcessingStatus: 'PENDING',
      },
    });

    // Trigger AI processing if enabled (same path as patient upload)
    if (this.genAI) {
      materializeDocumentValue(dto.fileUrl, staffUserId)
        .then((v) => this.processPrescriptionWithAI(prescription.id, v as string))
        .catch((err) => {
          console.error(
            'AI processing failed for staff-uploaded prescription:',
            err,
          );
        });
    }

    return {
      prescription,
      message: this.genAI
        ? 'Prescription uploaded by staff. AI is processing medications...'
        : 'Prescription uploaded by staff. Please verify manually.',
    };
  }

  // Helper: get or create a minimal guest "Walk-In Patient"
  private async getOrCreateWalkInPatientId(
    branchId: string,
    opts: { name?: string; phone?: string } = {},
  ): Promise<string> {
    const phone = opts.phone?.trim() || '0000000000';

    // Reuse an existing patient with the same phone (same person at the counter)
    const existing = await this.prisma.patient.findFirst({
      where: { phone },
      select: { id: true },
    });
    if (existing) return existing.id;

    // Create a minimal user + patient pair
    const randomPassword = crypto.randomBytes(12).toString('hex');
    const hashedPassword = await bcrypt.hash(randomPassword, 10);
    const email = `walkin-${crypto.randomBytes(6).toString('hex')}@evuze.local`;

    const name = opts.name?.trim() || 'Walk-in';
    const [first, ...rest] = name.split(/\s+/);

    const user = await this.prisma.user.create({
      data: {
        email,
        password: hashedPassword,
        role: 'PATIENT',
        isVerified: false,
        firstName: first || 'Walk-in',
        lastName: rest.join(' ') || 'Patient',
      },
    });

    const patient = await this.prisma.patient.create({
      data: {
        userId: user.id,
        firstName: first || 'Walk-in',
        lastName: rest.join(' ') || 'Patient',
        phone,
      },
    });

    return patient.id;
  }

  // Pharmacist confirms/corrects the transcription and can convert the
  // prescription into a structured order (or hand items to the POS cart).
  async confirmTranscription(
    staffUserId: string,
    prescriptionId: string,
    dto: ConfirmTranscriptionDto,
  ) {
    // Resolve staff branch (staff record or branch manager)
    const staff = await this.staffService
      .findByUserId(staffUserId)
      .catch(() => null);
    const branchManager = await this.prisma.branch.findFirst({
      where: { managerId: staffUserId },
    });
    const branchId = staff?.branchId ?? branchManager?.id;
    if (!branchId) {
      throw new ForbiddenException('Staff member is not assigned to a branch');
    }

    const prescription = await this.prisma.prescription.findUnique({
      where: { id: prescriptionId },
      include: { patient: { select: { id: true, userId: true } } },
    });
    if (!prescription) throw new NotFoundException('Prescription not found');

    // The prescription must belong to this branch's queue
    const inBranch =
      prescription.branchId === branchId ||
      (await this.prisma.prescriptionMedication.findFirst({
        where: {
          prescriptionId,
          matchedMedication: { branchId },
        },
      }));
    if (!inBranch) {
      throw new ForbiddenException(
        'Prescription does not belong to this branch',
      );
    }

    // Persist the confirmed (corrected) transcription. Once an order exists
    // for this prescription its typed lines are what the order was priced and
    // checked against, so they must not be replaced or re-approved: the check
    // and the replacement share one transaction.
    await this.prisma.$transaction(async (tx) => {
      const existingOrder = await tx.order.findFirst({
        where: { prescriptionId },
        select: { id: true },
      });
      if (existingOrder) {
        throw new ConflictException(
          'This prescription already has an order; its items can no longer be changed',
        );
      }
      await tx.prescriptionMedication.deleteMany({ where: { prescriptionId } });
      await tx.prescriptionMedication.createMany({
        data: dto.items.map((item) => ({
          prescriptionId,
          medicationName: item.name,
          dosage: item.dosage,
          frequency: item.frequency,
          duration: item.duration,
          quantity: item.quantity,
          matchedMedicationId: item.medicationId,
          available: Boolean(item.medicationId),
        })),
      });
    });

    const updated = await this.prisma.prescription.update({
      where: { id: prescriptionId },
      data: {
        status: 'APPROVED',
        reviewedAt: new Date(),
        aiProcessingStatus: 'COMPLETED',
      },
    });

    // Resolve item prices/stock from branch inventory for the POS cart
    const itemsWithPrice = await Promise.all(
      dto.items.map(async (item) => {
        let price = 0;
        let available = false;
        if (item.medicationId) {
          const med = await this.prisma.medication.findFirst({
            where: { id: item.medicationId, branchId },
            select: { id: true, name: true, price: true, quantity: true },
          });
          if (med) {
            price = Number(med.price);
            available = med.quantity >= item.quantity;
          }
        }
        return { ...item, price, available };
      }),
    );

    // Optional: create a structured order on behalf of the patient
    let order: unknown = null;
    if (dto.createOrder) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: branchId },
        select: { pharmacyId: true },
      });
      if (!branch) throw new NotFoundException('Branch not found');
      if (!prescription.patient)
        throw new BadRequestException('Prescription has no patient');

      order = await this.ordersService.create(staffUserId, {
        pharmacyId: branch.pharmacyId,
        branchId,
        type: dto.type ?? 'PICKUP',
        items: dto.items
          .filter((i) => i.medicationId)
          .map((i) => ({
            medicationId: i.medicationId,
            quantity: i.quantity,
          })),
        paymentMethod: dto.paymentMethod ?? 'CASH',
        patientId: prescription.patient.id,
        prescriptionId,
      });
    }

    return {
      prescription: updated,
      items: itemsWithPrice,
      order,
    };
  }
}
