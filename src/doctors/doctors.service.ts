import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import {
  appointmentInstant,
  formatKigaliDateTime,
  leaveBoundToStored,
  storedKigaliDay,
} from '../common/time/kigali';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';
import { UpdateDoctorMeDto } from './dto/update-doctor-me.dto';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateDoctorDto, DoctorFilterDto } from './dto';
import { RequestLeaveDto } from './dto/request-leave.dto';

const doctorInclude = {
  // Never `include: true`: the User row holds the password and refresh-token hashes.
  user: {
    select: {
      id: true,
      email: true,
      role: true,
      isActive: true,
      firstName: true,
      lastName: true,
      hospitalStaff: {
        select: { firstName: true, lastName: true, phone: true, status: true },
      },
    },
  },
  hospital: { select: { id: true, name: true, address: true, phone: true } },
};

@Injectable()
export class DoctorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ========================================
  // LIST ALL DOCTORS (with optional filters)
  // ========================================

  async findAll(filters: DoctorFilterDto) {
    // Removed (deactivated) doctors are not listed.
    const where: any = { user: { isActive: true } };

    if (filters.specialty) {
      where.specialization = {
        contains: filters.specialty,
        mode: 'insensitive',
      };
    }

    if (filters.available !== undefined) {
      where.isAvailable = filters.available;
    }

    return this.prisma.doctor.findMany({ where, include: doctorInclude });
  }

  // ========================================
  // LIST DOCTORS BY HOSPITAL
  // ========================================

  async findByHospital(hospitalId: string, filters: DoctorFilterDto) {
    const hospital = await this.prisma.hospital.findUnique({
      where: { id: hospitalId },
    });
    if (!hospital) throw new NotFoundException('Hospital not found');

    const where: any = { hospitalId, user: { isActive: true } };

    if (filters.specialty) {
      where.specialization = {
        contains: filters.specialty,
        mode: 'insensitive',
      };
    }

    if (filters.available !== undefined) {
      where.isAvailable = filters.available;
    }

    return this.prisma.doctor.findMany({ where, include: doctorInclude });
  }

  // ========================================
  // GET SINGLE DOCTOR
  // ========================================

  async findOne(id: string) {
    const doctor = await this.prisma.doctor.findUnique({
      where: { id },
      include: doctorInclude,
    });

    if (!doctor) throw new NotFoundException('Doctor not found');
    return doctor;
  }

  // ========================================
  // DOCTOR DASHBOARD STATS (Doctor only)
  // Returns stats scoped to the calling doctor's own appointments.
  // ========================================

  async getDoctorDashboard(doctorUserId: string) {
    const doctor = await this.prisma.doctor.findUnique({
      where: { userId: doctorUserId },
      include: { hospital: { select: { id: true, name: true } } },
    });
    if (!doctor) throw new ForbiddenException('Doctor profile not found');

    const now = new Date();
    // Kigali calendar day, as stored appointment values (works in both storage modes)
    const { start: today, end: tomorrow } = storedKigaliDay(now);

    // All appointments for this doctor
    const allAppointments = await this.prisma.appointment.findMany({
      where: { doctorId: doctor.id },
      select: {
        id: true,
        date: true,
        status: true,
        patientId: true,
      },
    });

    const todayCount = allAppointments.filter((a) => {
      const d = new Date(a.date);
      return (
        d >= today &&
        d < tomorrow &&
        [
          'SCHEDULED',
          'CONFIRMED',
          'PENDING',
          'ARRIVED',
          'READY_FOR_DOCTOR',
        ].includes(a.status)
      );
    }).length;

    const uniquePatients = new Set(allAppointments.map((a) => a.patientId))
      .size;
    const completedCount = allAppointments.filter(
      (a) => a.status === 'COMPLETED',
    ).length;
    const totalCount = allAppointments.length;

    // Appointment status breakdown for patient categories donut
    const statusCounts: Record<string, number> = {};
    for (const a of allAppointments) {
      statusCounts[a.status] = (statusCounts[a.status] ?? 0) + 1;
    }

    // Weekly visit buckets — last 4 weeks
    const weeklyVisits = Array.from({ length: 4 }, (_, i) => {
      const end = new Date(now);
      end.setDate(now.getDate() - i * 7);
      const start = new Date(end);
      start.setDate(end.getDate() - 6);
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);

      const label = `${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
      const count = allAppointments.filter((a) => {
        const d = new Date(a.date);
        return d >= start && d <= end;
      }).length;

      return { label, count };
    }).reverse();

    return {
      todayAppointments: todayCount,
      totalPatients: uniquePatients,
      completedConsults: completedCount,
      totalAppointments: totalCount,
      appointmentsByStatus: statusCounts,
      weeklyVisits,
      doctorName:
        `${doctor.firstName ?? ''} ${doctor.lastName ?? ''}`.trim() || null,
      specialization: doctor.specialization,
      hospitalName: doctor.hospital?.name ?? null,
      licenseNumber: doctor.licenseNumber,
      workingHours: null,
    };
  }

  // ========================================
  // DOCTOR SELF-SERVICE PROFILE (Gap E-3)
  // ========================================

  async getDoctorMe(userId: string) {
    const doctor = await this.prisma.doctor.findUnique({
      where: { userId },
      include: {
        hospital: { select: { id: true, name: true } },
        user: { select: { email: true } },
      },
    });
    if (!doctor) throw new ForbiddenException('Doctor profile not found');
    return {
      ...doctor,
      email: doctor.user?.email ?? null,
      hospitalName: doctor.hospital?.name ?? null,
    };
  }

  async updateDoctorMe(userId: string, dto: UpdateDoctorMeDto) {
    const doctor = await this.prisma.doctor.findUnique({ where: { userId } });
    if (!doctor) throw new ForbiddenException('Doctor profile not found');

    const data: Record<string, unknown> = {};
    if (dto.phone !== undefined) data.phone = dto.phone;
    if (dto.bio !== undefined) data.bio = dto.bio;
    if (dto.specialization !== undefined)
      data.specialization = dto.specialization;

    return this.prisma.doctor.update({ where: { id: doctor.id }, data });
  }

  // ========================================
  // UPDATE DOCTOR PROFILE (Hospital Admin only)
  // ========================================

  async update(
    hospitalAdminUserId: string,
    doctorId: string,
    dto: UpdateDoctorDto,
  ) {
    const hospital = await this.prisma.hospital.findFirst({
      where: { userId: hospitalAdminUserId },
    });

    if (!hospital)
      throw new ForbiddenException('Only hospital admins can update doctors');

    const doctor = await this.prisma.doctor.findUnique({
      where: { id: doctorId },
    });
    if (!doctor) throw new NotFoundException('Doctor not found');

    if (doctor.hospitalId !== hospital.id) {
      throw new ForbiddenException(
        'You can only update doctors in your hospital',
      );
    }

    if (dto.licenseNumber && dto.licenseNumber !== doctor.licenseNumber) {
      const conflict = await this.prisma.doctor.findUnique({
        where: { licenseNumber: dto.licenseNumber },
      });
      if (conflict)
        throw new ConflictException('License number already registered');
    }

    return this.prisma.doctor.update({
      where: { id: doctorId },
      data: dto,
      include: doctorInclude,
    });
  }

  // ========================================
  // REMOVE DOCTOR (Hospital Admin only)
  // ========================================

  /**
   * Removal is a safe off-boarding, never a hard delete: clinical records
   * (prescriptions, appointments, diagnostic orders, access logs) stay intact.
   * Future appointments are cancelled and their patients notified, the account
   * is deactivated and every session revoked, and an audit row is written.
   */
  async remove(
    hospitalAdminUserId: string,
    doctorId: string,
    ctx: { ip?: string; userAgent?: string; email?: string } = {},
  ) {
    const hospital = await this.prisma.hospital.findFirst({
      where: { userId: hospitalAdminUserId },
    });
    if (!hospital)
      throw new ForbiddenException('Only hospital admins can remove doctors');

    const doctor = await this.prisma.doctor.findUnique({
      where: { id: doctorId },
    });
    if (!doctor) throw new NotFoundException('Doctor not found');

    if (doctor.hospitalId !== hospital.id) {
      throw new ForbiddenException(
        'You can only remove doctors from your own hospital',
      );
    }

    const now = new Date();
    const candidates = await this.prisma.appointment.findMany({
      where: {
        doctorId: doctor.id,
        status: {
          in: ['SCHEDULED', 'ARRIVED', 'IN_TRIAGE', 'READY_FOR_DOCTOR'],
        },
        // generous lower bound; the exact instant is checked below
        date: { gte: new Date(now.getTime() - 24 * 3600_000) },
      },
      include: {
        patient: { select: { userId: true } },
        hospitalInvoice: { select: { paymentStatus: true } },
      },
    });
    const future = candidates.filter(
      (a) => appointmentInstant(a.date).getTime() >= now.getTime(),
    );

    await this.prisma.$transaction(
      async (tx) => {
        if (future.length > 0) {
          await tx.appointment.updateMany({
            where: { id: { in: future.map((a) => a.id) } },
            data: { status: 'CANCELLED' },
          });
        }
        await tx.doctorLeave.updateMany({
          where: { doctorId: doctor.id, status: 'PENDING' },
          data: {
            status: 'REJECTED',
            rejectionReason: 'Doctor removed from the hospital',
          },
        });
        await tx.doctor.update({
          where: { id: doctor.id },
          data: { isAvailable: false },
        });
        await tx.hospitalStaff.updateMany({
          where: { userId: doctor.userId },
          data: { status: 'INACTIVE' },
        });
        await tx.user.update({
          where: { id: doctor.userId },
          data: {
            isActive: false,
            refreshToken: null,
            tokenVersion: { increment: 1 },
          },
        });
        await tx.authSession.deleteMany({ where: { userId: doctor.userId } });
      },
      { timeout: 30000 },
    );

    const name =
      `Dr. ${doctor.firstName ?? ''} ${doctor.lastName ?? ''}`.trim();
    let notified = 0;
    for (const a of future) {
      try {
        await this.notifications.create({
          userId: a.patient.userId,
          type: 'ORDER_CANCELLED',
          title: 'Appointment Cancelled',
          message: `Your appointment on ${formatKigaliDateTime(appointmentInstant(a.date))} with ${name} has been cancelled because the doctor is no longer available at this hospital. Please book a new appointment.`,
        });
        notified++;
      } catch (e) {
        console.error(
          `Failed to notify patient for cancelled appointment ${a.id}:`,
          e,
        );
      }
    }

    // Money is never moved automatically here; paid visits are flagged for the admin.
    const paid = future.filter(
      (a) => a.hospitalInvoice?.paymentStatus === 'PAID',
    );
    if (paid.length > 0) {
      try {
        await this.notifications.create({
          userId: hospitalAdminUserId,
          type: 'ORDER_CANCELLED',
          title: 'Manual Refund Review Required',
          message: `${paid.length} cancelled appointment(s) of ${name} have paid invoices. Please review and refund where needed.`,
        });
      } catch (e) {
        console.error('Failed to send refund review notification:', e);
      }
    }

    await this.audit.log({
      actorId: hospitalAdminUserId,
      actorRole: 'HOSPITAL_ADMIN',
      actorEmail: ctx.email,
      action: 'DOCTOR_REMOVED',
      targetType: 'DOCTOR',
      targetId: doctor.id,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: {
        hospitalId: hospital.id,
        cancelledAppointments: future.length,
        paidCancelled: paid.length,
      },
    });

    return {
      message: 'Doctor removed successfully',
      cancelledAppointments: future.length,
      patientsNotified: notified,
    };
  }

  // ========================================
  // REQUEST LEAVE (Doctor only)
  // ========================================

  async requestLeave(doctorUserId: string, dto: RequestLeaveDto) {
    const doctor = await this.prisma.doctor.findUnique({
      where: { userId: doctorUserId },
    });
    if (!doctor) throw new ForbiddenException('Doctor profile not found');

    const start = new Date(dto.startDate);
    const end = new Date(dto.endDate);

    if (start >= end)
      throw new BadRequestException('startDate must be before endDate');

    const existingLeave = await this.prisma.doctorLeave.findFirst({
      where: {
        doctorId: doctor.id,
        status: 'PENDING',
        OR: [{ startDate: { lte: end }, endDate: { gte: start } }],
      },
    });

    if (existingLeave)
      throw new ConflictException(
        'You already have a pending leave request overlapping this period',
      );

    const affectedCount = await this.prisma.appointment.count({
      where: {
        doctorId: doctor.id,
        date: {
          gte: leaveBoundToStored(start),
          lte: leaveBoundToStored(end),
        },
        status: { notIn: ['CANCELLED', 'COMPLETED'] },
      },
    });

    const leave = await this.prisma.doctorLeave.create({
      data: {
        doctorId: doctor.id,
        startDate: start,
        endDate: end,
        reason: dto.reason,
        affectedPatients: affectedCount,
      },
    });

    return { ...leave, affectedPatients: affectedCount };
  }
}
