import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import {
  CONSENT_CODE_LENGTH,
  CONSENT_CODE_TTL_MS,
  CONSENT_GRANT_TTL_MS,
  CONSENT_MAX_ATTEMPTS,
  CONSENT_MAX_PER_PATIENT,
  CONSENT_MAX_PER_PATIENT_HOSPITAL,
  CONSENT_MAX_PER_STAFF,
  CONSENT_MAX_SENDS,
  CONSENT_RATE_WINDOW_MS,
  CONSENT_RESEND_COOLDOWN_MS,
  CONSENT_SENT_MESSAGE,
} from './patient-consent.constants';

export interface ConsentCaller {
  userId: string;
  role: string;
  email?: string;
  ip?: string;
  userAgent?: string;
}

/** Error with a stable machine-readable `code` (see docs/CONSENT.md). */
function fail(
  status: HttpStatus,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): HttpException {
  return new HttpException({ statusCode: status, code, message, ...extra }, status);
}

@Injectable()
export class PatientConsentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
  ) {}

  /** Test seam for the clock. */
  clock: () => Date = () => new Date();

  // ---- hashing -------------------------------------------------------------------------

  private key(): string {
    const k =
      this.config.get<string>('CONSENT_HMAC_KEY')?.trim() ||
      this.config.get<string>('JWT_SECRET')?.trim();
    if (!k) throw new Error('consent hashing key is not configured');
    return k;
  }

  private mac(purpose: string, value: string): string {
    return createHmac('sha256', this.key()).update(`${purpose}:${value}`).digest('hex');
  }

  hashCode(challengeId: string, code: string): string {
    return this.mac('consent-code', `${challengeId}:${code}`);
  }

  hashGrant(token: string): string {
    return this.mac('consent-grant', token);
  }

  private eq(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  }

  private newCode(): string {
    return String(randomInt(0, 10 ** CONSENT_CODE_LENGTH)).padStart(CONSENT_CODE_LENGTH, '0');
  }

  // ---- request / resend ----------------------------------------------------------------

  /**
   * Staff ask for consent. Creates a challenge (or re-sends the open one after the cooldown)
   * and delivers the code to the PATIENT only. The answer never contains the code and does not
   * say whether delivery worked.
   */
  async request(hospitalId: string, patientId: string, caller: ConsentCaller) {
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
      select: { id: true, userId: true },
    });
    if (!patient) {
      throw fail(HttpStatus.NOT_FOUND, 'CONSENT_PATIENT_NOT_FOUND', 'Patient not found');
    }
    const hospital = await this.prisma.hospital.findUnique({
      where: { id: hospitalId },
      select: { name: true },
    });
    if (!hospital) throw new NotFoundException('Hospital not found');

    const now = this.clock();
    const open = await this.prisma.patientLinkConsent.findFirst({
      where: {
        patientId,
        hospitalId,
        requestedByUserId: caller.userId,
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });

    const code = this.newCode();
    let challengeId: string;
    let expiresAt: Date;
    let sendCount: number;

    if (open) {
      const sinceLast = now.getTime() - open.lastSentAt.getTime();
      if (sinceLast < CONSENT_RESEND_COOLDOWN_MS) {
        await this.recordFailure(caller, open.id, hospitalId, patientId, 'RESEND_COOLDOWN');
        throw fail(
          HttpStatus.TOO_MANY_REQUESTS,
          'CONSENT_RESEND_COOLDOWN',
          'Please wait before asking for another code.',
          { retryAfterSeconds: Math.ceil((CONSENT_RESEND_COOLDOWN_MS - sinceLast) / 1000) },
        );
      }
      if (open.sendCount >= CONSENT_MAX_SENDS) {
        await this.recordFailure(caller, open.id, hospitalId, patientId, 'SEND_LIMIT');
        throw fail(
          HttpStatus.TOO_MANY_REQUESTS,
          'CONSENT_SEND_LIMIT',
          'The code was already sent the maximum number of times. Wait for it to expire and start again.',
          { retryAfterSeconds: Math.max(1, Math.ceil((open.expiresAt.getTime() - now.getTime()) / 1000)) },
        );
      }
      expiresAt = new Date(now.getTime() + CONSENT_CODE_TTL_MS);
      // Atomic: two concurrent resends cannot both pass the cooldown.
      const res = await this.prisma.patientLinkConsent.updateMany({
        where: {
          id: open.id,
          status: 'PENDING',
          lastSentAt: open.lastSentAt,
          sendCount: open.sendCount,
        },
        data: {
          codeHash: this.hashCode(open.id, code),
          lastSentAt: now,
          expiresAt,
          sendCount: { increment: 1 },
        },
      });
      if (res.count !== 1) {
        throw fail(
          HttpStatus.TOO_MANY_REQUESTS,
          'CONSENT_RESEND_COOLDOWN',
          'Please wait before asking for another code.',
          { retryAfterSeconds: Math.ceil(CONSENT_RESEND_COOLDOWN_MS / 1000) },
        );
      }
      challengeId = open.id;
      sendCount = open.sendCount + 1;
    } else {
      await this.enforceRateLimits(hospitalId, patientId, caller, now);
      challengeId = randomUUID();
      expiresAt = new Date(now.getTime() + CONSENT_CODE_TTL_MS);
      await this.prisma.patientLinkConsent.create({
        data: {
          id: challengeId,
          patientId,
          hospitalId,
          requestedByUserId: caller.userId,
          codeHash: this.hashCode(challengeId, code),
          createdAt: now,
          lastSentAt: now,
          expiresAt,
        },
      });
      sendCount = 1;
    }

    await this.audit.log({
      actorId: caller.userId,
      actorRole: caller.role,
      actorEmail: caller.email,
      action: 'PATIENT_CONSENT_REQUESTED',
      targetType: 'PATIENT_CONSENT',
      targetId: challengeId,
      ip: caller.ip,
      userAgent: caller.userAgent,
      metadata: { hospitalId, patientId, sendCount },
    });

    await this.deliver(patient.userId, hospital.name, challengeId, code, expiresAt);

    return {
      challengeId,
      expiresAt: expiresAt.toISOString(),
      resendAvailableAt: new Date(now.getTime() + CONSENT_RESEND_COOLDOWN_MS).toISOString(),
      maxAttempts: CONSENT_MAX_ATTEMPTS,
      message: CONSENT_SENT_MESSAGE,
    };
  }

  private async enforceRateLimits(
    hospitalId: string,
    patientId: string,
    caller: ConsentCaller,
    now: Date,
  ) {
    const since = new Date(now.getTime() - CONSENT_RATE_WINDOW_MS);
    const [perPatient, perPair, perStaff] = await Promise.all([
      this.prisma.patientLinkConsent.count({ where: { patientId, createdAt: { gte: since } } }),
      this.prisma.patientLinkConsent.count({
        where: { patientId, hospitalId, createdAt: { gte: since } },
      }),
      this.prisma.patientLinkConsent.count({
        where: { requestedByUserId: caller.userId, createdAt: { gte: since } },
      }),
    ]);
    let reason: string | null = null;
    if (perPatient >= CONSENT_MAX_PER_PATIENT) reason = 'PATIENT_RATE_LIMIT';
    else if (perPair >= CONSENT_MAX_PER_PATIENT_HOSPITAL) reason = 'HOSPITAL_PATIENT_RATE_LIMIT';
    else if (perStaff >= CONSENT_MAX_PER_STAFF) reason = 'STAFF_RATE_LIMIT';
    if (reason) {
      await this.recordFailure(caller, undefined, hospitalId, patientId, reason);
      // Same public answer whichever limit was hit.
      throw fail(
        HttpStatus.TOO_MANY_REQUESTS,
        'CONSENT_RATE_LIMITED',
        'Too many consent requests. Try again later.',
        { retryAfterSeconds: Math.ceil(CONSENT_RATE_WINDOW_MS / 1000) },
      );
    }
  }

  /** Best effort, never throws: delivery problems are invisible to staff by design. */
  private async deliver(
    patientUserId: string,
    hospitalName: string,
    challengeId: string,
    code: string,
    expiresAt: Date,
  ) {
    await Promise.allSettled([
      this.notifications.create({
        userId: patientUserId,
        type: 'PATIENT_CONSENT_REQUEST',
        title: 'A hospital asks to register you',
        message: `${hospitalName} asked to add you as a patient. Your one-time code was sent to you; share it only if you are at the hospital.`,
        // Structured so clients do not have to parse the message text.
        data: { hospitalName },
      }),
      Promise.resolve(
        this.notifications.pushTransient(patientUserId, 'patientConsentCode', {
          challengeId,
          code,
          hospitalName,
          expiresAt: expiresAt.toISOString(),
        }),
      ),
      (async () => {
        const user = await this.prisma.user.findUnique({
          where: { id: patientUserId },
          select: { email: true },
        });
        if (user?.email) {
          await this.email.sendPatientConsentCode(user.email, {
            code,
            hospitalName,
            ttlMinutes: CONSENT_CODE_TTL_MS / 60000,
          });
        }
      })(),
    ]);
  }

  // ---- verify --------------------------------------------------------------------------

  /** Staff submit the code the patient read out. On success returns a one-time grant token. */
  async verify(hospitalId: string, challengeId: string, code: string, caller: ConsentCaller) {
    const now = this.clock();
    const row = await this.prisma.patientLinkConsent.findFirst({
      where: { id: challengeId, hospitalId, requestedByUserId: caller.userId },
    });
    if (!row) throw fail(HttpStatus.NOT_FOUND, 'CONSENT_NOT_FOUND', 'Consent request not found');
    this.assertOpen(row, now);

    // Count the attempt FIRST and atomically, so parallel guesses cannot exceed the cap.
    const bumped = await this.prisma.patientLinkConsent.updateMany({
      where: {
        id: row.id,
        status: 'PENDING',
        attempts: { lt: CONSENT_MAX_ATTEMPTS },
        expiresAt: { gt: now },
      },
      data: { attempts: { increment: 1 } },
    });
    if (bumped.count !== 1) {
      const again = await this.prisma.patientLinkConsent.findUnique({ where: { id: row.id } });
      if (!again) throw fail(HttpStatus.NOT_FOUND, 'CONSENT_NOT_FOUND', 'Consent request not found');
      this.assertOpen(again, now);
      throw this.locked();
    }
    const cur = await this.prisma.patientLinkConsent.findUnique({ where: { id: row.id } });
    if (!cur) throw fail(HttpStatus.NOT_FOUND, 'CONSENT_NOT_FOUND', 'Consent request not found');

    const submitted = (code ?? '').trim();
    const match = this.eq(this.hashCode(cur.id, submitted), cur.codeHash);

    if (!match) {
      const remaining = Math.max(0, CONSENT_MAX_ATTEMPTS - cur.attempts);
      if (remaining === 0) {
        await this.prisma.patientLinkConsent.updateMany({
          where: { id: cur.id, status: 'PENDING' },
          data: { status: 'LOCKED' },
        });
      }
      await this.recordFailure(
        caller,
        cur.id,
        hospitalId,
        cur.patientId,
        remaining === 0 ? 'LOCKED' : 'WRONG_CODE',
        { attempts: cur.attempts },
      );
      if (remaining === 0) throw this.locked();
      throw fail(HttpStatus.BAD_REQUEST, 'CONSENT_CODE_INVALID', 'The code is not correct.', {
        attemptsRemaining: remaining,
      });
    }

    const token = randomBytes(32).toString('base64url');
    const grantExpiresAt = new Date(now.getTime() + CONSENT_GRANT_TTL_MS);
    // Single use: only one concurrent correct submission wins the PENDING -> GRANTED switch.
    const won = await this.prisma.patientLinkConsent.updateMany({
      where: { id: cur.id, status: 'PENDING', codeHash: cur.codeHash },
      data: {
        status: 'GRANTED',
        grantTokenHash: this.hashGrant(token),
        grantedAt: now,
        grantExpiresAt,
      },
    });
    if (won.count !== 1) {
      throw fail(
        HttpStatus.CONFLICT,
        'CONSENT_ALREADY_USED',
        'This code was already used or replaced.',
      );
    }
    await this.audit.log({
      actorId: caller.userId,
      actorRole: caller.role,
      actorEmail: caller.email,
      action: 'PATIENT_CONSENT_GRANTED',
      targetType: 'PATIENT_CONSENT',
      targetId: cur.id,
      ip: caller.ip,
      userAgent: caller.userAgent,
      metadata: { hospitalId, patientId: cur.patientId, grantExpiresAt: grantExpiresAt.toISOString() },
    });
    return {
      consentToken: token,
      patientId: cur.patientId,
      grantExpiresAt: grantExpiresAt.toISOString(),
    };
  }

  private locked() {
    return fail(
      HttpStatus.FORBIDDEN,
      'CONSENT_LOCKED',
      'Too many wrong codes. Start a new consent request.',
    );
  }

  private assertOpen(
    row: { status: string; expiresAt: Date; attempts: number },
    now: Date,
  ) {
    if (row.status === 'LOCKED') throw this.locked();
    if (row.status === 'GRANTED' || row.status === 'CONSUMED') {
      throw fail(
        HttpStatus.CONFLICT,
        'CONSENT_ALREADY_USED',
        'This code was already used.',
      );
    }
    if (row.expiresAt.getTime() <= now.getTime()) {
      throw fail(
        HttpStatus.GONE,
        'CONSENT_EXPIRED',
        'The code has expired. Ask for a new one.',
      );
    }
    if (row.attempts >= CONSENT_MAX_ATTEMPTS) throw this.locked();
  }

  // ---- consume (used by the registration endpoint) -------------------------------------

  /**
   * Spend a grant token inside the caller's transaction (`tx`), so a failed registration leaves
   * the grant usable. Throws 403 CONSENT_REQUIRED unless the token is valid for exactly this
   * patient, hospital and staff user, unexpired and unused.
   */
  async consumeGrant(
    tx: Pick<PrismaService, 'patientLinkConsent'>,
    params: { token?: string | null; patientId: string; hospitalId: string; userId: string },
  ): Promise<string> {
    const token = (params.token ?? '').trim();
    if (!token || token.length > 200) throw this.required();
    const now = this.clock();
    const hash = this.hashGrant(token);
    const row = await tx.patientLinkConsent.findFirst({
      where: {
        grantTokenHash: hash,
        patientId: params.patientId,
        hospitalId: params.hospitalId,
        requestedByUserId: params.userId,
        status: 'GRANTED',
        grantExpiresAt: { gt: now },
      },
      select: { id: true },
    });
    if (!row) throw this.required();
    const res = await tx.patientLinkConsent.updateMany({
      where: { id: row.id, status: 'GRANTED', grantTokenHash: hash },
      data: { status: 'CONSUMED', consumedAt: now },
    });
    if (res.count !== 1) throw this.required();
    return row.id;
  }

  required() {
    return fail(
      HttpStatus.FORBIDDEN,
      'CONSENT_REQUIRED',
      'The patient must give a one-time code before they can be registered here.',
    );
  }

  private async recordFailure(
    caller: ConsentCaller,
    challengeId: string | undefined,
    hospitalId: string,
    patientId: string,
    reason: string,
    extra: Record<string, unknown> = {},
  ) {
    await this.audit.log({
      actorId: caller.userId,
      actorRole: caller.role,
      actorEmail: caller.email,
      action: 'PATIENT_CONSENT_FAILED',
      targetType: 'PATIENT_CONSENT',
      targetId: challengeId,
      outcome: 'FAILURE',
      ip: caller.ip,
      userAgent: caller.userAgent,
      metadata: { hospitalId, patientId, reason, ...extra },
    });
  }

  /** Audit the registration that spent a grant (no code, no token). */
  async auditConsumed(caller: ConsentCaller, challengeId: string, hospitalId: string, patientId: string) {
    await this.audit.log({
      actorId: caller.userId,
      actorRole: caller.role,
      actorEmail: caller.email,
      action: 'PATIENT_CONSENT_GRANTED',
      targetType: 'PATIENT_CONSENT',
      targetId: challengeId,
      ip: caller.ip,
      userAgent: caller.userAgent,
      metadata: { hospitalId, patientId, stage: 'USED_FOR_REGISTRATION' },
    });
  }
}
