// backend/src/diagnostics/diagnostics.service.ts

import { withNestedAppointmentTime } from '../common/time/kigali';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  CreateDiagnosticOrderDto,
  UpdateDiagnosticOrderFindingsDto,
} from './dto';
import { findCallerHospitalId } from '../common/utils/caller-hospital.util';
import {
  DiagnosticStatus,
  DiagnosticType,
  NotificationType,
  UserRole,
} from '@prisma/client';

@Injectable()
export class DiagnosticsService {
  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationsService,
    private eventEmitter: EventEmitter2,
  ) {}

  /**
   * Hospital staff (technician, nurse, hospital admin) are tied to one hospital and may
   * only touch that hospital's diagnostic orders. SUPER_ADMIN is cross-hospital.
   * Out of scope is reported as 403, like the lab-results module.
   */
  private async staffHospitalScope(
    userId: string,
    role?: string,
  ): Promise<string | null> {
    if (role === 'SUPER_ADMIN') return null; // unrestricted
    const hospitalId = await findCallerHospitalId(this.prisma as any, userId);
    if (!hospitalId) {
      throw new ForbiddenException('You do not belong to a hospital');
    }
    return hospitalId;
  }

  // 1. Doctor requests a diagnostic test
  async create(userSubId: string, dto: CreateDiagnosticOrderDto) {
    // Confirm the doctor profile exists
    const doctor = await this.prisma.doctor.findUnique({
      where: { userId: userSubId },
    });
    if (!doctor) {
      throw new NotFoundException('Doctor profile not found for this user');
    }

    // Confirm patient exists
    const patient = await this.prisma.patient.findUnique({
      where: { id: dto.patientId },
    });
    if (!patient) {
      throw new NotFoundException('Patient not found');
    }

    // The patient must be linked to the ordering doctor's hospital (registered,
    // booked there or admitted there). Without that a doctor could order tests
    // for, and read the data of, any patient in the system.
    const [registration, visit, admission] = await Promise.all([
      this.prisma.hospitalPatientRegistration.findFirst({
        where: { patientId: dto.patientId, hospitalId: doctor.hospitalId },
        select: { patientId: true },
      }),
      this.prisma.appointment.findFirst({
        where: { patientId: dto.patientId, hospitalId: doctor.hospitalId },
        select: { id: true },
      }),
      this.prisma.inpatientAdmission.findFirst({
        where: { patientId: dto.patientId, hospitalId: doctor.hospitalId },
        select: { id: true },
      }),
    ]);
    if (!registration && !visit && !admission) {
      throw new ForbiddenException(
        'This patient is not linked to your hospital',
      );
    }

    // If appointment is linked, verify it exists and belongs to this patient and hospital
    if (dto.appointmentId) {
      const appointment = await this.prisma.appointment.findUnique({
        where: { id: dto.appointmentId },
      });
      if (!appointment) {
        throw new NotFoundException('Linked appointment not found');
      }
      if (
        appointment.patientId !== dto.patientId ||
        appointment.hospitalId !== doctor.hospitalId
      ) {
        throw new ForbiddenException(
          'The linked appointment does not match this patient and hospital',
        );
      }
    }

    // Create the order
    return this.prisma.diagnosticOrder.create({
      data: {
        patientId: dto.patientId,
        doctorId: doctor.id,
        appointmentId: dto.appointmentId || null,
        testType: dto.testType,
        icd10Code: dto.icd10Code,
        status: DiagnosticStatus.PENDING,
      },
      include: {
        patient: true,
        doctor: true,
      },
    });
  }

  // 2. Technicians view the queue of requests
  async getQueue(
    caller: { userId: string; role?: string },
    status?: DiagnosticStatus,
  ) {
    const hospitalId = await this.staffHospitalScope(
      caller.userId,
      caller.role,
    );
    const orders = await this.prisma.diagnosticOrder.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(hospitalId ? { doctor: { hospitalId } } : {}),
      },
      include: {
        patient: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            mrn: true,
            phone: true,
          },
        },
        doctor: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            licenseNumber: true,
            specialization: true,
          },
        },
        appointment: {
          select: {
            id: true,
            date: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return orders.map((o) => withNestedAppointmentTime(o));
  }

  // 3. View patient diagnostic history
  async getPatientHistory(
    patientId: string,
    caller: { userId: string; role?: string },
  ) {
    // Confirm patient exists
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
    });
    if (!patient) {
      throw new NotFoundException('Patient not found');
    }

    // A patient may only read their own history (out of scope == missing);
    // hospital staff only see the orders raised at their own hospital.
    let hospitalId: string | null = null;
    if (caller.role === 'PATIENT') {
      if (patient.userId !== caller.userId) {
        throw new NotFoundException('Patient not found');
      }
    } else {
      hospitalId = await this.staffHospitalScope(caller.userId, caller.role);
    }

    return this.prisma.diagnosticOrder.findMany({
      where: { patientId, ...(hospitalId ? { doctor: { hospitalId } } : {}) },
      include: {
        doctor: {
          select: {
            firstName: true,
            lastName: true,
            specialization: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // 4. Technician logs findings and finishes results
  async updateFindings(
    id: string,
    technicianSubId: string,
    dto: UpdateDiagnosticOrderFindingsDto,
    role?: string,
  ) {
    const order = await this.prisma.diagnosticOrder.findUnique({
      where: { id },
      include: {
        patient: true,
        doctor: true,
      },
    });
    if (!order) {
      throw new NotFoundException('Diagnostic order not found');
    }
    const scope = await this.staffHospitalScope(technicianSubId, role);
    if (scope && order.doctor.hospitalId !== scope) {
      throw new ForbiddenException(
        'This diagnostic order does not belong to your hospital',
      );
    }

    const previousStatus = order.status;
    const isCompleted = dto.status === DiagnosticStatus.COMPLETED;

    const updatedOrder = await this.prisma.diagnosticOrder.update({
      where: { id },
      data: {
        status: dto.status ?? order.status,
        findings: dto.findings ?? order.findings,
        resultValue: dto.resultValue ?? order.resultValue,
        // undefined leaves the stored file (column or object) untouched
        fileUrl: dto.fileUrl,
        fileName: dto.fileName ?? order.fileName,
        fileType: dto.fileType ?? order.fileType,
        technicianId: technicianSubId,
        completedAt: isCompleted ? new Date() : order.completedAt,
      },
      include: {
        patient: true,
        doctor: true,
      },
    });

    // Trigger notification if newly marked COMPLETED
    if (isCompleted && previousStatus !== DiagnosticStatus.COMPLETED) {
      // Find the Doctor's user account to send socket message
      const doctorUser = await this.prisma.doctor.findUnique({
        where: { id: order.doctorId },
        select: { userId: true },
      });

      if (doctorUser) {
        await this.notificationsService.create({
          userId: doctorUser.userId,
          type: NotificationType.CONSULTATION_COMPLETED,
          title: 'Diagnostic Results Finalized',
          message: `The diagnostic order for ${order.testType} for patient ${order.patient.firstName} ${order.patient.lastName} has been finalized by the laboratory.`,
        });
      }

      // Emit event to trigger background inventory deduction
      this.eventEmitter.emit('diagnostic.completed', {
        orderId: order.id,
      });
    }

    return updatedOrder;
  }

  // 5. Generate secure pre-signed S3 URL for authorized personnel
  async getSecureFileUrl(id: string, userSubId: string) {
    const order = await this.prisma.diagnosticOrder.findUnique({
      where: { id },
    });
    if (!order) {
      throw new NotFoundException('Diagnostic order not found');
    }
    if (!order.fileUrl) {
      throw new NotFoundException(
        'No file has been uploaded for this diagnostic order yet',
      );
    }

    // Retrieve the user requesting
    const user = await this.prisma.user.findUnique({
      where: { id: userSubId },
    });
    if (!user) {
      throw new NotFoundException('User profile not found');
    }

    let isAuthorized = false;

    // Check doctor authorization
    if (user.role === UserRole.DOCTOR) {
      const doctor = await this.prisma.doctor.findUnique({
        where: { userId: userSubId },
      });
      if (doctor && doctor.id === order.doctorId) {
        isAuthorized = true;
      }
    }
    // Check patient authorization
    else if (user.role === UserRole.PATIENT) {
      const patient = await this.prisma.patient.findUnique({
        where: { userId: userSubId },
      });
      if (patient && patient.id === order.patientId) {
        isAuthorized = true;
      }
    }
    // Check technician, admin, nurse authorization (hospital roles)
    else if (
      user.role === UserRole.TECHNICIAN ||
      user.role === UserRole.HOSPITAL_ADMIN ||
      user.role === UserRole.NURSE
    ) {
      const hospitalId = await findCallerHospitalId(
        this.prisma as any,
        userSubId,
      );
      const orderDoctor = await this.prisma.doctor.findUnique({
        where: { id: order.doctorId },
        select: { hospitalId: true },
      });
      isAuthorized =
        !!hospitalId && !!orderDoctor && orderDoctor.hospitalId === hospitalId;
    } else if (user.role === UserRole.SUPER_ADMIN) {
      isAuthorized = true;
    }

    if (!isAuthorized) {
      throw new ForbiddenException(
        'You are not authorized to access this diagnostic file report',
      );
    }

    // Diagnostic files are stored with the order (a data URI), so the
    // authorised caller gets the stored file itself. No made-up storage URL
    // and no credentials of any kind are ever returned. `expiresAt` is a
    // hint for how long a client should keep the content around.
    const expiresSeconds = Math.round((Date.now() + 15 * 60 * 1000) / 1000);

    return {
      secureUrl: order.fileUrl,
      fileName: order.fileName,
      fileType: order.fileType,
      expiresAt: new Date(expiresSeconds * 1000).toISOString(),
    };
  }
}
