import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  UseGuards,
  Req,
  Query,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  parseListPageParams,
  sendListPage,
} from '../common/utils/pagination';
import { PrescriptionsService } from './prescriptions.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { CreatePrescriptionDto, UpdatePrescriptionStatusDto } from './dto';
import { HospitalIssuePrescriptionDto } from './dto/hospital-issue-prescription.dto';
import {
  WebhookAuthGuard,
  WebhookProvider,
} from './guards/webhook-auth.guard';
import { ExternalFulfillmentWebhookDto } from './dto/external-fulfillment-webhook.dto';
import { Public } from '../auth/decorators/public.decorator';
import { ConfirmTranscriptionDto } from './dto/confirm-transcription.dto';
import { StaffDirectUploadPrescriptionDto } from './dto/staff-direct-upload.dto';
interface RequestWithUser {
  user: {
    sub: string;
    role: string;
  };
}

@ApiTags('Prescriptions')
@Controller('prescriptions')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class PrescriptionsController {
  constructor(private prescriptionsService: PrescriptionsService) {}

  @Post()
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Upload prescription' })
  create(@Req() req: RequestWithUser, @Body() dto: CreatePrescriptionDto) {
    return this.prescriptionsService.create(req.user.sub, dto);
  }

  @Get('my-prescriptions')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Get patient prescriptions' })
  getMyPrescriptions(@Req() req: RequestWithUser) {
    return this.prescriptionsService.findByPatient(req.user.sub);
  }

  @Get('branch')
  @Roles(Role.PHARMACIST, Role.BRANCH_MANAGER, Role.CASHIER, Role.NURSE)
  @ApiOperation({
    summary: 'Get prescriptions linked to branch (Pharmacist)',
    description:
      'Each row includes branch {id,name} and scans [{id,createdAt}] (no storage keys or URLs).',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}). The body stays a plain array, newest first; X-Total-Count and X-Next-Cursor response headers describe the rest.`,
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Value of the previous response X-Next-Cursor header',
  })
  async getBranchPrescriptions(
    @Req() req: RequestWithUser,
    @Res({ passthrough: true }) res: Response,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const page = parseListPageParams(limit, cursor);
    return sendListPage(
      res,
      await this.prescriptionsService.findByBranch(req.user.sub, status, page),
    );
  }

  @Get('patient/:mrn')
  @Roles(Role.DOCTOR, Role.HOSPITAL_ADMIN, Role.NURSE, Role.PATIENT)
  @ApiOperation({
    summary: 'Get prescriptions for a patient by MRN (scoped to hospital)',
  })
  findByPatientMrn(
    @Req() req: RequestWithUser,
    @Param('mrn') mrn: string,
    @Query('hospitalId') hospitalId: string,
  ) {
    return this.prescriptionsService.findByPatientMrn(
      mrn,
      hospitalId,
      req.user,
    );
  }

  @Get('for-patient/:patientId')
  @Roles(Role.DOCTOR, Role.HOSPITAL_ADMIN, Role.NURSE)
  @ApiOperation({
    summary:
      'Get all prescriptions for a patient by their UUID (E-2 — Doctor / Admin / Nurse)',
  })
  findByPatientId(
    @Req() req: RequestWithUser,
    @Param('patientId') patientId: string,
  ) {
    return this.prescriptionsService.findByPatientId(patientId, req.user.sub);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get prescription by ID' })
  getPrescriptionById(@Req() req: RequestWithUser, @Param('id') id: string) {
    return this.prescriptionsService.findByIdForCaller(id, req.user);
  }

  @Put(':id/status')
  @Roles(Role.PHARMACY, Role.PHARMACIST, Role.CASHIER, Role.NURSE)
  @ApiOperation({ summary: 'Update prescription status (Pharmacy)' })
  updateStatus(
    @Req() req: RequestWithUser,
    @Param('id') id: string,
    @Body() dto: UpdatePrescriptionStatusDto,
  ) {
    return this.prescriptionsService.updateStatus(id, dto, req.user);
  }

  @Post('hospital-issue')
  @Roles(Role.DOCTOR)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Issue hospital prescription with stock check + pharmacy fallback (Doctor only)',
  })
  async issueHospitalPrescription(
    @Req() req: RequestWithUser,
    @Body() dto: HospitalIssuePrescriptionDto,
  ) {
    return this.prescriptionsService.emitHospitalDigitalPrescription(
      req.user.sub,
      dto,
    );
  }

  @Post(':id/dispatch-external')
  @Roles(Role.DOCTOR, Role.HOSPITAL_ADMIN, Role.NURSE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Dispatch out-of-stock items to external E-Vuze pharmacies (409 if already dispatched)',
  })
  dispatchExternal(@Param('id') id: string, @Req() req: RequestWithUser) {
    return this.prescriptionsService.dispatchExternal(id, req.user);
  }

  @Public()
  @Post('webhook/external-fulfillment')
  @HttpCode(HttpStatus.OK)
  @WebhookProvider('PHARMACY_FULFILLMENT')
  @UseGuards(WebhookAuthGuard) // Webhook authentication guard
  @ApiOperation({
    summary:
      'Webhook callback for external E-Vuze pharmacies to update prescription fulfillment status',
  })
  async handleExternalFulfillment(@Body() dto: ExternalFulfillmentWebhookDto) {
    return this.prescriptionsService.processExternalFulfillment(dto);
  }

  // ── UGANDA-PORTED counter workflows ──

  @Post('staff-direct-upload')
  @Roles(Role.PHARMACIST, Role.CASHIER, Role.BRANCH_MANAGER, Role.NURSE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Staff direct upload for walk-in patients (branch-tagged)',
  })
  staffDirectUpload(
    @Req() req: RequestWithUser,
    @Body() dto: StaffDirectUploadPrescriptionDto,
  ) {
    return this.prescriptionsService.staffDirectUpload(req.user.sub, dto);
  }

  @Post(':id/confirm-transcription')
  @Roles(Role.PHARMACIST, Role.CASHIER, Role.BRANCH_MANAGER, Role.NURSE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Pharmacist confirms/corrects AI transcription, optionally creates an order',
  })
  confirmTranscription(
    @Req() req: RequestWithUser,
    @Param('id') id: string,
    @Body() dto: ConfirmTranscriptionDto,
  ) {
    return this.prescriptionsService.confirmTranscription(
      req.user.sub,
      id,
      dto,
    );
  }

  @Post('verify')
  @Roles(Role.PHARMACIST, Role.CASHIER, Role.BRANCH_MANAGER, Role.NURSE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Verify a prescription by ID or QR payload (APPROVED-only dispense)',
  })
  verifyPrescription(@Body() payload: { id?: string; qrCodePayload?: string }) {
    return this.prescriptionsService.verifyPrescription(payload);
  }
}
