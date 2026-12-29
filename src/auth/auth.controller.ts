// backend/src/auth/auth.controller.ts

import {
  Controller,
  Post,
  Get,
  Body,
  UseGuards,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  Put,
  Param,
  NotFoundException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiHeader,
  ApiParam,
  ApiOkResponse,
  ApiCreatedResponse,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthService } from './auth.service';
import {
  LoginDto,
  RegisterPatientDto,
  RegisterPharmacyDto,
  VerifyEmailDto,
  ResendVerificationDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  ChangePasswordDto,
  ChangeBranchPasswordDto,
  UploadBranchLicenseDto,
  RegisterHospitalDto,
  OnboardHospitalStaffDto,
  ActivateHospitalStaffDto,
} from './dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { JwtRefreshGuard } from './guards/jwt-refresh.guard';
import { AuditService } from '../audit/audit.service';
import { clearRefreshCookie, setRefreshCookie } from './refresh-cookie';

// IMPORTS FOR SECURITY THROTTLING
import { Throttle, SkipThrottle } from '@nestjs/throttler';
import { authLimit } from '../common/throttling/throttle.config';

@ApiTags('Authentication')
@Controller('auth')
@Throttle({ default: { limit: () => authLimit(), ttl: 60000 } }) // Limit to 5 requests per 1 minute for all routes in this controller
export class AuthController {
  constructor(
    private authService: AuthService,
    private auditService: AuditService,
  ) { }

  @Get('crash')
  testCrash() {
    // Unauthenticated; would otherwise let anyone flood Sentry/500s. Off unless explicitly enabled.
    if (process.env.ENABLE_SENTRY_TEST_ROUTE !== 'true') {
      throw new NotFoundException();
    }
    throw new Error('Sentry Test Crash from Backend!');
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Login (Patient/Pharmacy/Super Admin)' })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Audit every login attempt — the System Admin "God's eye" audit trail.
    try {
      const result = await this.authService.login(dto);
      // Web origins also get the refresh token as an HttpOnly cookie; the body is unchanged.
      setRefreshCookie(req, res, (result as any)?.refreshToken);
      this.auditService
        .log({
          actorEmail: dto.email,
          action: 'LOGIN_SUCCESS',
          targetType: 'Auth',
          outcome: 'SUCCESS',
          ip: req.ip,
          userAgent: req.headers['user-agent'],
        })
        .catch(() => undefined);
      return result;
    } catch (e) {
      this.auditService
        .log({
          actorEmail: dto.email,
          action: 'LOGIN_FAILURE',
          targetType: 'Auth',
          outcome: 'FAILURE',
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          metadata: { message: e instanceof Error ? e.message : String(e) },
        })
        .catch(() => undefined);
      throw e;
    }
  }

  @Post('register/patient')
  @ApiOperation({ summary: 'Register as Patient' })
  registerPatient(@Body() dto: RegisterPatientDto) {
    return this.authService.registerPatient(dto);
  }

  @Post('register/pharmacy')
  @ApiOperation({ summary: 'Register as Pharmacy' })
  registerPharmacy(@Body() dto: RegisterPharmacyDto) {
    return this.authService.registerPharmacy(dto);
  }

  @Post('register/hospital')
  @ApiOperation({ summary: 'Register as Hospital Admin' })
  registerHospital(@Body() dto: RegisterHospitalDto) {
    return this.authService.registerHospital(dto);
  }

  @Post('onboard/hospital-staff')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Onboard Hospital Staff (Doctor/Nurse/Receptionist)',
    description:
      'Optional `departmentId` posts the staff member to one of the hospital\'s departments (400 if it is not one of them). The response carries `emailSent`: true only when the credentials email was accepted by the mail provider.',
  })
  @ApiCreatedResponse({
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        userId: { type: 'string' },
        staffId: {
          type: 'string',
          description:
            'HospitalStaff id; use it for POST /auth/hospital-staff/{staffId}/resend-credentials',
        },
        emailSent: { type: 'boolean' },
      },
    },
  })
  onboardHospitalStaff(@Req() req: any, @Body() dto: OnboardHospitalStaffDto) {
    return this.authService.onboardHospitalStaff(req.user.sub, dto);
  }

  @Post('hospital-staff/:staffId/resend-credentials')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Resend credentials to a hospital staff member who has not activated yet (Hospital Admin, own hospital)',
    description:
      'Issues a new temporary password, signs the staff member out everywhere and emails the credentials. Refused with 409 when the staff member already set a permanent password, 403 for another hospital\'s staff. `emailSent` is true only when the mail provider accepted the message. The temporary password is never returned.',
  })
  @ApiParam({ name: 'staffId', description: 'HospitalStaff id' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        emailSent: { type: 'boolean' },
      },
    },
  })
  resendHospitalStaffCredentials(
    @Req() req: any,
    @Param('staffId') staffId: string,
  ) {
    return this.authService.resendHospitalStaffCredentials(
      req.user.sub,
      staffId,
      { ip: req.ip, userAgent: req.headers?.['user-agent'] },
    );
  }

  @Post('hospital-staff/activate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Set permanent password from email link (no login required)',
  })
  activateHospitalStaff(@Body() dto: ActivateHospitalStaffDto) {
    return this.authService.activateHospitalStaff(dto);
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify email with 5-digit code' })
  verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.authService.verifyEmail(dto);
  }

  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend verification code' })
  resendVerification(@Body() dto: ResendVerificationDto) {
    return this.authService.resendVerificationCode(dto.email);
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request password reset code' })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password with code' })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @Put('change-password')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change password (authenticated users)' })
  changePassword(@Req() req: any, @Body() dto: ChangePasswordDto) {
    return this.authService.changePassword(req.user.sub, dto);
  }

  @Post('refresh')
  @SkipThrottle() // Skip rate limiting for active tokens. Refresh tokens should be long-lived and not abused, so we allow more leniency here.
  @UseGuards(JwtRefreshGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'X-Evuze-Client',
    required: false,
    description:
      'Web app only: must be "web" when the refresh token is sent as the HttpOnly cookie instead of the Authorization header.',
  })
  @ApiOperation({ summary: 'Refresh access token' })
  async refreshTokens(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const tokens = await this.authService.refreshTokens(
      req.user.sub,
      req.user.refreshToken,
    );
    // Rotation: the cookie follows the new token (web origins only).
    setRefreshCookie(req, res, (tokens as any)?.refreshToken);
    return tokens;
  }

  @Post('logout')
  @SkipThrottle() // Skip rate limiting for logout to ensure users can always log out even if they hit limits on other routes
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout' })
  logout(@Req() req: any, @Res({ passthrough: true }) res: Response) {
    clearRefreshCookie(req, res);
    return this.authService.logout(req.user.sub, req.user.sid);
  }

  @Put('branch/change-password')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Change branch manager password (temp -> permanent)',
  })
  changeBranchPassword(@Req() req: any, @Body() dto: ChangeBranchPasswordDto) {
    return this.authService.changeBranchPassword(req.user.sub, dto);
  }

  @Put('branch/upload-license')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Upload pharmacy license for branch approval' })
  uploadBranchLicense(@Req() req: any, @Body() dto: UploadBranchLicenseDto) {
    return this.authService.uploadBranchLicense(
      req.user.sub,
      dto.pharmacyLicense,
    );
  }
}