import { PrincipalValidator } from './principal-validator.service';
import { generateMRN } from '../utils/hospital';
import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Logger,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Role } from '../common/constants/role.enum';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { PatientsService } from '../patients/patients.service';
import { PharmaciesService } from '../pharmacies/pharmacies.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';
import * as Sentry from '@sentry/nestjs';
import {
  PreparedLegacy,
  SignupDocumentsService,
  verificationNextStep,
} from '../verification/signup-documents.service';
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
import { createHash, randomInt, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { obsMetrics } from '../observability/metrics';

// Small helper so `catch (error)` blocks can safely read a message off an
// `unknown`-typed error without every call site needing its own type guard.
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Devices a single account can stay signed in on at once; the least recently used is dropped. */
const MAX_SESSIONS_PER_USER = 10;

/**
 * Refresh tokens are long and random, so a plain SHA-256 of the WHOLE token is the right
 * fingerprint. (bcrypt only reads the first 72 bytes, which for a JWT is the shared header
 * and the start of the payload, so it cannot tell two tokens of one user apart.)
 */
const hashRefreshToken = (token: string) => createHash('sha256').update(token).digest('hex');
const safeEqualHex = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

import { materializeDocumentValue } from '../common/legacy-documents/document-ref';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private usersService: UsersService,
    private patientsService: PatientsService,
    private pharmaciesService: PharmaciesService,
    private notificationsService: NotificationsService,
    private auditService: AuditService,
    private principalValidator: PrincipalValidator,
    @Optional() private signupDocs?: SignupDocumentsService,
  ) { }

  /** Splits legacy base64 document fields; without the verification module they pass through unchanged. */
  private prepareLegacy(inputs: Array<{ field: any; value?: string | null }>): PreparedLegacy {
    if (this.signupDocs) return this.signupDocs.prepare(inputs);
    const columns: any = {};
    for (const i of inputs) if (typeof i.value === 'string' && i.value) columns[i.field] = i.value;
    return { columns, files: [] };
  }

  // ========================================
  // LOGIN (For ALL users including SUPER_ADMIN)
  // ========================================

  async login(dto: LoginDto) {
    const user = await this.usersService.findByEmail(dto.email);
    if (!user) {
      obsMetrics.loginFailure('invalid_credentials');
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.isActive === false) {
      obsMetrics.loginFailure('inactive');
      throw new UnauthorizedException(
        'Your account has been deactivated. Please contact support.',
      );
    }

    const isPasswordValid = await bcrypt.compare(dto.password, user.password);
    if (!isPasswordValid) {
      obsMetrics.loginFailure('invalid_credentials');
      void this.auditService.log({
        actorEmail: dto.email,
        targetType: 'User',
        targetId: user.id,
        action: 'LOGIN_FAILURE',
        outcome: 'FAILURE',
        metadata: { reason: 'Invalid password' },
      })
      throw new UnauthorizedException('Invalid credentials');
    }

    if (
      !user.isVerified &&
      (user.role === 'PATIENT' ||
        user.role === 'PHARMACY' ||
        user.role === 'HOSPITAL_ADMIN')
    ) {
      throw new UnauthorizedException(
        'Please verify your email first. Check your inbox for the verification code.',
      );
    }

    if (user.role === 'SUPER_ADMIN') {
      // The bootstrap password is whatever SUPER_ADMIN_PASSWORD was provisioned with
      // (there is no built-in default). While the account still uses it, ask for a change.
      const bootstrapPassword = process.env.SUPER_ADMIN_PASSWORD;
      const isDefaultPassword = bootstrapPassword
        ? await bcrypt.compare(bootstrapPassword, user.password)
        : false;

      // Example of custom performance tracing replacing Sentry.metrics
      const tokens = await Sentry.startSpan({ name: "Generate Auth Tokens" }, async () => {
        return await this.generateTokens(user.id, user.email, user.role);
      });

      await this.updateRefreshToken(user.id, tokens.refreshToken);
      void this.auditService.log({
        actorId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        targetType: 'User',
        targetId: user.id,
        action: 'LOGIN_SUCCESS',
      })
      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          firstName: user.firstName,
          lastName: user.lastName,
          isVerified: user.isVerified,
          requiresPasswordChange: isDefaultPassword,
        },
        ...tokens,
        message: isDefaultPassword
          ? 'Please change your password for security purposes.'
          : null,
      };
    }

    if (user.role === 'PHARMACY') {
      const pharmacy = await this.pharmaciesService.findByUserId(user.id);

      if (!pharmacy) {
        throw new UnauthorizedException('Pharmacy profile not found');
      }

      const tokens = await this.generateTokens(
        user.id,
        user.email,
        user.role,
        pharmacy.status,
      );
      await this.updateRefreshToken(user.id, tokens.refreshToken);
      void this.auditService.log({
        actorId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        targetType: 'User',
        targetId: user.id,
        action: 'LOGIN_SUCCESS',
      })
      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          firstName: user.firstName,
          lastName: user.lastName,
          isVerified: user.isVerified,
          profile: pharmacy,
          pharmacyStatus: pharmacy.status,
          rejectionReason: pharmacy.rejectionReason || null,
        },
        ...tokens,
        message:
          pharmacy.status === 'PENDING'
            ? 'Your account is under review. Please wait for approval.'
            : pharmacy.status === 'REJECTED'
              ? 'Your account was rejected. Please update your documents and resubmit.'
              : null,
      };
    }

    if (user.role === 'HOSPITAL_ADMIN') {
      const hospital = await this.prisma.hospital.findUnique({
        where: { userId: user.id },
      });

      if (!hospital) {
        throw new UnauthorizedException('Hospital profile not found');
      }

      const tokens = await this.generateTokens(
        user.id,
        user.email,
        user.role,
        hospital.status,
        hospital.id,
      );
      await this.updateRefreshToken(user.id, tokens.refreshToken);

      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          firstName: user.firstName,
          lastName: user.lastName,
          isVerified: user.isVerified,
          hospitalId: hospital.id,
          profile: hospital,
          hospitalStatus: hospital.status,
        },
        ...tokens,
        message:
          hospital.status === 'PENDING'
            ? 'Your account is under review. Please wait for approval.'
            : hospital.status === 'REJECTED'
              ? 'Your account was rejected. Please update your documents and resubmit.'
              : null,
      };
    }

    if (user.role === 'BRANCH_MANAGER') {
      const branch = await this.prisma.branch.findFirst({
        where: { managerId: user.id },
        include: { pharmacy: { select: { name: true } } },
      });

      if (!branch) throw new UnauthorizedException('Branch not found');

      const isUsingTempPassword =
        branch.tempPasswordHash &&
        (await bcrypt.compare(dto.password, branch.tempPasswordHash));

      if (isUsingTempPassword) {
        if (
          branch.tempPasswordExpiry &&
          branch.tempPasswordExpiry < new Date()
        ) {
          throw new ForbiddenException(
            'Temporary password expired. Contact HQ to resend credentials.',
          );
        }
      }

      const tokens = await this.generateTokens(
        user.id,
        user.email,
        user.role,
        branch.branchStatus,
      );
      await this.updateRefreshToken(user.id, tokens.refreshToken);

      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          firstName: user.firstName,
          lastName: user.lastName,
          branchId: branch.id,
          branchName: branch.name,
          pharmacyName: branch.pharmacy.name,
          branchStatus: branch.branchStatus,
          requiresPasswordChange: !!isUsingTempPassword,
        },
        ...tokens,
      };
    }

    if (
      ['PHARMACIST', 'CASHIER', 'NURSE', 'DOCTOR', 'RECEPTIONIST', 'TECHNICIAN'].includes(
        user.role,
      )
    ) {
      const staff = await this.prisma.staff.findFirst({
        where: { userId: user.id },
        include: {
          branch: {
            include: {
              pharmacy: { select: { name: true } },
            },
          },
          permissions: true,
        },
      });

      if (staff) {
        if (staff.status !== 'ACTIVE') {
          throw new UnauthorizedException(
            'Your account has been deactivated. Please contact your branch manager.',
          );
        }

        if (staff.branch.branchStatus !== 'APPROVED') {
          throw new UnauthorizedException(
            'Branch is not yet approved. Please wait for approval.',
          );
        }

        const isUsingTempPassword =
          staff.tempPasswordHash &&
          (await bcrypt.compare(dto.password, staff.tempPasswordHash));

        if (isUsingTempPassword) {
          if (
            staff.tempPasswordExpiry &&
            staff.tempPasswordExpiry < new Date()
          ) {
            throw new ForbiddenException(
              'Temporary password expired. Contact your branch manager to resend credentials.',
            );
          }
        }

        const tokens = await this.generateTokens(
          user.id,
          user.email,
          user.role,
        );
        await this.updateRefreshToken(user.id, tokens.refreshToken);

        return {
          user: {
            id: user.id,
            email: user.email,
            role: user.role,
            branchId: staff.branchId,
            branchName: staff.branch.name,
            pharmacyName: staff.branch.pharmacy.name,
            status: staff.status,
            permissions: staff.permissions?.permissions || [],
            requiresPasswordChange: !!isUsingTempPassword,
          },
          ...tokens,
          message: isUsingTempPassword
            ? 'Please change your password for security purposes.'
            : null,
        };
      }

      const hospitalStaff = await this.prisma.hospitalStaff.findFirst({
        where: { userId: user.id },
        include: { hospital: true },
      });

      if (hospitalStaff) {
        if (hospitalStaff.status !== 'ACTIVE') {
          throw new UnauthorizedException('Your account has been deactivated.');
        }

        const isUsingTempPassword =
          hospitalStaff.tempPasswordHash &&
          (await bcrypt.compare(dto.password, hospitalStaff.tempPasswordHash));

        if (isUsingTempPassword) {
          if (
            hospitalStaff.tempPasswordExpiry &&
            hospitalStaff.tempPasswordExpiry < new Date()
          ) {
            throw new ForbiddenException('Temporary password expired.');
          }
        }

        const tokens = await this.generateTokens(
          user.id,
          user.email,
          user.role,
          undefined,
          hospitalStaff.hospitalId,
          hospitalStaff.technicianSpecialization ?? undefined,
        );
        await this.updateRefreshToken(user.id, tokens.refreshToken);

        return {
          user: {
            id: user.id,
            email: user.email,
            role: user.role,
            firstName: hospitalStaff.firstName,
            lastName: hospitalStaff.lastName,
            hospitalId: hospitalStaff.hospitalId,
            hospitalName: hospitalStaff.hospital.name,
            status: hospitalStaff.status,
            requiresPasswordChange: !!isUsingTempPassword,
            ...(hospitalStaff.technicianSpecialization && {
              specialization: hospitalStaff.technicianSpecialization,
            }),
          },
          ...tokens,
        };
      }

      // Fallback for a DOCTOR whose User has a Doctor record but no
      // HospitalStaff row (e.g. seeded via prisma.doctor.create directly,
      // bypassing the onboard/hospital-staff flow that creates both).
      if (user.role === 'DOCTOR') {
        const doctor = await this.prisma.doctor.findFirst({
          where: { userId: user.id },
          include: { hospital: true },
        });

        if (doctor) {
          const tokens = await this.generateTokens(
            user.id,
            user.email,
            user.role,
            undefined,
            doctor.hospitalId,
          );
          await this.updateRefreshToken(user.id, tokens.refreshToken);

          return {
            user: {
              id: user.id,
              email: user.email,
              role: user.role,
              firstName: doctor.firstName,
              lastName: doctor.lastName,
              hospitalId: doctor.hospitalId,
              hospitalName: doctor.hospital.name,
              doctorId: doctor.id,
              specialization: doctor.specialization,
              requiresPasswordChange: false,
            },
            ...tokens,
          };
        }
      }

      throw new UnauthorizedException('Staff profile not found');
    }

    const tokens = await this.generateTokens(user.id, user.email, user.role);
    await this.updateRefreshToken(user.id, tokens.refreshToken);

    let profile: any = null;
    if (user.role === 'PATIENT') {
      profile = await this.patientsService.findByUserId(user.id);
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        isVerified: user.isVerified,
        profile,
      },
      ...tokens,
    };
  }

  // ========================================
  // REGISTER PATIENT
  // ========================================

  async registerPatient(dto: RegisterPatientDto) {
    const existingUser = await this.usersService.findByEmail(dto.email);
    if (existingUser) {
      throw new ConflictException('Email already registered');
    }

    const existingBranchManager = await this.prisma.branch.findFirst({
      where: { branchManagerEmail: dto.email },
    });
    if (existingBranchManager) {
      throw new ConflictException('Email is already registered as a branch manager');
    }

    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const verificationCode = this.generateVerificationCode();
    const verificationCodeExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        password: hashedPassword,
        role: 'PATIENT',
        verificationCode,
        verificationCodeExpiry,
        isVerified: false,
        patient: {
          create: {
            firstName: dto.firstName,
            lastName: dto.lastName,
            phone: dto.phone,
            mrn: generateMRN(),
            dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : null,
            gender: dto.gender,
            address: dto.address,
            insuranceProvider: dto.insuranceProvider,
            insurancePolicy: dto.insurancePolicy,
            lastLat: dto.latitude,
            lastLng: dto.longitude,
          },
        },
      },
      include: { patient: true },
    });

    try {
      await this.notificationsService.sendVerificationEmail(
        user.email,
        verificationCode,
      );
    } catch (error) {
      this.logger.error(
        'Failed to send patient verification email',
        getErrorMessage(error),
      );
    }

    return {
      message:
        'Registration successful! Please check your email for the verification code.',
      userId: user.id,
      email: user.email,
    };
  }

  // ========================================
  // REGISTER PHARMACY
  // ========================================

  async registerPharmacy(dto: RegisterPharmacyDto) {
    const existingUser = await this.usersService.findByEmail(dto.email);
    if (existingUser) {
      throw new ConflictException('Email already registered');
    }

    const existingBranchManager = await this.prisma.branch.findFirst({
      where: { branchManagerEmail: dto.email },
    });
    if (existingBranchManager) {
      throw new ConflictException('Email is already registered as a branch manager');
    }

    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    // Validate any legacy base64 documents BEFORE creating anything (400/413 with no side effects).
    const legacy = this.prepareLegacy([
      { field: 'rdbCertificate', value: dto.rdbCertificate },
      { field: 'pharmacyLicense', value: dto.pharmacyLicense },
      { field: 'businessRegistration', value: dto.businessRegistration },
    ]);

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const verificationCode = this.generateVerificationCode();
    const verificationCodeExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        password: hashedPassword,
        role: 'PHARMACY',
        verificationCode,
        verificationCodeExpiry,
        isVerified: false,
        pharmacy: {
          create: {
            name: dto.pharmacyName,
            representativeName: dto.representativeName,
            phone: dto.phone,
            address: dto.address,
            latitude: dto.latitude,
            longitude: dto.longitude,
            dateOfIncorporation: new Date(dto.dateOfIncorporation),
            rdbCertificate: legacy.columns.rdbCertificate,
            pharmacyLicense: legacy.columns.pharmacyLicense,
            businessRegistration: legacy.columns.businessRegistration,
            status: 'PENDING',
          },
        },
      },
      include: { pharmacy: true },
    });

    await this.signupDocs?.store(
      { id: user.id, email: user.email, role: Role.PHARMACY },
      'PHARMACY',
      user.pharmacy.id,
      legacy.files,
    );

    try {
      await this.notificationsService.sendVerificationEmail(
        user.email,
        verificationCode,
      );
    } catch (error) {
      this.logger.error(
        'Failed to send pharmacy verification email',
        getErrorMessage(error),
      );
    }

    return {
      message:
        'Registration successful! Please verify your email, then wait for admin approval.',
      userId: user.id,
      pharmacyId: user.pharmacy.id,
      status: 'PENDING',
      verification: verificationNextStep('PHARMACY', user.pharmacy.id),
    };
  }

  // ========================================
  // REGISTER HOSPITAL
  // ========================================

  async registerHospital(dto: RegisterHospitalDto) {
    const existingUser = await this.usersService.findByEmail(dto.email);
    if (existingUser) {
      throw new ConflictException('Email already registered');
    }

    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const legacy = this.prepareLegacy([
      { field: 'rdbCertificate', value: dto.rdbCertificate },
      { field: 'hospitalLicense', value: dto.hospitalLicense },
      { field: 'businessRegistration', value: dto.businessRegistration },
    ]);

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const verificationCode = this.generateVerificationCode();
    const verificationCodeExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        password: hashedPassword,
        role: 'HOSPITAL_ADMIN',
        verificationCode,
        verificationCodeExpiry,
        isVerified: false,
        hospital: {
          create: {
            name: dto.hospitalName,
            representativeName: dto.representativeName,
            phone: dto.phone,
            address: dto.address,
            latitude: dto.latitude,
            longitude: dto.longitude,
            dateOfIncorporation: dto.dateOfIncorporation
              ? new Date(dto.dateOfIncorporation)
              : null,
            rdbCertificate: legacy.columns.rdbCertificate,
            pharmacyLicense: legacy.columns.hospitalLicense,
            businessRegistration: legacy.columns.businessRegistration,
            status: 'PENDING',
          },
        },
      },
      include: { hospital: true },
    });

    await this.signupDocs?.store(
      { id: user.id, email: user.email, role: Role.HOSPITAL_ADMIN },
      'HOSPITAL',
      user.hospital.id,
      legacy.files,
    );

    try {
      await this.notificationsService.sendVerificationEmail(
        user.email,
        verificationCode,
      );
      this.logger.log(`Hospital verification email sent to ${user.email}`);
    } catch (error) {
      this.logger.error(
        'Failed to send hospital verification email',
        getErrorMessage(error),
      );
    }

    return {
      message:
        'Registration successful! Please verify your email, then wait for admin approval.',
      userId: user.id,
      hospitalId: user.hospital.id,
      status: 'PENDING',
      verification: verificationNextStep('HOSPITAL', user.hospital.id),
    };
  }

  // ========================================
  // ONBOARD HOSPITAL STAFF
  // ========================================

  async onboardHospitalStaff(
    hospitalAdminUserId: string,
    dto: OnboardHospitalStaffDto,
  ) {
    const hospital = await this.prisma.hospital.findFirst({
      where: { userId: hospitalAdminUserId },
    });

    if (!hospital) {
      throw new ForbiddenException('Only hospital admins can onboard staff');
    }

    if (dto.role === 'DOCTOR') {
      if (!dto.specialization || !dto.licenseNumber) {
        throw new BadRequestException(
          'specialization and licenseNumber are required when onboarding a Doctor',
        );
      }
      const existingLicense = await this.prisma.doctor.findUnique({
        where: { licenseNumber: dto.licenseNumber },
      });
      if (existingLicense) {
        throw new ConflictException('License number already registered');
      }
    }

    if (dto.role === 'TECHNICIAN' && !dto.technicianSpecialization) {
      throw new BadRequestException(
        'technicianSpecialization (LAB or RADIOLOGY) is required when onboarding a Technician',
      );
    }

    let departmentName: string | undefined;
    if (dto.departmentId) {
      const department = await this.prisma.hospitalDepartment.findFirst({
        where: { id: dto.departmentId, hospitalId: hospital.id },
        select: { name: true },
      });
      if (!department) {
        throw new BadRequestException(
          'departmentId does not match a department of your hospital',
        );
      }
      departmentName = department.name;
    }

    const existingUser = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (existingUser) {
      throw new ConflictException('Email already in use');
    }

    const tempPassword = this.generateTempPassword();
    const hashedPassword = await bcrypt.hash(tempPassword, 12);
    const tempPasswordExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: dto.email,
          password: hashedPassword,
          role: dto.role as any,
          isVerified: true,
        },
      });

      const staff = await tx.hospitalStaff.create({
        data: {
          userId: user.id,
          hospitalId: hospital.id,
          firstName: dto.firstName,
          lastName: dto.lastName,
          phone: dto.phone,
          ...(departmentName && { department: departmentName }),
          status: 'ACTIVE',
          tempPasswordHash: hashedPassword,
          tempPasswordExpiry,
          ...(dto.role === 'TECHNICIAN' && {
            technicianSpecialization: dto.technicianSpecialization,
          }),
        },
      });

      if (dto.role === 'DOCTOR') {
        await tx.doctor.create({
          data: {
            user: { connect: { id: user.id } },
            hospital: { connect: { id: hospital.id } },
            firstName: dto.firstName,
            lastName: dto.lastName,
            specialization: dto.specialization,
            licenseNumber: dto.licenseNumber,
            bio: dto.bio || '',
          },
        });
      }

      return { user, staff };
    });

    let emailSent = false;
    try {
      emailSent = await this.notificationsService.sendHospitalStaffCredentials(
        dto.email,
        tempPassword,
        hospital.name,
        dto.role,
      );
    } catch (error) {
      this.logger.error(
        'Failed to send hospital staff credentials email',
        getErrorMessage(error),
      );
    }

    return {
      message: `${dto.role === 'DOCTOR' ? 'Doctor' : 'Staff member'} onboarded successfully.`,
      userId: result.user.id,
      staffId: result.staff.id,
      emailSent: emailSent === true,
    };
  }

  // ========================================
  // RESEND HOSPITAL STAFF CREDENTIALS
  // ========================================

  async resendHospitalStaffCredentials(
    hospitalAdminUserId: string,
    staffId: string,
    ctx?: { ip?: string; userAgent?: string },
  ) {
    const hospital = await this.prisma.hospital.findFirst({
      where: { userId: hospitalAdminUserId },
    });
    if (!hospital) {
      throw new ForbiddenException('Only hospital admins can resend credentials');
    }

    const staff = await this.prisma.hospitalStaff.findUnique({
      where: { id: staffId },
      include: { user: { select: { id: true, email: true, role: true } } },
    });
    if (!staff) {
      throw new NotFoundException('Staff member not found');
    }
    if (staff.hospitalId !== hospital.id) {
      throw new ForbiddenException(
        'This staff member belongs to another hospital',
      );
    }
    if (!staff.tempPasswordHash) {
      throw new ConflictException(
        'This staff member has already set a permanent password',
      );
    }

    const tempPassword = this.generateTempPassword();
    const hashedPassword = await bcrypt.hash(tempPassword, 12);
    const tempPasswordExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await this.prisma.$transaction([
      // A new temporary password revokes every outstanding session.
      this.prisma.user.update({
        where: { id: staff.userId },
        data: {
          password: hashedPassword,
          refreshToken: null,
          tokenVersion: { increment: 1 },
        },
      }),
      this.prisma.authSession.deleteMany({ where: { userId: staff.userId } }),
      this.prisma.hospitalStaff.update({
        where: { id: staff.id },
        data: { tempPasswordHash: hashedPassword, tempPasswordExpiry },
      }),
    ]);

    let emailSent = false;
    try {
      emailSent = await this.notificationsService.sendHospitalStaffCredentials(
        staff.user.email,
        tempPassword,
        hospital.name,
        staff.user.role,
      );
    } catch (error) {
      this.logger.error(
        'Failed to send hospital staff credentials email',
        getErrorMessage(error),
      );
    }
    emailSent = emailSent === true;

    void this.auditService.log({
      actorId: hospitalAdminUserId,
      actorRole: 'HOSPITAL_ADMIN',
      targetType: 'HospitalStaff',
      targetId: staff.id,
      action: 'HOSPITAL_STAFF_CREDENTIALS_RESENT',
      ip: ctx?.ip,
      userAgent: ctx?.userAgent,
      metadata: { hospitalId: hospital.id, emailSent },
    });

    return {
      message: emailSent
        ? 'Credentials resent successfully'
        : 'Credentials updated but email delivery failed',
      emailSent,
    };
  }

  // ========================================
  // ACTIVATE HOSPITAL STAFF
  // ========================================

  async activateHospitalStaff(dto: ActivateHospitalStaffDto) {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const user = await this.usersService.findByEmail(dto.email);
    if (!user) {
      throw new BadRequestException('Invalid email or temporary password');
    }

    const isTempPasswordValid = await bcrypt.compare(
      dto.tempPassword,
      user.password,
    );
    if (!isTempPasswordValid) {
      throw new BadRequestException('Invalid email or temporary password');
    }

    const hospitalStaff = await this.prisma.hospitalStaff.findFirst({
      where: { userId: user.id },
    });

    if (!hospitalStaff || !hospitalStaff.tempPasswordHash) {
      throw new BadRequestException(
        'No pending activation found for this account',
      );
    }

    if (
      hospitalStaff.tempPasswordExpiry &&
      hospitalStaff.tempPasswordExpiry < new Date()
    ) {
      throw new ForbiddenException(
        'Temporary password has expired. Contact your hospital admin to resend your credentials.',
      );
    }

    const hashedPassword = await bcrypt.hash(dto.newPassword, 12);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: user.id },
        data: {
          password: hashedPassword,
          refreshToken: null,
          tokenVersion: { increment: 1 },
        },
      }),
      this.prisma.authSession.deleteMany({ where: { userId: user.id } }),
      this.prisma.hospitalStaff.update({
        where: { id: hospitalStaff.id },
        data: { tempPasswordHash: null, tempPasswordExpiry: null },
      }),
    ]);

    return {
      message:
        'Password set successfully. You can now log in with your new password.',
    };
  }

  // ========================================
  // VERIFY EMAIL
  // ========================================

  async verifyEmail(dto: VerifyEmailDto) {
    const user = await this.prisma.user.findFirst({
      where: {
        email: dto.email,
        verificationCode: dto.code,
      },
      include: { hospital: true, pharmacy: true },
    });

    if (!user) {
      throw new BadRequestException('Invalid verification code or email');
    }

    if (
      user.verificationCodeExpiry &&
      user.verificationCodeExpiry < new Date()
    ) {
      throw new BadRequestException('Verification code has expired.');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        isVerified: true,
        verificationCode: null,
        verificationCodeExpiry: null,
      },
    });

    if (user.role === 'PHARMACY' && user.pharmacy) {
      await this.notificationsService.notifySuperAdminsNewPharmacy(
        user.pharmacy.id,
        user.pharmacy.name,
      );
    }

    if (user.role === 'HOSPITAL_ADMIN' && user.hospital) {
      try {
        await this.notificationsService.notifySuperAdminsNewHospital(
          user.hospital.id,
          user.hospital.name,
        );
      } catch (error) {
        this.logger.error(
          'Failed to notify super admins about new hospital',
          getErrorMessage(error),
        );
      }
    }

    return {
      message:
        user.role === 'PHARMACY'
          ? 'Email verified! Your pharmacy will be reviewed by our admin team.'
          : 'Email verified successfully! You can now login.',
      verified: true,
    };
  }

  // ========================================
  // RESEND VERIFICATION CODE
  // ========================================

  async resendVerificationCode(email: string) {
    const user = await this.usersService.findByEmail(email);

    if (!user) {
      throw new BadRequestException('User not found');
    }

    if (user.isVerified) {
      throw new BadRequestException('Email already verified');
    }

    const verificationCode = this.generateVerificationCode();
    const verificationCodeExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        verificationCode,
        verificationCodeExpiry,
      },
    });

    try {
      await this.notificationsService.sendVerificationEmail(
        user.email,
        verificationCode,
      );
    } catch (error) {
      this.logger.error(
        'Failed to resend verification email',
        getErrorMessage(error),
      );
    }

    return { message: 'New verification code sent to your email' };
  }

  // ========================================
  // FORGOT PASSWORD
  // ========================================

  async forgotPassword(dto: ForgotPasswordDto) {
    const user = await this.usersService.findByEmail(dto.email);

    if (!user) {
      return {
        message:
          'If your email is registered, you will receive a password reset code.',
      };
    }

    const resetCode = this.generateResetCode();
    const resetCodeExpiry = new Date(Date.now() + 60 * 60 * 1000);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        verificationCode: resetCode,
        verificationCodeExpiry: resetCodeExpiry,
      },
    });

    try {
      await this.notificationsService.sendPasswordResetEmail(
        user.email,
        resetCode,
      );
    } catch (error) {
      this.logger.error(
        'Failed to send password reset email',
        getErrorMessage(error),
      );
    }

    return {
      message:
        'If your email is registered, you will receive a password reset code.',
    };
  }

  // ========================================
  // RESET PASSWORD
  // ========================================

  async resetPassword(dto: ResetPasswordDto) {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const user = await this.prisma.user.findFirst({
      where: {
        email: dto.email,
        verificationCode: dto.resetCode,
      },
    });

    if (!user) {
      throw new BadRequestException('Invalid reset code or email');
    }

    if (
      user.verificationCodeExpiry &&
      user.verificationCodeExpiry < new Date()
    ) {
      throw new BadRequestException('Reset code has expired.');
    }

    const hashedPassword = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        verificationCode: null,
        verificationCodeExpiry: null,
        refreshToken: null,
        // A password reset must kill every session, including stolen ones.
        tokenVersion: { increment: 1 },
      },
    });
    await this.prisma.authSession.deleteMany({ where: { userId: user.id } });

    return { message: 'Password reset successfully!' };
  }

  // ========================================
  // CHANGE PASSWORD (Authenticated)
  // ========================================

  async changePassword(userId: string, dto: ChangePasswordDto) {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const isCurrentPasswordValid = await bcrypt.compare(
      dto.currentPassword,
      user.password,
    );
    if (!isCurrentPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    const hashedPassword = await bcrypt.hash(dto.newPassword, 10);

    // Revoke every other session: bumping tokenVersion invalidates all
    // outstanding access AND refresh tokens (the JWT strategies compare `tv`),
    // and the stored refresh token is cleared. The caller's own session is
    // re-issued below so it keeps working.
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        password: hashedPassword,
        refreshToken: null,
        tokenVersion: { increment: 1 },
      },
    });
    await this.prisma.authSession.deleteMany({ where: { userId } });

    const hospitalStaff = await this.prisma.hospitalStaff.findFirst({
      where: { userId },
      select: { id: true, tempPasswordHash: true },
    });
    if (hospitalStaff?.tempPasswordHash) {
      await this.prisma.hospitalStaff.update({
        where: { id: hospitalStaff.id },
        data: { tempPasswordHash: null, tempPasswordExpiry: null },
      });
    }

    // Fresh token pair for THIS session (carries the new tokenVersion).
    const hospitalId = await this.getHospitalIdForUser(user.id, user.role);
    const tokens = await this.generateTokens(
      user.id,
      user.email,
      user.role,
      user.pharmacy?.status,
      hospitalId,
    );
    await this.updateRefreshToken(user.id, tokens.refreshToken);
    // Drop live notification sockets of the old sessions; they cannot
    // re-authenticate with the old token.
    this.notificationsService.disconnectUser?.(user.id);

    return { message: 'Password changed successfully!', ...tokens };
  }

  async changeBranchPassword(userId: string, dto: ChangeBranchPasswordDto) {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const branch = await this.prisma.branch.findFirst({
      where: { managerId: userId },
    });

    if (!branch) throw new BadRequestException('Branch not found');

    const isValid = await bcrypt.compare(
      dto.tempPassword,
      branch.tempPasswordHash,
    );
    if (!isValid) throw new BadRequestException('Invalid temporary password');

    const hashedPassword = await bcrypt.hash(dto.newPassword, 12);

    // Same revocation as changePassword: bumping tokenVersion invalidates every
    // outstanding access and refresh token (the temp-password session included),
    // the stored refresh token is cleared, and this session is re-issued below.
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          password: hashedPassword,
          refreshToken: null,
          tokenVersion: { increment: 1 },
        },
      }),
      this.prisma.authSession.deleteMany({ where: { userId } }),
      this.prisma.branch.update({
        where: { id: branch.id },
        data: { tempPasswordHash: null, tempPasswordExpiry: null },
      }),
    ]);

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    // Fresh token pair for THIS session (carries the new tokenVersion); the
    // payload matches what login issues for a branch manager.
    const tokens = await this.generateTokens(
      user.id,
      user.email,
      user.role,
      branch.branchStatus,
    );
    await this.updateRefreshToken(user.id, tokens.refreshToken);
    this.notificationsService.disconnectUser?.(user.id);

    return { message: 'Password changed successfully', ...tokens };
  }

  async uploadBranchLicense(userId: string, licenseUrlIn?: string) {
    // An upload reference (POST /upload/license with document storage) stands for the file:
    // turn it back into the data URI the rest of this flow already understands.
    const licenseUrl = await materializeDocumentValue(licenseUrlIn, userId);
    const branch = await this.prisma.branch.findFirst({
      where: { managerId: userId },
    });

    if (!branch) throw new BadRequestException('Branch not found');
    const verification = verificationNextStep('BRANCH', branch.id);

    // No legacy value: nothing to store. The manager uploads the SECTOR_LICENCE through the
    // verification endpoints; the branch stays visible to the super admin as INVITED/PENDING.
    if (!licenseUrl) {
      // Finishing sign-up with no legacy value still puts an INVITED branch in front of the
      // super admin (PENDING). Only INVITED moves: PENDING/APPROVED/REJECTED are left alone.
      if (branch.branchStatus === 'INVITED') {
        await this.prisma.branch.update({
          where: { id: branch.id },
          data: { branchStatus: 'PENDING' },
        });
        return {
          message: 'Sign-up complete. Awaiting admin approval. Upload your licence through the verification endpoints.',
          verification,
        };
      }
      return {
        message: 'No document received. Upload your licence through the verification endpoints.',
        verification,
      };
    }

    const legacy = this.prepareLegacy([{ field: 'pharmacyLicense', value: licenseUrl }]);
    await this.prisma.branch.update({
      where: { id: branch.id },
      data: { pharmacyLicense: legacy.columns.pharmacyLicense, branchStatus: 'PENDING' },
    });
    await this.signupDocs?.store(
      { id: userId, email: branch.branchManagerEmail ?? '', role: Role.BRANCH_MANAGER },
      'BRANCH',
      branch.id,
      legacy.files,
    );

    return { message: 'License uploaded. Awaiting admin approval.', verification };
  }

  // ========================================
  // REFRESH TOKEN
  // ========================================

  async refreshTokens(userId: string, refreshToken: string) {
    // Deactivated / revoked principals cannot mint new sessions (Daybreak H).
    // tokenVersion was already checked by the refresh strategy.
    await this.principalValidator.validate(userId, undefined, {
      checkVersion: false,
    });
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('Access denied');
    }

    const decoded = this.jwtService.decode(refreshToken) as {
      sid?: string;
    } | null;
    let sessionId: string | undefined;

    if (decoded?.sid) {
      // Per-device session: the presented token must be the one last issued for it.
      const session = await this.prisma.authSession.findUnique({
        where: { id: decoded.sid },
      });
      if (!session || session.userId !== userId || session.expiresAt < new Date()) {
        throw new UnauthorizedException('Access denied');
      }
      const ok = safeEqualHex(hashRefreshToken(refreshToken), session.refreshHash);
      if (!ok) {
        // An older token for this device was replayed: end that device's session.
        await this.prisma.authSession.deleteMany({ where: { id: session.id } });
        throw new UnauthorizedException('Access denied');
      }
      sessionId = session.id;
    } else {
      // Token issued before per-device sessions: honour it once, then it becomes a session.
      if (!user.refreshToken) {
        throw new UnauthorizedException('Access denied');
      }
      const ok = await bcrypt.compare(refreshToken, user.refreshToken);
      if (!ok) {
        throw new UnauthorizedException('Access denied');
      }
    }

    const hospitalId = await this.getHospitalIdForUser(user.id, user.role);
    const tokens = await this.generateTokens(
      user.id,
      user.email,
      user.role,
      user.pharmacy?.status,
      hospitalId,
      undefined,
      sessionId,
    );
    await this.updateRefreshToken(user.id, tokens.refreshToken);

    return tokens;
  }

  private async getHospitalIdForUser(
    userId: string,
    role: string,
  ): Promise<string | undefined> {
    if (role === 'HOSPITAL_ADMIN') {
      const hospital = await this.prisma.hospital.findUnique({
        where: { userId },
        select: { id: true },
      });
      return hospital?.id;
    }
    if (['DOCTOR', 'NURSE', 'RECEPTIONIST'].includes(role)) {
      const hospitalStaff = await this.prisma.hospitalStaff.findFirst({
        where: { userId },
        select: { hospitalId: true },
      });
      if (hospitalStaff) return hospitalStaff.hospitalId;
      if (role === 'DOCTOR') {
        const doctor = await this.prisma.doctor.findUnique({
          where: { userId },
          select: { hospitalId: true },
        });
        return doctor?.hospitalId;
      }
    }
    return undefined;
  }

  // ========================================
  // LOGOUT
  // ========================================

  async logout(userId: string, sessionId?: string) {
    if (sessionId) {
      // Ends this device only; its access token stops working immediately.
      await this.prisma.authSession.deleteMany({
        where: { id: sessionId, userId },
      });
    } else {
      // Token issued before per-device sessions.
      await this.prisma.user.update({
        where: { id: userId },
        data: { refreshToken: null },
      });
    }

    return { message: 'Logged out successfully' };
  }

  // ========================================
  // HELPERS
  // ========================================

  private generateVerificationCode(): string {
    return randomInt(10000, 99999).toString();
  }

  private generateResetCode(): string {
    return randomInt(100000, 999999).toString();
  }

  private generateTempPassword(): string {
    return `Ev${randomBytes(6).toString('base64url')}1!`;
  }

  private async generateTokens(
    userId: string,
    email: string,
    role: string,
    status?: string,
    hospitalId?: string,
    specialization?: string,
    sessionId?: string,
  ) {
    // `sid` ties both tokens to one signed-in device (see AuthSession).
    const payload: Record<string, any> = {
      sub: userId,
      email,
      role,
      sid: sessionId ?? randomUUID(),
    };
    // Version the session was issued under; bumping it revokes it (Daybreak H).
    const versionRow = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { tokenVersion: true },
    });
    payload.tv = versionRow?.tokenVersion ?? 0;
    if (status !== undefined) payload.status = status;
    if (hospitalId) payload.hospitalId = hospitalId;
    if (specialization) payload.specialization = specialization;

    if (role === 'DOCTOR') {
      const doctor = await this.prisma.doctor.findUnique({
        where: { userId },
        select: { firstName: true, lastName: true }
      });
      if (doctor) {
        payload.firstName = doctor.firstName;
        payload.lastName = doctor.lastName;
      }
    }
    else if (role === 'HOSPITAL_ADMIN') {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { firstName: true, lastName: true }
      });
      if (user) {
        payload.firstName = user.firstName;
        payload.lastName = user.lastName;
      }
    }
    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.configService.get('JWT_SECRET'),
        expiresIn: this.configService.get('JWT_EXPIRATION'),
      }),
      // Unique per rotation, so a replayed older token can never equal the current one.
      this.jwtService.signAsync({ ...payload, jti: randomUUID() }, {
        secret: this.configService.get('JWT_REFRESH_SECRET'),
        expiresIn: this.configService.get('JWT_REFRESH_EXPIRATION'),
      }),
    ]);

    return { accessToken, refreshToken };
  }

  private async updateRefreshToken(userId: string, refreshToken: string) {
    const decoded = this.jwtService.decode(refreshToken) as {
      sid?: string;
      exp?: number;
    } | null;
    if (!decoded?.sid) return;
    const refreshHash = hashRefreshToken(refreshToken);
    const now = new Date();
    const expiresAt = decoded.exp
      ? new Date(decoded.exp * 1000)
      : new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    await this.prisma.authSession.upsert({
      where: { id: decoded.sid },
      create: { id: decoded.sid, userId, refreshHash, expiresAt, lastUsedAt: now },
      update: { refreshHash, expiresAt, lastUsedAt: now },
    });
    await this.pruneSessions(userId, now);
  }

  /** Keeps the table bounded: drops expired rows and all but the newest MAX_SESSIONS_PER_USER. */
  private async pruneSessions(userId: string, now: Date) {
    await this.prisma.authSession.deleteMany({
      where: { userId, expiresAt: { lt: now } },
    });
    const keep = await this.prisma.authSession.findMany({
      where: { userId },
      orderBy: { lastUsedAt: 'desc' },
      take: MAX_SESSIONS_PER_USER,
      select: { id: true },
    });
    if (keep.length === MAX_SESSIONS_PER_USER) {
      await this.prisma.authSession.deleteMany({
        where: { userId, id: { notIn: keep.map((k) => k.id) } },
      });
    }
  }
}
