import {
  Controller,
  Post,
  Get,
  Patch,
  Put,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
  ApiResponse,
} from '@nestjs/swagger';
import { AppointmentsService } from './appointments.service';
import {
  BookAppointmentDto,
  ReceptionistBookAppointmentDto,
  UpdateAppointmentStatusDto,
  CompleteConsultDto,
  ConsultationSessionDto,
} from './dto';
import { Public } from '../auth/decorators/public.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { TriageVitalsDto } from './dto/triage-vitals.dto';

@ApiTags('Appointments')
@Controller('appointments')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class AppointmentsController {
  constructor(private readonly appointmentsService: AppointmentsService) {}

  // ========================================
  // POST /appointments/book — patient books a slot
  // ========================================

  @Post('book')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Book an appointment (Patient only)' })
  book(@Req() req: any, @Body() dto: BookAppointmentDto) {
    return this.appointmentsService.book(req.user.sub, dto);
  }

  @Post('book-for-patient')
  @Roles(Role.RECEPTIONIST)
  @ApiOperation({ summary: 'Book an appointment on behalf of a patient (Receptionist only)' })
  bookForPatient(@Req() req: any, @Body() dto: ReceptionistBookAppointmentDto) {
    return this.appointmentsService.bookForPatient(req.user.sub, dto);
  }

  // ========================================
  // GET /appointments — role-scoped list
  // ========================================

  @Get()
  @Roles(Role.PATIENT, Role.DOCTOR, Role.HOSPITAL_ADMIN, Role.SUPER_ADMIN, Role.RECEPTIONIST)
  @ApiOperation({ summary: "List appointments (scoped to the caller's role)" })
  @ApiQuery({ name: 'from', required: false, example: '2026-06-02', description: 'Filter start date (ISO 8601). Applied to DOCTOR role.' })
  @ApiQuery({ name: 'to',   required: false, example: '2026-06-08', description: 'Filter end date (ISO 8601). Applied to DOCTOR role.' })
  findAll(
    @Req() req: any,
    @Query('from') from?: string,
    @Query('to')   to?: string,
  ) {
    return this.appointmentsService.findAll(req.user.sub, req.user.role, from, to);
  }

  // ========================================
  // GET /appointments/:id
  // ========================================

  @Get(':id')
  @Roles(Role.PATIENT, Role.DOCTOR, Role.HOSPITAL_ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'Get a single appointment' })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  findOne(@Req() req: any, @Param('id') id: string) {
    return this.appointmentsService.findOne(id, req.user.sub, req.user.role);
  }

  // ========================================
  // POST /appointments/:id/consult — doctor completes consult, auto-generates invoice
  // ========================================

  @Post(':id/consult')
  @Roles(Role.DOCTOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete consultation and generate invoice (Doctor only)',
  })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  completeConsult(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: CompleteConsultDto,
  ) {
    return this.appointmentsService.completeConsult(id, req.user.sub, dto);
  }

  // ========================================
  // PATCH /appointments/:id/cancel — patient cancels their own
  // ========================================

  @Patch(':id/cancel')
  @Roles(Role.PATIENT)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel an appointment (Patient only)' })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  cancel(@Req() req: any, @Param('id') id: string) {
    return this.appointmentsService.cancel(id, req.user.sub);
  }

  // ========================================
  // PATCH /appointments/:id/status — doctor or admin updates status
  // ========================================

  @Patch(':id/status')
  @Roles(Role.DOCTOR, Role.HOSPITAL_ADMIN, Role.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Update appointment status — COMPLETED, NO_SHOW, etc. (Doctor / Admin)',
  })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  updateStatus(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateAppointmentStatusDto,
  ) {
    return this.appointmentsService.updateStatus(
      id,
      req.user.sub,
      req.user.role,
      dto,
    );
  }

  // ========================================
  // PUT /appointments/:id/check-in — receptionist checks in patient
  // ========================================

  @Get(':id/patient-chart')
  @Roles(Role.DOCTOR)
  @ApiOperation({
    summary: 'Get summarized pre-consultation patient chart (Doctors only)',
  })
  @ApiParam({ name: 'id', description: 'Target Appointment UUID' })
  getPatientChart(@Req() req: any, @Param('id') id: string) {
    return this.appointmentsService.getDoctorPatientChart(id, req.user.sub);
  }

  @Put(':id/check-in')
  @Roles(Role.RECEPTIONIST)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Check in an arrived patient',
    description:
      'Receptionist marks the patient as physically present. Status changes from SCHEDULED → ARRIVED.',
  })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  @ApiResponse({ status: 200, description: 'Status updated to ARRIVED.' })
  @ApiResponse({ status: 404, description: 'Appointment not found.' })
  @ApiResponse({
    status: 409,
    description: 'Appointment is not in SCHEDULED status.',
  })
  @ApiResponse({
    status: 403,
    description: 'Not a staff member at this hospital.',
  })
  checkIn(@Req() req: any, @Param('id') appointmentId: string) {
    return this.appointmentsService.checkIn(appointmentId, req.user.sub);
  }

  // ========================================
  // POST /appointments/:id/triage — nurse records vitals
  // ========================================

  @Post(':id/triage')
  @Roles(Role.NURSE)
  @ApiOperation({
    summary: 'Record triage vitals',
    description:
      'Nurse captures clinical vitals. Creates TriageVitals record and advances status to READY_FOR_DOCTOR.',
  })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  @ApiResponse({
    status: 201,
    description: 'Vitals saved, status READY_FOR_DOCTOR.',
  })
  @ApiResponse({ status: 404, description: 'Appointment not found.' })
  @ApiResponse({
    status: 409,
    description: 'Not in ARRIVED status, or vitals already exist.',
  })
  @ApiResponse({
    status: 403,
    description: 'Not a staff member at this hospital.',
  })
  recordTriage(
    @Req() req: any,
    @Param('id') appointmentId: string,
    @Body() dto: TriageVitalsDto,
  ) {
    return this.appointmentsService.recordTriage(
      appointmentId,
      req.user.sub,
      dto,
    );
  }

  // ========================================
  // GET /appointments/:id/telemedicine-room
  // ========================================

  @Public() // Bypasses mandatory JWT check for easy testing (auth-optional)
  @Get(':id/telemedicine-room')
  @ApiOperation({ summary: 'Get telemedicine consultation room config' })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  getTelemedicineRoom(@Req() req: any, @Param('id') id: string) {
    // If authenticated, we pass user context, otherwise we pass undefined to bypass checks
    const userId = req.user?.sub;
    const role = req.user?.role;
    return this.appointmentsService.getTelemedicineRoom(id, userId, role);
  }

  // ========================================
  // POST /appointments/:id/consultation-session
  // ========================================

  @Public() // Public telemetry hook route to track participant join/leave times
  @Post(':id/consultation-session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Log participant join/leave telemedicine events' })
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  logConsultationSession(
    @Param('id') id: string,
    @Body() dto: ConsultationSessionDto,
  ) {
    return this.appointmentsService.logConsultationSession(id, dto);
  }
}
