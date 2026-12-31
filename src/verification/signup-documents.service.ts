import {
  BadRequestException,
  Injectable,
  Logger,
  PayloadTooLargeException,
} from '@nestjs/common';
import { VerificationDocType, VerificationSubjectType } from '@prisma/client';
import { Role } from '../common/constants/role.enum';
import { PrismaService } from '../prisma/prisma.service';
import { detectVerificationFileType, VerificationFileType } from './file-type.util';
import { maxFileBytes, OPTIONAL_SLOTS, REQUIRED_SLOTS } from './verification.config';
import { VerificationService } from './verification.service';
import { reportSilentFailure } from '../observability/silent-failure';

/**
 * Legacy sign-up document fields -> verification slots. DEPRECATED fields: clients should
 * upload slot documents after sign-up instead (docs/VERIFICATION.md, "Sign-up contract").
 *
 *  - rdbCertificate        -> RDB_CERTIFICATE (the optional, simpler certificate; it does NOT
 *                             satisfy the required RDB_FULL_REGISTRATION slot by itself)
 *  - businessRegistration  -> RDB_FULL_REGISTRATION
 *  - pharmacyLicense / hospitalLicense / branch licence -> SECTOR_LICENCE
 */
export const LEGACY_SLOT_FOR_FIELD = {
  rdbCertificate: VerificationDocType.RDB_CERTIFICATE,
  businessRegistration: VerificationDocType.RDB_FULL_REGISTRATION,
  pharmacyLicense: VerificationDocType.SECTOR_LICENCE,
  hospitalLicense: VerificationDocType.SECTOR_LICENCE,
} as const;

export type LegacyField = keyof typeof LEGACY_SLOT_FOR_FIELD;

export interface LegacyInput {
  field: LegacyField;
  value?: string | null;
}

export interface PreparedLegacyFile {
  field: LegacyField;
  docType: VerificationDocType;
  buffer: Buffer;
  contentType: VerificationFileType;
  /** The original value, kept only so a failed store can fall back to the legacy column. */
  original: string;
}

export interface PreparedLegacy {
  /** Values that stay in the legacy column (plain text, or everything when storage is off). */
  columns: Partial<Record<LegacyField, string>>;
  /** Files that will be stored through the verification module after the account exists. */
  files: PreparedLegacyFile[];
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URL_RE = /^data:([^;,]*)((?:;[^;,]*)*),/i;

/** The next-step hint returned by every sign-up (additive response field). */
export function verificationNextStep(type: VerificationSubjectType, subjectId: string) {
  return {
    required: [...REQUIRED_SLOTS[type]],
    optional: [...OPTIONAL_SLOTS[type]],
    uploadPath: `/verification/${type}/${subjectId}/documents`,
    checklistPath: '/verification/me',
  };
}

@Injectable()
export class SignupDocumentsService {
  private readonly logger = new Logger(SignupDocumentsService.name);

  constructor(
    private readonly verification: VerificationService,
    private readonly prisma: PrismaService,
  ) {}

  get storageConfigured(): boolean {
    return this.verification.storage.isConfigured();
  }

  /**
   * Splits legacy fields into "file to store" and "keep in the column". Runs BEFORE the account
   * is created so an invalid file is a clean 400/413 with no side effects. Without configured
   * storage nothing is validated or moved: today's behaviour is kept exactly.
   */
  prepare(inputs: LegacyInput[]): PreparedLegacy {
    const out: PreparedLegacy = { columns: {}, files: [] };
    const storage = this.storageConfigured;
    for (const { field, value } of inputs) {
      if (typeof value !== 'string' || value === '') continue;
      if (!storage) {
        out.columns[field] = value;
        continue;
      }
      const decoded = this.decode(value);
      if (!decoded) {
        out.columns[field] = value; // plain text such as a licence number
        continue;
      }
      out.files.push({
        field,
        docType: LEGACY_SLOT_FOR_FIELD[field],
        buffer: decoded.buffer,
        contentType: decoded.contentType,
        original: value,
      });
    }
    return out;
  }

  /**
   * Returns null when the value is not a file payload (plain text), a decoded file when it is a
   * valid PDF/JPEG/PNG/WebP within the size limit; throws 400/413 for a file payload that is
   * invalid. Only a `data:` URL is always treated as a file; raw base64 only when it decodes
   * to a supported type.
   */
  private decode(value: string): { buffer: Buffer; contentType: VerificationFileType } | null {
    const max = maxFileBytes();
    const maxEncoded = Math.ceil((max * 4) / 3) + 4;
    const m = DATA_URL_RE.exec(value);
    let payload: string;
    if (m) {
      if (!/;base64/i.test(m[2] ?? '')) return null; // not a base64 file payload: legacy text
      payload = value.slice(m[0].length);
      if (payload.length > maxEncoded) {
        throw new PayloadTooLargeException(`document is larger than ${max} bytes`);
      }
    } else {
      // Raw base64: only worth decoding when it is long enough to be a file.
      if (value.length < 64) return null;
      if (value.length > maxEncoded) {
        const head = value.slice(0, 256).replace(/\s+/g, '');
        return BASE64_RE.test(head) ? this.tooLarge(max) : null;
      }
      payload = value;
    }
    const compact = payload.replace(/\s+/g, '');
    if (!BASE64_RE.test(compact) || compact.length % 4 === 1) {
      if (m) throw new BadRequestException('document is not valid base64');
      return null;
    }
    const buffer = Buffer.from(compact, 'base64');
    if (buffer.length > max) throw new PayloadTooLargeException(`document is larger than ${max} bytes`);
    const contentType = detectVerificationFileType(buffer);
    if (!contentType) {
      if (m) {
        throw new BadRequestException(
          'unsupported file type: only PDF, JPEG, PNG and WebP files are accepted',
        );
      }
      return null; // long text that is not a supported file: keep today's behaviour
    }
    return { buffer, contentType };
  }

  private tooLarge(max: number): never {
    throw new PayloadTooLargeException(`document is larger than ${max} bytes`);
  }

  /**
   * Stores the prepared files as documents of the new subject. Never throws: a file that
   * cannot be stored falls back to the legacy column (today's behaviour) so nothing is lost.
   * Returns the document types that were stored. Never logs document content.
   */
  async store(
    user: { id: string; email: string; role: Role },
    type: VerificationSubjectType,
    subjectId: string,
    files: PreparedLegacyFile[],
    meta: { ip?: string; userAgent?: string } = {},
  ): Promise<VerificationDocType[]> {
    const stored: VerificationDocType[] = [];
    for (const f of files) {
      try {
        await this.verification.upload(
          { sub: user.id, role: user.role, email: user.email },
          type,
          subjectId,
          { buffer: f.buffer, size: f.buffer.length },
          { docType: f.docType },
          meta,
        );
        stored.push(f.docType);
      } catch (e) {
        this.logger.warn(
          `sign-up document for ${type} ${subjectId} (${f.docType}) could not be stored; keeping the legacy column (${(e as Error)?.name ?? 'error'})`,
        );
        reportSilentFailure('storage', 'signup-document', e);
        await this.fallbackToColumn(type, subjectId, f).catch((fe) => {
          this.logger.error(`sign-up document fallback failed for ${type} ${subjectId}`);
          reportSilentFailure('storage', 'signup-document-fallback', fe);
        });
      }
    }
    return stored;
  }

  private async fallbackToColumn(type: VerificationSubjectType, subjectId: string, f: PreparedLegacyFile) {
    const column = f.field === 'hospitalLicense' ? 'pharmacyLicense' : f.field;
    const model: any = type === 'HOSPITAL' ? this.prisma.hospital : type === 'BRANCH' ? this.prisma.branch : this.prisma.pharmacy;
    if (type === 'BRANCH' && column !== 'pharmacyLicense') return;
    await model.update({ where: { id: subjectId }, data: { [column]: f.original } });
  }
}
