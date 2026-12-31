// backend/src/pharmacies/pharmacies.controller.ts
// COMPLETE VERSION - All Endpoints Including Stats, Analytics, Patients

import { ApprovePharmacyDto } from './dto/approve-pharmacy.dto';
import {
  Controller,
  Get,
  Put,
  Patch,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiOkResponse,
  ApiResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator';
import { publicSearchLimit } from '../common/throttling/throttle.config';
import { PublicBranchLocationDto } from './dto/public-branch-location.dto';
import { PharmaciesService } from './pharmacies.service';
import { UpdatePharmacyDto } from './dto/update-pharmacy.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { PharmacyStatsResponseDto } from './dto/stats-response.dto';
import { TriangulationService } from '../triangulation/triangulation.service';
import { ParseFloatPipe } from '@nestjs/common';
import { PrescriptionsService } from '../prescriptions/prescriptions.service';
import { VerifyPrescriptionDto } from '../prescriptions/dto/verify-prescription.dto';

@ApiTags('Pharmacies')
@Controller('pharmacies')
export class PharmaciesController {
  constructor(
    private pharmaciesService: PharmaciesService,
    private triangulationService: TriangulationService,
    private prescriptionsService: PrescriptionsService,
  ) {}

  // ========================================
  // PATIENT ENDPOINTS
  // ========================================

  @Get('nearby')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PATIENT)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Find pharmacies within a radius of the patient' })
  getNearby(
    @Query('lat', ParseFloatPipe) lat: number,
    @Query('lng', ParseFloatPipe) lng: number,
    @Query('radius', ParseFloatPipe) radius: number,
    @Req() req: any,
  ) {
    return this.triangulationService.getNearbyPharmacies(
      lat,
      lng,
      radius,
      req.user.sub,
    );
  }

  // ========================================
  // PUBLIC ENDPOINTS
  // ========================================

  @Get()
  @Throttle({ default: { limit: () => publicSearchLimit(), ttl: 60000 } })
  @ApiOperation({
    summary:
      'Get all approved pharmacies (Public): name, address, phone, coordinates, hours, logo only',
  })
  getApprovedPharmacies() {
    return this.pharmaciesService.getApprovedPharmacies();
  }

  // ========================================
  // PHARMACY AUTHENTICATED ENDPOINTS
  // ========================================

  // Dashboard Statistics
  @Get('dashboard/stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy dashboard statistics' })
  @ApiOkResponse({
    type: PharmacyStatsResponseDto,
    description: 'Dashboard stats for the authenticated pharmacy',
  })
  getStats(@Req() req: any) {
    return this.pharmaciesService.getStats(req.user.sub);
  }


  // Today — the owner's home in one call (orders, payment mix, branches, stock)
  @Get('dashboard/today')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get today's orders, payment mix, branch and stock state" })
  getToday(@Req() req: any) {
    return this.pharmaciesService.getToday(req.user.sub);
  }

  // Branch Manager Dashboard Statistics
  @Get('dashboard/branch-stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.BRANCH_MANAGER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get branch dashboard statistics (Branch Manager)' })
  getBranchStats(@Req() req: any) {
    return this.pharmaciesService.getBranchStats(req.user.sub);
  }

  // Analytics
  @Get('dashboard/analytics')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy analytics data' })
  getAnalytics(@Req() req: any) {
    return this.pharmaciesService.getAnalytics(req.user.sub);
  }

  // Daily Revenue — last 30 days, total + per branch
  @Get('dashboard/daily-revenue')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get daily revenue for the past 30 days (total + per branch)',
  })
  getDailyRevenue(@Req() req: any) {
    return this.pharmaciesService.getDailyRevenue(req.user.sub);
  }

  // Weekly Revenue — last 30 days (4 weeks), total + per branch
  @Get('dashboard/weekly-revenue')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get weekly revenue for the past 30 days (total + per branch)',
  })
  getWeeklyRevenue(@Req() req: any) {
    return this.pharmaciesService.getWeeklyRevenue(req.user.sub);
  }

  // View All Past Patients
  @Get('dashboard/patients')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all past patients with order history' })
  getPatients(@Req() req: any) {
    return this.pharmaciesService.getPatients(req.user.sub);
  }

  // Profile
  @Get('profile/me')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy profile' })
  getProfile(@Req() req: any) {
    return this.pharmaciesService.getProfile(req.user.sub);
  }

  @Put('profile/me')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Update pharmacy profile (critical changes require admin approval)',
  })
  updateProfile(@Req() req: any, @Body() dto: UpdatePharmacyDto) {
    return this.pharmaciesService.updateProfile(req.user.sub, dto);
  }

  // Resubmit for rejected pharmacies
  @Patch('profile/resubmit')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Resubmit pharmacy application with updated documents (for rejected pharmacies)',
  })
  resubmitApplication(@Req() req: any, @Body() dto: UpdatePharmacyDto) {
    return this.pharmaciesService.resubmitApplication(req.user.sub, dto);
  }

  // ========================================
  // BACKWARD COMPATIBILITY ALIASES
  // ========================================

  // Alias for stats (frontend may call /pharmacies/stats)
  @Get('stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy stats (alias)' })
  getStatsAlias(@Req() req: any) {
    return this.pharmaciesService.getStats(req.user.sub);
  }

  // Alias for analytics (frontend may call /pharmacies/analytics)
  @Get('analytics')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy analytics (alias)' })
  getAnalyticsAlias(@Req() req: any) {
    return this.pharmaciesService.getAnalytics(req.user.sub);
  }

  // Alias for profile GET (frontend may call /pharmacies/me)
  @Get('me')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy profile (alias)' })
  getProfileAlias(@Req() req: any) {
    return this.pharmaciesService.getProfile(req.user.sub);
  }

  // Alias for profile UPDATE (frontend may call PATCH /pharmacies/me)
  @Patch('me')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update pharmacy profile (alias)' })
  updateProfileAlias(@Req() req: any, @Body() dto: UpdatePharmacyDto) {
    return this.pharmaciesService.updateProfile(req.user.sub, dto);
  }

  // ========================================
  // ADMIN ENDPOINTS
  // ========================================

  @Get('admin/pending')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all pending pharmacies (Admin only)' })
  getPendingPharmacies() {
    return this.pharmaciesService.getPendingPharmacies();
  }

  @Get('admin/all')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all pharmacies (Admin only)' })
  getAllPharmacies(@Query('status') status?: string) {
    return this.pharmaciesService.getAllPharmacies(status);
  }

  @Public()
  @Throttle({ default: { limit: () => publicSearchLimit(), ttl: 60000 } })
  @Get('locations/public')
  @ApiOperation({
    summary:
      'Guest map (no login): approved branches with coordinates, open/closed status and hours. Public fields only.',
  })
  @ApiOkResponse({ type: PublicBranchLocationDto, isArray: true })
  getPublicLocations() {
    return this.pharmaciesService.getPublicBranchLocations();
  }

  @Get('locations')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SUPER_ADMIN, Role.PATIENT)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Get all pharmacy locations for map triangulation (Super Admin and Patient)',
  })
  getPharmacyLocations() {
    return this.pharmaciesService.getPharmacyLocations();
  }

  @Post('admin/:id/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Approve or reject pharmacy (Admin only)' })
  approvePharmacy(
    @Param('id') id: string,
    @Body() body: ApprovePharmacyDto,
  ) {
    return this.pharmaciesService.approvePharmacy(
      id,
      body.approved,
      body.rejectionReason,
    );
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PATIENT, Role.SUPER_ADMIN) // Accessible to Patient and Super Admin
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy detail for map sidebar' })
  async getPharmacyById(@Param('id') id: string) {
    return this.pharmaciesService.getPharmacyDetails(id);
  }

  @Post('verify-prescription')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY, Role.PHARMACIST, Role.CASHIER, Role.BRANCH_MANAGER)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify digital prescription QR code or ID' })
  @ApiResponse({
    status: 200,
    description: 'Prescription verification status check',
  })
  async verifyPrescription(@Body() dto: VerifyPrescriptionDto) {
    return this.prescriptionsService.verifyPrescription(dto);
  }
}
