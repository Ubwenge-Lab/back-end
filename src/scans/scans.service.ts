import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  IDEMPOTENCY_KEY_MISMATCH_MESSAGE,
  IDEMPOTENCY_WINDOW_MS,
  fingerprintBody,
  isClaimExpired,
  isIdempotencyKeyConflict,
  sha256Hex,
} from '../common/idempotency/idempotency.util';
import { PrismaService } from '../prisma/prisma.service';
import { PrescriptionsService } from '../prescriptions/prescriptions.service';
import { ScanStorageService } from './scan-storage.service';
import {
  SCAN_MAX_BYTES,
  SCAN_URL_TTL_SECONDS,
  buildScanKey,
  detectScanMime,
} from './scan.util';
import { reportSilentFailure } from '../observability/silent-failure';

type Caller = { sub: string; role: string };
type UploadedBuf = { buffer: Buffer; size: number };

const SCAN_SELECT = {
  id: true,
  patientId: true,
  prescriptionId: true,
  mimeType: true,
  sizeBytes: true,
  createdAt: true,
} as const;

@Injectable()
export class ScansService {
  private readonly logger = new Logger(ScansService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ScanStorageService,
    private readonly prescriptions: PrescriptionsService,
  ) {}

  private async patientIdForUser(userId: string): Promise<string | null> {
    const p = await this.prisma.patient.findUnique({
      where: { userId },
      select: { id: true },
    });
    return p?.id ?? null;
  }

  /**
   * Patients upload their own scans. Staff (counter / hospital) may upload only against
   * a prescription they can already read, which pins the scan to that prescription's
   * patient and tenant; there is no free choice of patient.
   */
  async upload(
    caller: Caller,
    file: UploadedBuf | undefined,
    prescriptionId?: string,
    idempotencyKey?: string,
  ) {
    // Checked first so an unconfigured server answers 503 whatever the payload.
    if (!this.storage.isConfigured()) {
      throw new ServiceUnavailableException(
        'Scan storage is not configured on this server',
      );
    }
    if (!file?.buffer?.length) throw new BadRequestException('No file uploaded');
    if (file.buffer.length > SCAN_MAX_BYTES) {
      throw new BadRequestException('File is larger than 8 MB');
    }
    const mime = detectScanMime(file.buffer);
    if (!mime) {
      throw new BadRequestException(
        'Unsupported file. Upload a PDF, JPEG, PNG or WebP',
      );
    }

    let patientId: string;
    if (caller.role === 'PATIENT') {
      const own = await this.patientIdForUser(caller.sub);
      if (!own) throw new ForbiddenException('No patient profile for this user');
      patientId = own;
      if (prescriptionId) {
        const rx = await this.prescriptions.findById(prescriptionId);
        if (rx.patientId !== own) {
          throw new ForbiddenException('This prescription is not yours');
        }
      }
    } else {
      if (!prescriptionId) {
        throw new BadRequestException(
          'prescriptionId is required when uploading on behalf of a patient',
        );
      }
      const rx = await this.prescriptions.findByIdForCaller(prescriptionId, caller);
      patientId = rx.patientId;
    }

    const sha256 = sha256Hex(file.buffer);
    if (!idempotencyKey) {
      return this.storeScan(caller, file.buffer, mime, patientId, prescriptionId, sha256);
    }

    // "Same body" for a multipart upload = same file content hash + same declared
    // metadata (prescriptionId). File name and client-declared mimetype are ignored.
    const requestHash = fingerprintBody({
      sha256,
      prescriptionId: prescriptionId?.toLowerCase() ?? null,
    });
    const original = await this.replayScan(caller.sub, idempotencyKey, requestHash);
    if (original) return original;
    try {
      return await this.storeScan(caller, file.buffer, mime, patientId, prescriptionId, sha256, {
        key: idempotencyKey,
        requestHash,
      });
    } catch (e) {
      // A parallel twin with the same key committed first: return its scan.
      if (isIdempotencyKeyConflict(e, 'scan_idempotency_keys')) {
        const twin = await this.replayScan(caller.sub, idempotencyKey, requestHash);
        if (twin) return twin;
      }
      throw e;
    }
  }

  /** Original scan for a live claim, 422 if the upload differs, null if there is no live claim. */
  private async replayScan(userId: string, key: string, requestHash: string) {
    const claim = await this.prisma.scanIdempotencyKey.findUnique({
      where: { userId_key: { userId, key } },
    });
    if (!claim || isClaimExpired(claim.createdAt)) return null;
    if (claim.requestHash !== requestHash) {
      throw new UnprocessableEntityException(IDEMPOTENCY_KEY_MISMATCH_MESSAGE);
    }
    if (!claim.scanId) return null;
    const scan = await this.prisma.prescriptionScan.findFirst({
      where: { id: claim.scanId, deletedAt: null },
      select: SCAN_SELECT,
    });
    if (!scan) {
      // The patient deleted the original on purpose: release the claim so the key
      // can store a fresh scan instead of returning a record that no longer exists.
      await this.prisma.scanIdempotencyKey.deleteMany({ where: { id: claim.id } });
      return null;
    }
    return scan;
  }

  private async storeScan(
    caller: Caller,
    buffer: Buffer,
    mime: string,
    patientId: string,
    prescriptionId: string | undefined,
    sha256: string,
    claim?: { key: string; requestHash: string },
  ) {
    const objectKey = buildScanKey(patientId);
    const data = {
      patientId,
      prescriptionId: prescriptionId ?? null,
      uploadedByUserId: caller.sub,
      objectKey,
      mimeType: mime,
      sizeBytes: buffer.length,
      sha256,
    };
    if (!claim) {
      await this.storage.put(objectKey, buffer, mime);
      try {
        return await this.prisma.prescriptionScan.create({ data, select: SCAN_SELECT });
      } catch (err) {
        await this.storage.remove(objectKey).catch(() => undefined);
        throw err;
      }
    }

    let stored = false;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // Claim first, store second: a parallel twin blocks on the unique index
          // until we commit (then gets P2002 and replays) or roll back, so only the
          // winner ever writes an object.
          await tx.scanIdempotencyKey.deleteMany({
            where: {
              userId: caller.sub,
              key: claim.key,
              createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_WINDOW_MS) },
            },
          });
          await tx.scanIdempotencyKey.create({
            data: { userId: caller.sub, key: claim.key, requestHash: claim.requestHash },
          });
          await this.storage.put(objectKey, buffer, mime);
          stored = true;
          const scan = await tx.prescriptionScan.create({ data, select: SCAN_SELECT });
          await tx.scanIdempotencyKey.update({
            where: { userId_key: { userId: caller.sub, key: claim.key } },
            data: { scanId: scan.id },
          });
          return scan;
        },
        { timeout: 30000 },
      );
    } catch (err) {
      if (stored) await this.storage.remove(objectKey).catch(() => undefined);
      throw err;
    }
  }

  async listMine(userId: string) {
    const patientId = await this.patientIdForUser(userId);
    if (!patientId) return [];
    return this.prisma.prescriptionScan.findMany({
      where: { patientId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: SCAN_SELECT,
    });
  }

  /** Scans of a prescription the caller may read (same rule as GET /prescriptions/:id). */
  async listForPrescription(prescriptionId: string, caller: Caller) {
    await this.prescriptions.findByIdForCaller(prescriptionId, caller);
    return this.prisma.prescriptionScan.findMany({
      where: { prescriptionId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: SCAN_SELECT,
    });
  }

  async linkToPrescription(scanId: string, prescriptionId: string, caller: Caller) {
    const scan = await this.ownedScan(scanId, caller.sub);
    const rx = await this.prescriptions.findById(prescriptionId);
    if (rx.patientId !== scan.patientId) {
      throw new ForbiddenException('This prescription is not yours');
    }
    return this.prisma.prescriptionScan.update({
      where: { id: scan.id },
      data: { prescriptionId },
      select: SCAN_SELECT,
    });
  }

  async signedUrl(scanId: string, caller: Caller) {
    const scan = await this.prisma.prescriptionScan.findFirst({
      where: { id: scanId, deletedAt: null },
      include: { patient: { select: { userId: true } } },
    });
    if (!scan) throw new NotFoundException('Scan not found');
    if (!(await this.canRead(scan, caller))) {
      throw new ForbiddenException('You do not have access to this scan');
    }
    const url = await this.storage.signedGetUrl(scan.objectKey, scan.mimeType);
    return {
      url,
      mimeType: scan.mimeType,
      expiresInSeconds: SCAN_URL_TTL_SECONDS,
    };
  }

  /** Owner patient, the uploader, or anyone who can read the linked prescription. */
  async canRead(
    scan: {
      prescriptionId: string | null;
      uploadedByUserId: string | null;
      patient: { userId: string };
    },
    caller: Caller,
  ): Promise<boolean> {
    if (scan.patient.userId === caller.sub) return true;
    if (scan.uploadedByUserId && scan.uploadedByUserId === caller.sub) return true;
    if (!scan.prescriptionId) return false;
    try {
      await this.prescriptions.findByIdForCaller(scan.prescriptionId, caller);
      return true;
    } catch (err) {
      if (err instanceof ForbiddenException || err instanceof NotFoundException) {
        return false;
      }
      throw err;
    }
  }

  async remove(scanId: string, caller: Caller) {
    const scan = await this.ownedScan(scanId, caller.sub);
    await this.prisma.prescriptionScan.update({
      where: { id: scan.id },
      data: { deletedAt: new Date() },
    });
    try {
      await this.storage.remove(scan.objectKey);
    } catch (e) {
      reportSilentFailure('storage', 'scan-remove', e);
      this.logger.warn(`Scan ${scan.id} soft-deleted but object removal failed`);
    }
    return { message: 'Scan deleted' };
  }

  private async ownedScan(scanId: string, userId: string) {
    const scan = await this.prisma.prescriptionScan.findFirst({
      where: { id: scanId, deletedAt: null },
      include: { patient: { select: { userId: true } } },
    });
    if (!scan) throw new NotFoundException('Scan not found');
    if (scan.patient.userId !== userId) {
      throw new ForbiddenException('Only the patient who owns a scan can do this');
    }
    return scan;
  }
}
