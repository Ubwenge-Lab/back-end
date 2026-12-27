import { normalizeCoveragePct } from '../common/utils/insurance-coverage.util';
import {
  resolveVideoProvider,
  telemedicineWindow,
  withTelemedicineWindow,
  VideoRole,
} from './video/video-provider';
import { AuditService } from '../audit/audit.service';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  UnprocessableEntityException,
  Logger,
  Optional,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import {
  IDEMPOTENCY_KEY_MISMATCH_MESSAGE,
  IDEMPOTENCY_WINDOW_MS,
  fingerprintBody,
  isClaimExpired,
  isIdempotencyKeyConflict,
} from '../common/idempotency/idempotency.util';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import { APP_EVENTS } from '../common/constants/events.constant';
import { NotificationsService } from '../notifications/notifications.service';
import {
  BookAppointmentDto,
  UpdateAppointmentStatusDto,
  CompleteConsultDto,
  ConsultationSessionDto,
} from './dto';
import { AppointmentStatus, AppointmentType } from '@prisma/client';
import {
  appointmentInstant,
  appointmentWall,
  formatKigaliDateTime,
  kigaliDayBounds,
  parseBookingDate,
  storedFromWall,
  storedFromInstant,
  withAppointmentTime,
  appointmentTimeFields,
} from '../common/time/kigali';
import { TriageVitalsDto } from './dto/triage-vitals.dto';

@Injectable()
export class AppointmentsService {
  private readonly logger = new Logger(AppointmentsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly eventEmitter: EventEmitter2,
    @Optional() private readonly audit?: AuditService,
  ) {}

  // ========================================
  // BOOK APPOINTMENT
  // ========================================
  /**
   * Receptionist books on behalf of a patient. The doctor must belong to the
   * receptionist's own hospital; all slot rules of `book` still apply.
   */
  async bookForPatient(
    receptionistUserId: string,
    dto: BookAppointmentDto & { patientId: string },
    idempotencyKey?: string,
  ) {
    const staff = await this.prisma.hospitalStaff.findFirst({
      where: { userId: receptionistUserId },
      select: { hospitalId: true },
    });
    if (!staff)
      throw new ForbiddenException('Not a staff member at a hospital');
    const patient = await this.prisma.patient.findUnique({
      where: { id: dto.patientId },
      select: { userId: true },
    });
    if (!patient) throw new NotFoundException('Patient not found');
    return this.book(patient.userId, dto, {
      hospitalId: staff.hospitalId,
      idempotencyKey,
      // The claim belongs to the caller (the receptionist), not the patient.
      claimUserId: receptionistUserId,
    });
  }

  private readonly bookedInclude = {
    doctor: { include: { user: { select: doctorUserSelect } } },
    hospital: { select: { name: true, address: true } },
    patient: { select: { firstName: true, lastName: true } },
  } as const;

  private bookedResponse(appointment: any, staffView: boolean) {
    return {
      message: 'Appointment booked successfully.',
      appointment: withAppointmentTime(
        staffView ? appointment : withoutDoctorPrivate(appointment),
      ),
    };
  }

  /** Original booking for a live claim, 422 if the body differs, null if there is no live claim. */
  private async replayBooking(
    claimUserId: string,
    key: string,
    requestHash: string,
    staffView: boolean,
  ) {
    const claim = await this.prisma.appointmentIdempotencyKey.findUnique({
      where: { userId_key: { userId: claimUserId, key } },
    });
    if (!claim || isClaimExpired(claim.createdAt)) return null;
    if (claim.requestHash !== requestHash) {
      throw new UnprocessableEntityException(IDEMPOTENCY_KEY_MISMATCH_MESSAGE);
    }
    if (!claim.appointmentId) return null;
    const original = await this.prisma.appointment.findUnique({
      where: { id: claim.appointmentId },
      include: this.bookedInclude,
    });
    return original ? this.bookedResponse(original, staffView) : null;
  }

  /**
   * Books a slot. With an Idempotency-Key a repeat by the same caller within 24h returns
   * the original booking (no second appointment, email or notification); the unique
   * (userId, key) claim, inserted inside the booking transaction, decides parallel races.
   */
  async book(
    patientUserId: string,
    dto: BookAppointmentDto,
    opts?: {
      hospitalId?: string;
      idempotencyKey?: string;
      claimUserId?: string;
    },
  ) {
    const key = opts?.idempotencyKey;
    if (!key) return this.bookNew(patientUserId, dto, opts);

    const claimUserId = opts?.claimUserId ?? patientUserId;
    const staffView = !!opts?.hospitalId;
    const requestHash = fingerprintBody({
      ...dto,
      date: parseBookingDate(dto.date).toISOString(),
    });
    const original = await this.replayBooking(
      claimUserId,
      key,
      requestHash,
      staffView,
    );
    if (original) return original;
    try {
      return await this.bookNew(patientUserId, dto, opts, {
        claimUserId,
        key,
        requestHash,
      });
    } catch (e: any) {
      // A parallel twin with the same key committed first: its booking makes our
      // pre-checks fail with 409 or our claim insert with P2002. Return its result.
      if (
        e instanceof ConflictException ||
        isIdempotencyKeyConflict(e, 'appointment_idempotency_keys')
      ) {
        const twin = await this.replayBooking(
          claimUserId,
          key,
          requestHash,
          staffView,
        );
        if (twin) return twin;
      }
      throw e;
    }
  }

  private async bookNew(
    patientUserId: string,
    dto: BookAppointmentDto,
    opts?: { hospitalId?: string },
    claim?: { claimUserId: string; key: string; requestHash: string },
  ) {
    // `date` is the value to store (see common/time/kigali.ts); `instant` is the real start.
    const date = parseBookingDate(dto.date);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('date must be a valid ISO 8601 date');
    }
    const instant = appointmentInstant(date);

    if (instant <= new Date()) {
      throw new BadRequestException(
        'Appointment must be scheduled in the future',
      );
    }

    const patient = await this.prisma.patient.findUnique({
      where: { userId: patientUserId },
    });
    if (!patient)
      throw new ForbiddenException('Only patients can book appointments');

    const doctor = await this.prisma.doctor.findUnique({
      where: { id: dto.doctorId },
      include: {
        hospital: { select: { id: true, name: true } },
        user: { select: { ...doctorUserSelect, isActive: true } },
      },
    });
    if (!doctor || doctor.user?.isActive === false)
      throw new NotFoundException('Doctor not found');
    if (opts?.hospitalId && doctor.hospitalId !== opts.hospitalId) {
      throw new ForbiddenException('Doctor does not belong to your hospital');
    }

    // ── Slot enforcement ────────────────────────────────────────────────────
    // Booking used to accept any future datetime and only rejected an exact
    // duplicate, so 03:00 on a Sunday was bookable and times could be offset by
    // minutes to dodge the conflict check. A slot must now fall inside one of
    // the doctor's shifts, on the 30-minute grid the slots endpoint publishes.
    // Doctor schedules are Kigali wall clock (Africa/Kigali).
    const wall = appointmentWall(date);
    const dayOfWeek = wall.dayOfWeek;
    const shifts = await this.prisma.doctorSchedule.findMany({
      where: { doctorId: dto.doctorId, dayOfWeek },
      select: { startTime: true, endTime: true },
    });

    if (shifts.length === 0) {
      throw new BadRequestException(
        'This doctor does not see patients on that day. Please choose another day.',
      );
    }

    const requestedTime = wall.time;
    const inShift = shifts.some(
      (shift) =>
        requestedTime >= shift.startTime && requestedTime < shift.endTime,
    );
    const onGrid = wall.minute % 30 === 0 && wall.second === 0;

    if (!inShift || !onGrid) {
      const windows = shifts
        .map((shift) => `${shift.startTime}–${shift.endTime}`)
        .join(', ');
      throw new BadRequestException(
        `That time is not one of the doctor's slots. Available windows: ${windows}, every 30 minutes.`,
      );
    }

    // Same-day, same-time duplicate at minute precision. The exact-timestamp
    // check inside the transaction stays as the atomic guard.
    const sameDay = await this.prisma.appointment.findMany({
      where: {
        doctorId: dto.doctorId,
        date: {
          gte: storedFromWall(wall.date, '00:00:00.000'),
          lte: storedFromWall(wall.date, '23:59:59.999'),
        },
        status: { not: AppointmentStatus.CANCELLED },
      },
      select: { date: true },
    });
    if (
      sameDay.some(
        (appointment) =>
          appointmentWall(appointment.date).time === requestedTime,
      )
    ) {
      throw new ConflictException(
        'This time slot is already booked. Please choose a different time.',
      );
    }

    const appointment = await this.prisma.$transaction(
      async (tx) => {
        if (claim) {
          // Claim first: a parallel twin blocks here on the unique index until we
          // commit (then gets P2002 and replays) or roll back (then proceeds).
          await tx.appointmentIdempotencyKey.deleteMany({
            where: {
              userId: claim.claimUserId,
              key: claim.key,
              createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_WINDOW_MS) },
            },
          });
          await tx.appointmentIdempotencyKey.create({
            data: {
              userId: claim.claimUserId,
              key: claim.key,
              requestHash: claim.requestHash,
            },
          });
        }
        // The row lock below locks nothing when the slot is still free, so two
        // parallel bookings of the same free slot could both pass. Serialise per
        // (doctor, slot) for the length of this transaction.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${dto.doctorId}), hashtext(${date.toISOString()}))`;
        const conflicts = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM appointments
          WHERE "doctorId" = ${dto.doctorId}
          AND "date" = ${date}
          AND status != 'CANCELLED'
          FOR UPDATE
        `;

        if (conflicts.length > 0) {
          throw new ConflictException(
            'This time slot is already booked. Please choose a different time.',
          );
        }

        const created = await tx.appointment.create({
          data: {
            patientId: patient.id,
            doctorId: dto.doctorId,
            hospitalId: doctor.hospitalId,
            date,
            reason: dto.reason,
            status: AppointmentStatus.SCHEDULED,
            type:
              dto.type === 'ONLINE'
                ? AppointmentType.ONLINE
                : AppointmentType.IN_PERSON,
          },
          include: this.bookedInclude,
        });
        if (claim) {
          await tx.appointmentIdempotencyKey.update({
            where: {
              userId_key: { userId: claim.claimUserId, key: claim.key },
            },
            data: { appointmentId: created.id },
          });
        }
        return created;
      },
      { timeout: 30000 },
    );

    try {
      const staffName = appointment.doctor.user.hospitalStaff;
      const doctorName = staffName
        ? `Dr. ${staffName.firstName} ${staffName.lastName}`
        : 'your doctor'; // lowercase: it is used mid-sentence ("with your doctor")

      const patientUser = await this.prisma.user.findUnique({
        where: { id: patient.userId },
        select: { email: true },
      });
      const patientEmail = patientUser?.email ?? '';

      const doctorUser = await this.prisma.user.findUnique({
        where: { id: appointment.doctor.userId },
        select: { email: true },
      });
      const doctorEmail = doctorUser?.email ?? '';

      // Send Patient Confirmation
      if (patientEmail) {
        await this.notificationsService.sendAppointmentConfirmation({
          email: patientEmail,
          recipientName: `${appointment.patient.firstName} ${appointment.patient.lastName}`,
          doctorName,
          patientName: `${appointment.patient.firstName} ${appointment.patient.lastName}`,
          hospitalName: appointment.hospital.name,
          date: instant,
          reason: dto.reason,
          appointmentId: appointment.id,
          role: 'PATIENT',
          appointmentType: appointment.type,
          hospitalAddress: appointment.hospital.address || undefined,
        });
      }

      // Send Doctor Confirmation
      if (doctorEmail) {
        await this.notificationsService.sendAppointmentConfirmation({
          email: doctorEmail,
          recipientName: doctorName,
          doctorName,
          patientName: `${appointment.patient.firstName} ${appointment.patient.lastName}`,
          hospitalName: appointment.hospital.name,
          date: instant,
          reason: dto.reason,
          appointmentId: appointment.id,
          role: 'DOCTOR',
          appointmentType: appointment.type,
          hospitalAddress: appointment.hospital.address || undefined,
        });
      }

      // Send real-time notification
      await this.notificationsService.create({
        userId: patientUserId,
        type: 'APPOINTMENT_BOOKED',
        appointmentId: appointment.id,
        title: 'Appointment Confirmed',
        message: `Your appointment with ${doctorName} is confirmed for ${formatKigaliDateTime(instant)}.`,
      });
    } catch (error) {
      console.error('Failed to send appointment confirmation:', error);
    }

    return this.bookedResponse(appointment, !!opts?.hospitalId);
  }

  // ========================================
  // LIST APPOINTMENTS (role-scoped)
  // ========================================
  async findAll(userId: string, role: string, from?: string, to?: string) {
    return (await this.findAllRaw(userId, role, from, to)).map((a: any) =>
      withAppointmentTime(withTelemedicineWindow(a)),
    );
  }

  private async findAllRaw(
    userId: string,
    role: string,
    from?: string,
    to?: string,
  ) {
    if (role === 'PATIENT') {
      const patient = await this.prisma.patient.findUnique({
        where: { userId },
      });
      if (!patient) throw new ForbiddenException('Patient profile not found');

      return (
        await this.prisma.appointment.findMany({
          where: { patientId: patient.id },
          include: appointmentInclude,
          orderBy: { date: 'asc' },
        })
      ).map(withoutDoctorPrivate);
    }

    if (role === 'DOCTOR') {
      const doctor = await this.prisma.doctor.findUnique({ where: { userId } });
      if (!doctor) throw new ForbiddenException('Doctor profile not found');

      // Build optional date filter when from/to are provided
      const dateFilter: any = {};
      if (from) dateFilter.gte = new Date(from);
      if (to) {
        const toDate = new Date(to);
        toDate.setHours(23, 59, 59, 999);
        dateFilter.lte = toDate;
      }

      return this.prisma.appointment.findMany({
        where: {
          doctorId: doctor.id,
          ...(Object.keys(dateFilter).length > 0 ? { date: dateFilter } : {}),
        },
        include: appointmentInclude,
        orderBy: { date: 'asc' },
      });
    }

    if (role === 'HOSPITAL_ADMIN') {
      const hospital = await this.prisma.hospital.findFirst({
        where: { userId },
      });
      if (!hospital) throw new ForbiddenException('Hospital not found');

      return this.prisma.appointment.findMany({
        where: { hospitalId: hospital.id },
        include: appointmentInclude,
        orderBy: { date: 'asc' },
      });
    }

    if (role === 'SUPER_ADMIN') {
      return this.prisma.appointment.findMany({
        include: appointmentInclude,
        orderBy: { date: 'asc' },
      });
    }

    // Receptionists are scoped to today's appointments at their own hospital
    // only — unlike HOSPITAL_ADMIN, who sees the full history, a receptionist
    // is working a front-desk queue and doesn't need appointments from other
    // days or other hospitals.
    if (role === 'RECEPTIONIST') {
      const staff = await this.prisma.hospitalStaff.findFirst({
        where: { userId },
      });
      if (!staff)
        throw new ForbiddenException('Receptionist profile not found');

      // "Today" is the Kigali calendar day, in the stored representation.
      const today = kigaliDayBounds(new Date());
      const startOfDay = storedFromInstant(today.start);
      const endOfDay = storedFromInstant(today.end);

      return this.prisma.appointment.findMany({
        where: {
          hospitalId: staff.hospitalId,
          date: { gte: startOfDay, lte: endOfDay },
        },
        include: appointmentInclude,
        orderBy: { date: 'asc' },
      });
    }

    throw new ForbiddenException('Access denied');
  }

  // ========================================
  // GET SINGLE APPOINTMENT
  // ========================================
  async findOne(id: string, userId: string, role: string) {
    return withAppointmentTime(
      withTelemedicineWindow(await this.findOneRaw(id, userId, role)),
    );
  }

  private async findOneRaw(id: string, userId: string, role: string) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id },
      include: appointmentInclude,
    });

    if (!appointment) throw new NotFoundException('Appointment not found');
    if (role === 'SUPER_ADMIN') return appointment;
    if (role === 'HOSPITAL_ADMIN') {
      await this.assertAdminOfHospital(userId, appointment.hospitalId);
      return appointment;
    }

    if (role === 'PATIENT') {
      const patient = await this.prisma.patient.findUnique({
        where: { userId },
      });
      if (appointment.patientId !== patient?.id)
        throw new ForbiddenException('Access denied');
    }

    if (role === 'DOCTOR') {
      const doctor = await this.prisma.doctor.findUnique({ where: { userId } });
      if (appointment.doctorId !== doctor?.id)
        throw new ForbiddenException('Access denied');
    }

    return appointment;
  }

  // ========================================
  // COMPLETE CONSULT (Invoicing + Diagnosis logs)
  // ========================================
  async completeConsult(
    id: string,
    doctorUserId: string,
    dto: CompleteConsultDto,
  ) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id },
      include: {
        patient: true,
        hospital: { select: { id: true, name: true } },
      },
    });
    if (!appointment) throw new NotFoundException('Appointment not found');

    const doctor = await this.prisma.doctor.findUnique({
      where: { userId: doctorUserId },
    });
    if (!doctor || appointment.doctorId !== doctor.id) {
      throw new ForbiddenException(
        'You can only complete your own appointments',
      );
    }

    if (appointment.status === AppointmentStatus.COMPLETED) {
      throw new BadRequestException('Appointment is already completed');
    }
    if (appointment.status === AppointmentStatus.CANCELLED) {
      throw new BadRequestException('Cannot complete a cancelled appointment');
    }

    const config = await this.prisma.hospitalConfig.findUnique({
      where: { hospitalId: appointment.hospitalId },
    });

    type LineItem = {
      description: string;
      quantity: number;
      unitCost: number;
      subtotal: number;
    };
    const lineItems: LineItem[] = [];

    if (config) {
      lineItems.push({
        description: 'Consultation fee',
        quantity: 1,
        unitCost: Number(config.consultationFee),
        subtotal: Number(config.consultationFee),
      });
      lineItems.push({
        description: 'Triage fee',
        quantity: 1,
        unitCost: Number(config.triageFee),
        subtotal: Number(config.triageFee),
      });
    }

    if (dto.items?.length) {
      dto.items.forEach((item) => {
        lineItems.push({
          description: item.description,
          quantity: item.quantity,
          unitCost: item.unitCost,
          subtotal: item.quantity * item.unitCost,
        });
      });
    }

    if (!lineItems.length) {
      throw new BadRequestException('No line items to invoice.');
    }

    const totalAmount = lineItems.reduce((sum, item) => sum + item.subtotal, 0);
    const coveragePct = normalizeCoveragePct(
      appointment.patient.insuranceCoverage,
    );
    const hasInsurance =
      coveragePct > 0 && !!appointment.patient.insuranceProvider;
    const insuranceCoveredAmount = hasInsurance
      ? Math.floor((totalAmount * coveragePct) / 100)
      : 0;

    const invoice = await this.prisma.$transaction(
      async (tx) => {
        await tx.appointment.update({
          where: { id },
          data: {
            status: AppointmentStatus.COMPLETED,
            diagnosisSummary: dto.diagnosisSummary,
            doctorRecommendations: dto.doctorRecommendations,
            ...(dto.notes && { notes: dto.notes }),
          },
        });

        return tx.hospitalInvoice.create({
          data: {
            appointmentId: id,
            hospitalId: appointment.hospitalId,
            patientId: appointment.patientId,
            totalAmount,
            insuranceCovered: hasInsurance,
            paymentStatus: hasInsurance ? 'INSURANCE_PENDING' : 'UNPAID',
            items: { create: lineItems },
          },
          include: { items: true },
        });
      },
      { timeout: 30000 },
    );

    // The invoice is committed: let the claims listener create the insurance
    // claim (insured patients only; the listener is idempotent per invoice).
    // A claim failure must never fail an already-completed consultation.
    if (invoice.insuranceCovered) {
      try {
        await this.eventEmitter.emitAsync(APP_EVENTS.INVOICE_CREATED, {
          invoiceId: invoice.id,
        });
      } catch (error) {
        console.error('Failed to dispatch insurance claim:', error);
      }
    }

    try {
      await this.notificationsService.create({
        userId: appointment.patient.userId,
        type: 'CONSULTATION_COMPLETED',
        title: 'Consultation Completed',
        message:
          'Your consultation is complete. Your prescription and invoice are ready.',
      });

      await this.notificationsService.create({
        userId: appointment.patient.userId,
        type: 'INVOICE_GENERATED',
        title: 'Invoice Ready',
        message: `Invoice #${invoice.id} of RWF ${totalAmount} is ready for payment.`,
      });
    } catch (error) {
      console.error('Failed to send COMPLETED/INVOICE notifications:', error);
    }

    return {
      message: 'Consultation completed and invoice generated.',
      invoice,
      billing: {
        totalAmount,
        insuranceCoverage: {
          percentage: coveragePct,
          amount: insuranceCoveredAmount,
        },
        patientOwes: totalAmount - insuranceCoveredAmount,
      },
    };
  }

  // ========================================
  // CANCEL APPOINTMENT
  // ========================================
  async cancel(id: string, patientUserId: string) {
    return withAppointmentTime(await this.cancelRaw(id, patientUserId));
  }

  private async cancelRaw(id: string, patientUserId: string) {
    const patient = await this.prisma.patient.findUnique({
      where: { userId: patientUserId },
    });
    if (!patient) throw new ForbiddenException('Patient profile not found');

    const appointment = await this.prisma.appointment.findUnique({
      where: { id },
    });
    if (!appointment) throw new NotFoundException('Appointment not found');

    if (appointment.patientId !== patient.id) {
      throw new ForbiddenException('You can only cancel your own appointments');
    }
    if (appointment.status === AppointmentStatus.CANCELLED) {
      throw new BadRequestException('Appointment is already cancelled');
    }
    if (appointment.status === AppointmentStatus.COMPLETED) {
      throw new BadRequestException('Cannot cancel a completed appointment');
    }

    return withoutDoctorPrivate(
      await this.prisma.appointment.update({
        where: { id },
        data: { status: AppointmentStatus.CANCELLED },
        include: appointmentInclude,
      }),
    );
  }

  // ========================================
  // UPDATE STATUS
  // ========================================
  async updateStatus(
    id: string,
    userId: string,
    role: string,
    dto: UpdateAppointmentStatusDto,
  ) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id },
    });
    if (!appointment) throw new NotFoundException('Appointment not found');

    if (role === 'DOCTOR') {
      const doctor = await this.prisma.doctor.findUnique({ where: { userId } });
      if (appointment.doctorId !== doctor?.id) {
        throw new ForbiddenException(
          'You can only update your own appointments',
        );
      }
    }

    if (role === 'HOSPITAL_ADMIN') {
      const hospital = await this.prisma.hospital.findFirst({
        where: { userId },
      });
      if (appointment.hospitalId !== hospital?.id) {
        throw new ForbiddenException(
          'You can only update appointments in your hospital',
        );
      }
    }

    return withAppointmentTime(
      await this.prisma.appointment.update({
        where: { id },
        data: { status: dto.status },
        include: appointmentInclude,
      }),
    );
  }

  // ========================================
  // CHECK IN — receptionist marks patient as arrived
  // ========================================

  async checkIn(appointmentId: string, userId: string) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
    });

    if (!appointment) {
      throw new NotFoundException('Appointment not found');
    }

    await this.assertHospitalStaff(userId, appointment.hospitalId);

    if (appointment.status !== AppointmentStatus.SCHEDULED) {
      throw new ConflictException(
        `Cannot check in appointment with status "${appointment.status}". ` +
          `Appointment must be SCHEDULED.`,
      );
    }

    const updatedAppointment = await this.prisma.appointment.update({
      where: { id: appointmentId },
      data: { status: AppointmentStatus.ARRIVED },
      include: { patient: true, doctor: true, hospital: true },
    });

    try {
      await this.notificationsService.create({
        userId: updatedAppointment.doctor.userId,
        type: 'PATIENT_ARRIVED',
        title: 'Patient Arrived',
        message: `Your next patient, ${updatedAppointment.patient.firstName} ${updatedAppointment.patient.lastName}, has arrived and is being triaged.`,
      });
    } catch (error) {
      console.error('Failed to send PATIENT_ARRIVED notification:', error);
    }

    return withAppointmentTime(updatedAppointment);
  }

  // ========================================
  // RECORD TRIAGE — nurse captures vitals
  // ========================================

  async recordTriage(
    appointmentId: string,
    userId: string,
    dto: TriageVitalsDto,
  ) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
      include: { triageVitals: true },
    });

    if (!appointment) {
      throw new NotFoundException('Appointment not found');
    }

    await this.assertHospitalStaff(userId, appointment.hospitalId);

    if (appointment.status !== AppointmentStatus.ARRIVED) {
      throw new ConflictException(
        `Cannot triage appointment with status "${appointment.status}". ` +
          `Patient must be checked in (ARRIVED) first.`,
      );
    }

    if (appointment.triageVitals) {
      throw new ConflictException(
        'Triage vitals already recorded for this appointment.',
      );
    }

    const updatedAppointment = await this.prisma.$transaction(async (tx) => {
      await tx.appointment.update({
        where: { id: appointmentId },
        data: { status: AppointmentStatus.IN_TRIAGE },
      });

      await tx.triageVitals.create({
        data: {
          appointmentId,
          bloodPressure: dto.bloodPressure,
          temperature: dto.temperature,
          weight: dto.weight,
          heartRate: dto.heartRate,
          oxygenSaturation: dto.oxygenSaturation,
          nurseNotes: dto.notes,
        },
      });

      return tx.appointment.update({
        where: { id: appointmentId },
        data: { status: AppointmentStatus.READY_FOR_DOCTOR },
        include: {
          patient: true,
          doctor: true,
          hospital: true,
          triageVitals: true,
        },
      });
    });

    // Send real-time notification to the doctor
    try {
      await this.notificationsService.create({
        userId: updatedAppointment.doctor.userId,
        type: 'READY_FOR_DOCTOR',
        title: 'Patient Ready',
        message: `Patient ${updatedAppointment.patient.firstName} ${updatedAppointment.patient.lastName} is ready for consultation.`,
      });
    } catch (error) {
      console.error('Failed to send READY_FOR_DOCTOR notification:', error);
    }

    return withAppointmentTime(updatedAppointment);
  }

  async getDoctorPatientChart(appointmentId: string, doctorUserId: string) {
    // 1. Extract context of the target appointment session
    const appointment = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
    });

    if (!appointment) {
      throw new NotFoundException('Appointment session record not found');
    }

    // 2. Verify Doctor profile and multi-tenant hospital alignment
    const doctor = await this.prisma.doctor.findUnique({
      where: { userId: doctorUserId },
    });

    if (!doctor || appointment.hospitalId !== doctor.hospitalId) {
      throw new ForbiddenException(
        'Access Denied: You can only view clinical charts within your assigned hospital',
      );
    }

    // 3. Extract the last 5 triage vitals from structured historical appointments
    const pastAppointmentsWithVitals = await this.prisma.appointment.findMany({
      where: {
        patientId: appointment.patientId,
        triageVitals: { isNot: null },
      },
      orderBy: { date: 'desc' },
      take: 5,
      include: { triageVitals: true },
    });

    // 4. Extract the last 3 clean historical diagnoses text definitions
    const pastPrescriptionsWithDiagnoses =
      await this.prisma.prescription.findMany({
        where: {
          patientId: appointment.patientId,
          AND: [{ diagnosis: { not: null } }, { diagnosis: { not: '' } }],
        },
        orderBy: { createdAt: 'desc' },
        take: 3,
      });

    // 5. Query active, non-fulfilled pending treatment orders
    const activePrescriptions = await this.prisma.prescription.findMany({
      where: {
        patientId: appointment.patientId,
        status: 'PENDING', // Pulls active, non-fulfilled records awaiting medication dispatch
      },
      include: { prescriptionMedications: true },
      orderBy: { createdAt: 'desc' },
    });

    return {
      // additive: when this visit starts (true instant + Kigali wall clock)
      appointment: withAppointmentTime({
        id: appointment.id,
        date: appointment.date,
        status: appointment.status,
        type: appointment.type,
      }),
      last5Vitals: pastAppointmentsWithVitals.map((app) => app.triageVitals),
      recentDiagnoses: pastPrescriptionsWithDiagnoses.map((pres) => ({
        date: pres.createdAt,
        diagnosis: pres.diagnosis,
        notes: pres.notes,
      })),
      activePrescriptions,
    };
  }

  // ========================================
  // ASSERT HOSPITAL STAFF — shared guard
  // ========================================

  private async assertHospitalStaff(userId: string, hospitalId: string) {
    const staff = await this.prisma.hospitalStaff.findFirst({
      where: { userId, hospitalId },
    });

    if (!staff) {
      throw new ForbiddenException(
        'You are not authorised to act on appointments at this hospital.',
      );
    }
  }

  /** A hospital admin may only act on appointments of the hospital they own. */
  private async assertAdminOfHospital(userId: string, hospitalId: string) {
    const hospital = await this.prisma.hospital.findFirst({
      where: { userId },
      select: { id: true },
    });
    if (!hospital || hospital.id !== hospitalId) {
      throw new ForbiddenException('Access denied');
    }
  }

  // ========================================
  // GET TELEMEDICINE ROOM CONFIG
  // ========================================
  async getTelemedicineRoom(id: string, userId: string, role: string) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id },
      include: {
        ...appointmentInclude,
        triageVitals: true,
      },
    });

    if (!appointment) throw new NotFoundException('Appointment not found');

    // Access control: only the patient, the doctor, or hospital/super admin can access
    {
      if (role === 'PATIENT') {
        const patient = await this.prisma.patient.findUnique({
          where: { userId },
        });
        if (appointment.patientId !== patient?.id) {
          throw new ForbiddenException('Access denied');
        }
      } else if (role === 'DOCTOR') {
        const doctor = await this.prisma.doctor.findUnique({
          where: { userId },
        });
        if (appointment.doctorId !== doctor?.id) {
          throw new ForbiddenException('Access denied');
        }
      } else if (role === 'HOSPITAL_ADMIN') {
        await this.assertAdminOfHospital(userId, appointment.hospitalId);
      } else if (role !== 'SUPER_ADMIN') {
        throw new ForbiddenException('Access denied');
      }
    }

    // The room name is derived server-side (HMAC of the appointment id), so knowing
    // an appointment id is not enough to join the call.
    const { provider } = resolveVideoProvider();
    const staffName = appointment.doctor.user.hospitalStaff;
    const doctorName = staffName
      ? `Dr. ${staffName.firstName} ${staffName.lastName}`
      : 'Doctor';
    const patientName = `${appointment.patient.firstName} ${appointment.patient.lastName}`;
    const memberRole: VideoRole =
      role === 'DOCTOR' ? 'moderator' : 'participant';
    const window = telemedicineWindow(appointmentInstant(appointment.date));

    // Tokens are only minted inside the join window and for live appointments;
    // the tokenless public provider keeps returning the room as before.
    if (provider.enforcesWindow) {
      if (
        appointment.status === AppointmentStatus.CANCELLED ||
        appointment.status === AppointmentStatus.COMPLETED ||
        appointment.status === AppointmentStatus.NO_SHOW
      ) {
        throw new HttpException(
          {
            statusCode: 409,
            code: 'TELEMEDICINE_CLOSED',
            message: 'This consultation is closed',
          },
          HttpStatus.CONFLICT,
        );
      }
      const now = new Date();
      if (now < window.opensAt) {
        throw new HttpException(
          {
            statusCode: 403,
            code: 'TELEMEDICINE_NOT_OPEN',
            message: 'The consultation room is not open yet',
            opensAt: window.opensAt.toISOString(),
            closesAt: window.closesAt.toISOString(),
          },
          HttpStatus.FORBIDDEN,
        );
      }
      if (now > window.closesAt) {
        throw new HttpException(
          {
            statusCode: 409,
            code: 'TELEMEDICINE_CLOSED',
            message: 'The consultation window has closed',
            opensAt: window.opensAt.toISOString(),
            closesAt: window.closesAt.toISOString(),
          },
          HttpStatus.CONFLICT,
        );
      }
    }

    const join = provider.join({
      appointmentId: appointment.id,
      userId,
      displayName:
        role === 'DOCTOR'
          ? doctorName
          : role === 'PATIENT'
            ? patientName
            : 'Staff',
      role: memberRole,
    });

    if (join.jwt) {
      // ids only: never the token or the room name
      void this.audit?.log?.({
        actorId: userId,
        actorRole: role,
        action: 'TELEMEDICINE_TOKEN_ISSUED',
        targetType: 'APPOINTMENT',
        targetId: appointment.id,
        metadata: { provider: join.provider, role: memberRole },
      });
    }

    return {
      roomName: join.roomName,
      provider: join.provider,
      domain: join.domain,
      jitsiUrl: join.url,
      jwt: join.jwt,
      role: memberRole,
      window: {
        opensAt: window.opensAt.toISOString(),
        closesAt: window.closesAt.toISOString(),
      },
      lobbyRequired: true,
      recordingAllowed: false,
      appointmentId: appointment.id,
      // additive: when the visit starts (true instant + Kigali wall clock)
      ...appointmentTimeFields(appointment.date),
      doctorName,
      patientName,
      appointmentType: appointment.type,
      triageVitals: appointment.triageVitals,
      reason: appointment.reason,
    };
  }

  // ========================================
  // LOG TELEMEDICINE SESSION & CALCULATE DURATION
  // ========================================
  async logConsultationSession(
    id: string,
    dto: ConsultationSessionDto,
    callerId: string,
    callerRole: string,
  ) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id },
    });
    if (!appointment) throw new NotFoundException('Appointment not found');

    // Identity comes from the token, never from the body: only the
    // appointment's own patient or doctor may log a join/leave.
    if (callerRole === 'PATIENT') {
      const patient = await this.prisma.patient.findUnique({
        where: { userId: callerId },
      });
      if (appointment.patientId !== patient?.id) {
        throw new ForbiddenException('Access denied');
      }
    } else if (callerRole === 'DOCTOR') {
      const doctor = await this.prisma.doctor.findUnique({
        where: { userId: callerId },
      });
      if (appointment.doctorId !== doctor?.id) {
        throw new ForbiddenException('Access denied');
      }
    } else {
      throw new ForbiddenException('Access denied');
    }
    dto = {
      ...dto,
      userId: callerId,
      role: callerRole as 'DOCTOR' | 'PATIENT',
    };

    // Save connection log
    await this.prisma.telemedicineSessionLog.create({
      data: {
        appointmentId: id,
        userId: dto.userId,
        role: dto.role,
        action: dto.action,
      },
    });

    // If a doctor leaves, compute the active connection time session length and increment telemedicineDuration
    if (dto.role === 'DOCTOR' && dto.action === 'LEAVE') {
      const lastJoin = await this.prisma.telemedicineSessionLog.findFirst({
        where: {
          appointmentId: id,
          userId: dto.userId,
          role: 'DOCTOR',
          action: 'JOIN',
        },
        orderBy: { timestamp: 'desc' },
      });

      if (lastJoin) {
        const durationSeconds = Math.max(
          0,
          Math.floor(
            (new Date().getTime() - lastJoin.timestamp.getTime()) / 1000,
          ),
        );

        const currentDuration = appointment.telemedicineDuration || 0;

        await this.prisma.appointment.update({
          where: { id },
          data: {
            telemedicineDuration: currentDuration + durationSeconds,
          },
        });
        this.logger.debug(
          `Doctor active call duration incremented by ${durationSeconds} seconds for appointment ${id}`,
        );
      }
    }

    return { success: true };
  }
}

/**
 * What a caller may see of the doctor's login row. Never `include: true` here: the User
 * row carries the password hash, the stored refresh-token hash and verification codes,
 * and these responses go to patients.
 */
/**
 * Patients see which doctor they booked, not the doctor's licence number, phone or
 * signature. Staff responses keep the full doctor row.
 */
export function withoutDoctorPrivate<T extends { doctor?: any }>(
  appointment: T,
): T {
  if (!appointment.doctor) return appointment;
  const { licenseNumber, phone, signatureUrl, ...doctor } = appointment.doctor;
  void licenseNumber;
  void phone;
  void signatureUrl;
  return { ...appointment, doctor };
}

const doctorUserSelect = {
  id: true,
  firstName: true,
  lastName: true,
  hospitalStaff: { select: { firstName: true, lastName: true } },
} as const;

const appointmentInclude = {
  patient: {
    select: {
      firstName: true,
      lastName: true,
      phone: true,
      gender: true,
      dateOfBirth: true,
    },
  },
  doctor: {
    include: {
      user: { select: doctorUserSelect },
    },
  },
  hospital: { select: { id: true, name: true, address: true } },
  triageVitals: true,
};
