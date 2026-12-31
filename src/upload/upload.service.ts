// backend/src/upload/upload.service.ts

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { declaredMatches, sniffFileType } from '../common/file-sniff';
import { PrismaService } from '../prisma/prisma.service';
import {
  LEGACY_DOCUMENT_COLUMNS,
  keyColumnFor,
} from '../common/legacy-documents/legacy-document-columns';
import { getLegacyDocumentStorage } from '../common/legacy-documents/legacy-document-store';
import {
  UploadPurpose,
  isDocRef,
  makeDocRef,
  putUpload,
  uploadStorageEnabled,
  verifyDocRef,
} from '../common/legacy-documents/document-ref';
import { reportSilentFailure } from '../observability/silent-failure';

/** Lifetime of the signed read URL handed back with an upload. */
export const UPLOAD_PREVIEW_TTL_SECONDS = 300;

type MulterFile = {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
};

export interface UploadResult {
  url: string; // data URI — store directly in DB
  fileName: string; // original file name
  fileType: string; // MIME type
  sizeKb: number; // file size in KB for logging
  // Additive, present when the bytes went to document storage:
  storage?: 'object' | 'inline';
  storageKey?: string;
  /** Same value as `url`: send it wherever a data URI used to go. */
  ref?: string;
  contentType?: string;
  size?: number;
  /** Short-lived signed GET URL for showing the file right after upload. Never store it. */
  previewUrl?: string;
  previewExpiresAt?: string;
}

export interface UploadOptions {
  userId?: string;
  /** Client asked for the old inline data-URI response. */
  legacy?: boolean;
}

@Injectable()
export class UploadService {
  private readonly logger = new Logger(UploadService.name);

  constructor(@Optional() private readonly prisma?: PrismaService) {}

  /**
   * Storage configured: write the object, answer with a reference (in `url`, so clients that
   * forward it keep working) plus key/type/size and a short-lived signed preview URL.
   * Not configured (or UPLOAD_STORAGE_DISABLED=1, or `legacy` requested): the old data URI.
   */
  private async finish(
    file: MulterFile,
    type: string,
    purpose: UploadPurpose,
    opts: UploadOptions,
  ): Promise<UploadResult> {
    const base = {
      fileName: file.originalname,
      fileType: file.mimetype,
      sizeKb: Math.round(file.size / 1024),
    };
    if (opts.legacy || !opts.userId || !uploadStorageEnabled()) {
      return { url: this.toDataUri(file, type), ...base, storage: 'inline' };
    }
    let key: string;
    try {
      key = await putUpload(purpose, file.buffer, type);
    } catch {
      this.logger.warn('document storage write failed');
      throw new ServiceUnavailableException('Document storage is temporarily unavailable');
    }
    const ref = makeDocRef(opts.userId, key);
    const out: UploadResult = {
      url: ref,
      ref,
      ...base,
      storage: 'object',
      storageKey: key,
      contentType: type,
      size: file.size,
    };
    Object.assign(out, await this.preview(key, type));
    return out;
  }

  private async preview(key: string, contentType?: string) {
    try {
      const s = await getLegacyDocumentStorage().getSignedUrl(key, {
        ttlSeconds: UPLOAD_PREVIEW_TTL_SECONDS,
        contentType,
      });
      return { previewUrl: s.url, previewExpiresAt: s.expiresAt.toISOString() };
    } catch {
      return {};
    }
  }

  /** A fresh signed read URL for a reference this user uploaded. */
  async previewFor(ref: string, userId: string) {
    const key = verifyDocRef(ref, userId);
    const s = getLegacyDocumentStorage();
    if (!s.isConfigured()) throw new ServiceUnavailableException('Document storage is not available');
    if (!(await s.exists(key))) throw new NotFoundException('Document not found');
    const p = await this.preview(key);
    if (!('previewUrl' in p)) throw new ServiceUnavailableException('Document storage is temporarily unavailable');
    return { storageKey: key, ...p };
  }

  // ========================================
  // CORE: FILE → BASE64 DATA URI
  // ========================================

  /** The type in the URI is the one the bytes prove (see validate), never the client's claim. */
  private toDataUri(file: MulterFile, type: string = file.mimetype): string {
    const base64 = file.buffer.toString('base64');
    return `data:${type};base64,${base64}`;
  }

  // ========================================
  // SHARED VALIDATION
  // ========================================

  private validate(
    file: MulterFile,
    allowedTypes: string[],
    maxSizeMb: number,
    opts: { allowDicom?: boolean } = {},
  ): string {
    if (!file) {
      throw new BadRequestException('No file provided');
    }
    if (!allowedTypes.includes(file.mimetype)) {
      throw new BadRequestException(
        `Invalid file type "${file.mimetype}". Allowed: ${allowedTypes.join(', ')}`,
      );
    }
    const maxBytes = maxSizeMb * 1024 * 1024;
    if (file.size > maxBytes) {
      throw new BadRequestException(
        `File size (${(file.size / 1024 / 1024).toFixed(1)}MB) exceeds ${maxSizeMb}MB limit`,
      );
    }
    // Magic numbers decide: a renamed executable or HTML page is refused whatever it claims.
    const sniffed = sniffFileType(file.buffer, opts);
    if (!sniffed || !declaredMatches(file.mimetype, sniffed)) {
      throw new BadRequestException(
        'The file content does not match an allowed type (PDF, JPEG, PNG or WebP)',
      );
    }
    return sniffed;
  }

  // ========================================
  // UPLOAD LICENSE (branch / pharmacy)
  // PDF + images, up to 10MB
  // ========================================

  async uploadLicense(file: MulterFile, opts: UploadOptions = {}): Promise<UploadResult> {
    const type = this.validate(
      file,
      ['image/jpeg', 'image/jpg', 'image/png', 'application/pdf'],
      10,
    );
    return this.finish(file, type, 'license', opts);
  }

  // ========================================
  // UPLOAD PRESCRIPTION (patient checkout)
  // PDF + images, up to 10MB
  // ========================================

  async uploadPrescription(file: MulterFile, opts: UploadOptions = {}): Promise<UploadResult> {
    const type = this.validate(
      file,
      ['image/jpeg', 'image/jpg', 'image/png', 'application/pdf'],
      10,
    );
    return this.finish(file, type, 'prescription', opts);
  }

  // ========================================
  // UPLOAD MEDICATION IMAGE (inventory)
  // Images only, up to 5MB
  // ========================================

  async uploadMedicationImage(file: MulterFile): Promise<UploadResult> {
    const type = this.validate(
      file,
      ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'],
      5,
    );
    return {
      url: this.toDataUri(file, type),
      fileName: file.originalname,
      fileType: file.mimetype,
      sizeKb: Math.round(file.size / 1024),
    };
  }

  // ========================================
  // UPLOAD DIAGNOSTIC RESULT (laboratory / radiology)
  // PDF + DICOM + images, up to 20MB
  // ========================================

  async uploadDiagnosticResult(file: MulterFile, opts: UploadOptions = {}): Promise<UploadResult> {
    const type = this.validate(
      file,
      [
        'image/jpeg',
        'image/jpg',
        'image/png',
        'application/pdf',
        'application/dicom',
        'application/octet-stream',
        'image/x-dicom',
      ],
      20,
      { allowDicom: true },
    );
    return this.finish(file, type, 'diagnostic-result', opts);
  }

  /**
   * Removes an object this user uploaded and that no record points at yet. A reference that is
   * already attached to a record is left alone (change or clear the record instead); anything
   * else is the old no-op.
   */
  async deleteFile(fileUrl: string | undefined, userId?: string): Promise<{ deleted: boolean }> {
    if (!fileUrl || !isDocRef(fileUrl)) return { deleted: false };
    const key = verifyDocRef(fileUrl, userId);
    if (await this.isAttached(key)) {
      throw new BadRequestException('This document is attached to a record');
    }
    const s = getLegacyDocumentStorage();
    if (!s.isConfigured()) return { deleted: false };
    await s.delete(key).catch((e) => reportSilentFailure('storage', 'upload-delete', e));
    return { deleted: true };
  }

  private async isAttached(key: string): Promise<boolean> {
    if (!this.prisma) return true; // cannot prove it is free: refuse to delete
    for (const c of LEGACY_DOCUMENT_COLUMNS) {
      const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
        `SELECT 1 FROM "${c.table}" WHERE "${keyColumnFor(c.column)}" = $1 LIMIT 1`,
        key,
      );
      if (rows.length > 0) return true;
    }
    return false;
  }
}
