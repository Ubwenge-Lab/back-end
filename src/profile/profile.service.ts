import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { randomInt } from 'crypto';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  SUPPORTED_COUNTRIES,
  SUPPORTED_LOCALES,
  UpdateProfileDto,
} from './dto/update-profile.dto';
import { RequestContactCodeDto } from './dto/request-contact-code.dto';
import { VerifyContactChangeDto } from './dto/verify-contact-change.dto';
import { resolveAppEnv } from '../config/env.validation';

const CODE_TTL_MS = 15 * 60 * 1000;

@Injectable()
export class ProfileService {
  private readonly logger = new Logger(ProfileService.name);

  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationsService,
  ) {}

  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        role: true,
        country: true,
        locale: true,
        isVerified: true,
        createdAt: true,
        // Patients keep their name on the Patient row; User.firstName/lastName are null for them.
        patient: { select: { firstName: true, lastName: true } },
      },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    const { patient, ...rest } = user;
    return {
      ...rest,
      firstName: rest.firstName ?? patient?.firstName ?? null,
      lastName: rest.lastName ?? patient?.lastName ?? null,
      // Mobile contract: avatarUrl optional — null until avatars exist.
      avatarUrl: null,
    };
  }

  async updateMe(userId: string, dto: UpdateProfileDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new BadRequestException('User not found');
    }

    // Service-level whitelist (defence in depth — DTO already validates).
    if (dto.country !== undefined && !SUPPORTED_COUNTRIES.includes(dto.country)) {
      throw new BadRequestException(
        `country must be one of: ${SUPPORTED_COUNTRIES.join(', ')}`,
      );
    }
    if (dto.locale !== undefined && !SUPPORTED_LOCALES.includes(dto.locale)) {
      throw new BadRequestException(
        `locale must be one of: ${SUPPORTED_LOCALES.join(', ')}`,
      );
    }

    return this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(dto.firstName !== undefined && { firstName: dto.firstName }),
        ...(dto.lastName !== undefined && { lastName: dto.lastName }),
        ...(dto.country !== undefined && { country: dto.country }),
        ...(dto.locale !== undefined && { locale: dto.locale }),
      },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        role: true,
        country: true,
        locale: true,
        isVerified: true,
        createdAt: true,
      },
    });
  }

  /** Step 1 of a contact change: issue a code bound to the NEW contact. */
  async requestContactCode(userId: string, dto: RequestContactCodeDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new BadRequestException('User not found');
    }

    const target = contactTarget(dto);
    if (!target) {
      throw new BadRequestException('Provide either email or phone');
    }

    const code = randomInt(10000, 100000).toString();
    // Separate store from the auth email-verification code, hashed, bound to the target.
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        contactChangeTarget: target,
        contactChangeCodeHash: await bcrypt.hash(code, 10),
        contactChangeExpiry: new Date(Date.now() + CODE_TTL_MS),
        contactChangeAttempts: 0,
      },
    });

    if (dto.email) {
      await this.notificationsService.sendVerificationEmail(dto.email, code);
    } else if (process.env.OTP_DEV_LOG === 'true' && this.devLogAllowed()) {
      // D7 (OTP delivery): no SMS gateway yet. Explicit dev-only opt-in; never logs contacts.
      this.logger.log(`[DEV-LOG] Contact-change code for user ${userId}: ${code}`);
    }

    return { message: 'Verification code sent', expiresInMinutes: CODE_TTL_MS / 60000 };
  }

  /** Local guard: the code is only ever logged in development/test, never staging, production or an invalid APP_ENV. */
  private devLogAllowed(): boolean {
    const appEnv = resolveAppEnv();
    return appEnv === 'development' || appEnv === 'test';
  }

  /** Step 2: verify the code (bound to the exact target) and apply the change. */
  async verifyContactChange(userId: string, dto: VerifyContactChangeDto) {
    const target = contactTarget(dto);
    if (!target) {
      throw new BadRequestException('Provide either email or phone');
    }

    // Atomically burn one attempt, only while a live code for THIS target exists.
    // Parallel guesses cannot exceed MAX_ATTEMPTS.
    const claimed = await this.prisma.user.updateMany({
      where: {
        id: userId,
        contactChangeTarget: target,
        contactChangeAttempts: { lt: MAX_ATTEMPTS },
        contactChangeExpiry: { gt: new Date() },
        contactChangeCodeHash: { not: null },
      },
      data: { contactChangeAttempts: { increment: 1 } },
    });
    if (claimed.count !== 1) {
      throw new BadRequestException(
        'Invalid or expired verification code. Please request a new one.',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { contactChangeCodeHash: true },
    });
    const ok =
      !!user?.contactChangeCodeHash &&
      (await bcrypt.compare(dto.code, user.contactChangeCodeHash));
    if (!ok) {
      throw new BadRequestException('Invalid verification code');
    }

    try {
      // Single use: only succeeds while the same hash is still stored.
      const applied = await this.prisma.user.updateMany({
        where: {
          id: userId,
          contactChangeTarget: target,
          contactChangeCodeHash: user!.contactChangeCodeHash,
        },
        data: {
          ...(dto.email !== undefined && {
            email: dto.email.trim().toLowerCase(),
            // Email is a login credential: revoke existing sessions.
            tokenVersion: { increment: 1 },
          }),
          ...(dto.phone !== undefined && { phone: dto.phone.trim() }),
          contactChangeTarget: null,
          contactChangeCodeHash: null,
          contactChangeExpiry: null,
          contactChangeAttempts: 0,
        },
      });
      if (applied.count !== 1) {
        throw new BadRequestException('Verification code already used');
      }
    } catch (error: any) {
      if (error?.code === 'P2002') {
        throw new ConflictException('Email is already in use by another account');
      }
      throw error;
    }

    const updated = await this.prisma.user.findUnique({
      where: { id: userId },
      select: PROFILE_SELECT,
    });
    return { ...updated, avatarUrl: null };
  }
}

const MAX_ATTEMPTS = 5;

/** Canonical "kind:value" the code is bound to. */
function contactTarget(dto: { email?: string; phone?: string }): string | null {
  if (dto.email) return `email:${dto.email.trim().toLowerCase()}`;
  if (dto.phone) return `phone:${dto.phone.trim()}`;
  return null;
}

const PROFILE_SELECT = {
  id: true,
  email: true,
  phone: true,
  firstName: true,
  lastName: true,
  role: true,
  country: true,
  locale: true,
  isVerified: true,
  createdAt: true,
} as const;
