// backend/src/upload/upload.service.ts

import { Injectable, BadRequestException } from '@nestjs/common';
import { declaredMatches, sniffFileType } from '../common/file-sniff';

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
}

@Injectable()
export class UploadService {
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

  async uploadLicense(file: MulterFile): Promise<UploadResult> {
    const type = this.validate(
      file,
      ['image/jpeg', 'image/jpg', 'image/png', 'application/pdf'],
      10,
    );
    return {
      url: this.toDataUri(file, type),
      fileName: file.originalname,
      fileType: file.mimetype,
      sizeKb: Math.round(file.size / 1024),
    };
  }

  // ========================================
  // UPLOAD PRESCRIPTION (patient checkout)
  // PDF + images, up to 10MB
  // ========================================

  async uploadPrescription(file: MulterFile): Promise<UploadResult> {
    const type = this.validate(
      file,
      ['image/jpeg', 'image/jpg', 'image/png', 'application/pdf'],
      10,
    );
    return {
      url: this.toDataUri(file, type),
      fileName: file.originalname,
      fileType: file.mimetype,
      sizeKb: Math.round(file.size / 1024),
    };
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

  async uploadDiagnosticResult(file: MulterFile): Promise<UploadResult> {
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
    return {
      url: this.toDataUri(file, type),
      fileName: file.originalname,
      fileType: file.mimetype,
      sizeKb: Math.round(file.size / 1024),
    };
  }

  async deleteFile(_fileUrl: string): Promise<void> {
    return;
  }
}
